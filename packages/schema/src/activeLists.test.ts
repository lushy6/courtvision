import Database from 'better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { ACTIVE_LIST_SCHEMA_VERSION, ACTIVE_LIST_TABLES, allTables, migrate, openSaveDb, schemaDdl, SCHEMA_VERSION } from './index.js';

const names = ACTIVE_LIST_TABLES.map((t) => getTableConfig(t).name);
const v6Tables = () => allTables.filter((t) => !names.includes(getTableConfig(t).name));

describe('Task 4A additive schema step (v7 active lists)', () => {
  it('is the current version and fresh saves get every table and receipt trigger', () => {
    expect(ACTIVE_LIST_SCHEMA_VERSION).toBe(7);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(ACTIVE_LIST_SCHEMA_VERSION);
    const save = openSaveDb(':memory:');
    try {
      for (const n of names) expect(save.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(n), n).toBeTruthy();
      for (const t of ['game_roster_commit', 'game_roster_member', 'two_way_conversion']) {
        for (const op of ['update', 'delete']) expect(save.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(`${t}_immutable_${op}`)).toBeTruthy();
      }
    } finally { save.close(); }
  });

  it('migrates a v6 database additively: existing rows untouched, no coverage or usage invented', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(v6Tables()));
      db.exec(`CREATE TABLE preservation_probe (k TEXT); INSERT INTO preservation_probe VALUES ('kept'); PRAGMA user_version=6;`);
      expect(migrate(db)).toBe(SCHEMA_VERSION);
      expect(db.prepare('SELECT * FROM preservation_probe').all()).toEqual([{ k: 'kept' }]);
      for (const n of names) expect(db.prepare(`SELECT COUNT(*) n FROM ${n}`).get(), n).toEqual({ n: 0 });
      expect(migrate(db)).toBe(SCHEMA_VERSION);
    } finally { db.close(); }
  });

  it('a failed v7 step rolls back and keeps v6', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(v6Tables()));
      db.exec('CREATE VIEW game_roster_commit AS SELECT 1 AS id; PRAGMA user_version=6;');
      expect(() => migrate(db)).toThrow();
      expect(db.pragma('user_version', { simple: true })).toBe(6);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='two_way_conversion'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('receipts are immutable, one player cannot be on both sides, and conversion keys are unique', () => {
    const save = openSaveDb(':memory:');
    const db = save.sqlite;
    try {
      // Key/CHECK/trigger behavior only: foreign keys are covered by the server integration tests.
      db.pragma('foreign_keys = OFF');
      const member = db.prepare(`INSERT INTO game_roster_member(game_id,player_id,team_id,season,designation,contract_id,contract_kind,can_play,player_charge,under15_charge) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      member.run('g1', 'p1', 'BOS', 2026, 'ACTIVE', 'c1', 'TWO_WAY', 1, 1, 1);
      expect(() => member.run('g1', 'p1', 'NYK', 2026, 'ACTIVE', 'c2', 'STANDARD', 1, 0, 0)).toThrow(/UNIQUE|PRIMARY/);
      expect(() => db.prepare("UPDATE game_roster_member SET player_charge=0").run()).toThrow(/immutable game_roster_member/);
      expect(() => db.prepare('DELETE FROM game_roster_member').run()).toThrow(/immutable game_roster_member/);
      expect(() => member.run('g1', 'p2', 'BOS', 2026, 'MAYBE', 'c1', 'TWO_WAY', 1, 1, 1)).toThrow(/CHECK/);
      const conv = db.prepare(`INSERT INTO two_way_conversion(id,season,team_id,player_id,predecessor_contract_id,successor_contract_id,mode,idempotency_key,request_hash,quote_hash,quote,original_term,effective_date,notice_clock_source,current_season_standard_pay,current_season_two_way_pay,rule_version,ledger_id) VALUES (?,2026,'BOS','p1',?,?,'UNILATERAL',?,'h','q','{}','[]','2026-12-01','SIMULATED_SCHEDULE',1,1,'V1','l')`);
      conv.run('x1', 'c1', 'c1s', 'key-1');
      expect(() => conv.run('x2', 'c9', 'c9s', 'key-1')).toThrow(/UNIQUE/);
      expect(() => conv.run('x3', 'c1', 'c1t', 'key-3')).toThrow(/UNIQUE/);
      expect(() => db.prepare("UPDATE two_way_conversion SET mode='X'").run()).toThrow(/immutable two_way_conversion/);
    } finally { save.close(); }
  });
});
