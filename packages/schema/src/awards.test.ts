import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { allTables, createBackup, exportSaveToBuffer, importSaveFromBuffer, migrate, openSaveDb, schemaDdl, SCHEMA_VERSION, seasonAwardRun } from './index.js';

const RUN_SQL = `INSERT INTO season_award_run(id,season,model_version,label,seed_key,input_digest,status,effective_at,pool,results,coverage_evidence_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)`;
const runRow = (id: string, season = 2026, model = 'GAME_SEASON_AWARD_VOTING_V1') =>
  [id, season, model, 'label', '[1]', 'a'.repeat(64), 'RECOGNIZED', '2027-04-13T16:01:00.000Z', '[]', '{}', '[]'];
const v5Tables = () => allTables.filter(t => getTableConfig(t).name !== 'season_award_run');

describe('v6 season award run migration', () => {
  it('bumps the schema to v6 with exactly one additive step and fresh saves get the table and immutable triggers', () => {
    // Task 4A moved the current version to 8 (v7 reserved); the award step itself is still v5 → v6.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
    const save = openSaveDb(':memory:');
    try {
      expect(save.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      for (const name of ['season_award_run_immutable_update', 'season_award_run_immutable_delete'])
        expect(save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?").get(name)).toBeTruthy();
      save.sqlite.prepare(RUN_SQL).run(...runRow('r1'));
      expect(() => save.sqlite.prepare("UPDATE season_award_run SET label='x' WHERE id='r1'").run()).toThrow(/immutable season award run/);
      expect(() => save.sqlite.prepare("DELETE FROM season_award_run WHERE id='r1'").run()).toThrow(/immutable season award run/);
      // One run per season and model version.
      expect(() => save.sqlite.prepare(RUN_SQL).run(...runRow('r2'))).toThrow(/UNIQUE/);
      save.sqlite.prepare(RUN_SQL).run(...runRow('r3', 2026, 'OTHER_MODEL'));
      expect(() => save.sqlite.prepare(RUN_SQL).run(...['r4', 2027, 'M', 'l', 's', 'd', 'MAYBE', 'x', '[]', '{}', '[]'])).toThrow(/CHECK/);
      expect(getTableConfig(seasonAwardRun).foreignKeys).toHaveLength(0);
    } finally { save.close(); }
  });

  it('upgrades an actual v5 file without inventing runs, reopens, and keeps the run through backup and export/restore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-award-v6-')), path = join(dir, 'legacy.sqlite');
    try {
      const old = new Database(path);
      old.exec(schemaDdl(v5Tables()));
      old.exec(`INSERT INTO save_meta(id,name,save_seed,engine_version,schema_version,user_team_id,current_date,day_index,settings,created_at) VALUES ('save','Legacy',42,'test',5,NULL,'2027-01-01',0,'{"keep":1}','2026-10-01');`);
      old.exec('PRAGMA user_version=5');
      const before = old.prepare('SELECT * FROM save_meta').all();
      expect(old.prepare("SELECT 1 FROM sqlite_master WHERE name='season_award_run'").get()).toBeUndefined();
      old.close();
      const save = openSaveDb(path, { backupBeforeMigrate: false });
      expect(save.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      expect(save.sqlite.prepare('SELECT * FROM save_meta').all()).toEqual(before);
      // No backfill: a legacy save has no runs and no invented awards or award evidence.
      expect(save.sqlite.prepare('SELECT COUNT(*) n FROM season_award_run').get()).toEqual({ n: 0 });
      expect(save.sqlite.prepare('SELECT COUNT(*) n FROM player_accolade').get()).toEqual({ n: 0 });
      expect(save.sqlite.prepare("SELECT COUNT(*) n FROM cba_evidence WHERE kind LIKE 'AWARD_%'").get()).toEqual({ n: 0 });
      save.sqlite.prepare(RUN_SQL).run(...runRow('kept'));
      save.close();
      const reopened = openSaveDb(path);
      expect(reopened.sqlite.prepare('SELECT id FROM season_award_run').all()).toEqual([{ id: 'kept' }]);
      expect(() => reopened.sqlite.prepare("DELETE FROM season_award_run").run()).toThrow(/immutable/);
      reopened.close();
      const backupsDir = join(dir, 'backups');
      const manifest = createBackup({ savePath: path, backupsDir, schemaVersion: 6 });
      const backup = new Database(join(backupsDir, 'legacy', `${manifest.id}.sqlite`), { readonly: true });
      try { expect(backup.prepare('SELECT id FROM season_award_run').all()).toEqual([{ id: 'kept' }]); } finally { backup.close(); }
      const restored = importSaveFromBuffer(exportSaveToBuffer({ savePath: path }), dir, { newName: 'restored' });
      const copy = openSaveDb(restored.savePath);
      try {
        expect(copy.sqlite.prepare('SELECT id,status FROM season_award_run').all()).toEqual([{ id: 'kept', status: 'RECOGNIZED' }]);
        expect(() => copy.sqlite.prepare("UPDATE season_award_run SET status='RECOGNIZED'").run()).toThrow(/immutable/);
      } finally { copy.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('the v6 step tolerates the table already created by migration 0 and is a no-op when re-run', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(allTables));
      db.exec('PRAGMA user_version=5');
      expect(migrate(db)).toBe(SCHEMA_VERSION);
      expect(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'season_award_run_%'").get()).toEqual({ n: 2 });
      expect(migrate(db)).toBe(SCHEMA_VERSION);
    } finally { db.close(); }
  });

  it('rolls back a failed v5 to v6 step and keeps v5', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(v5Tables()));
      // A conflicting object with the trigger's table name makes the step fail.
      db.exec('CREATE VIEW season_award_run AS SELECT 1 AS id; PRAGMA user_version=5;');
      expect(() => migrate(db)).toThrow();
      expect(db.pragma('user_version', { simple: true })).toBe(5);
      expect(db.prepare("SELECT type FROM sqlite_master WHERE name='season_award_run'").get()).toEqual({ type: 'view' });
    } finally { db.close(); }
  });
});
