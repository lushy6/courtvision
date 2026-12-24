import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { allTables, migrate, schemaDdl, SCHEMA_VERSION, openSaveDb } from './index.js';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
const added = ['cba_evidence','player_accolade','extension_offer','contract_extension','contract_trade_restriction','extension_decision'];
describe('v5 extension authority migration', () => {
  it('creates genuinely absent v5 tables and preserves all v4 rows, without inventing evidence', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(allTables.filter(t => !added.includes(getTableConfig(t).name) && getTableConfig(t).name !== 'season_award_run')));
      db.exec(`CREATE TABLE preservation_probe (kind TEXT, payload TEXT); INSERT INTO preservation_probe VALUES ('contract','unchanged'),('settings','{"offseason":{"x":1},"morale":{"x":2}}'),('morale','unchanged'),('apron','unchanged'); PRAGMA user_version=4;`);
      const before = db.prepare('SELECT * FROM preservation_probe').all();
      // Task 4A moved the current version to 8 (v7 reserved); this step is still v4 → v5.
      expect(migrate(db)).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
      expect(db.prepare('SELECT * FROM preservation_probe').all()).toEqual(before);
      for (const name of added) expect(db.prepare(`SELECT COUNT(*) n FROM ${name}`).get()).toEqual({ n: 0 });
      expect(migrate(db)).toBe(SCHEMA_VERSION);
    } finally { db.close(); }
  });
  it('creates pending uniqueness and immutable evidence rules on fresh saves', () => {
    const save = openSaveDb(':memory:');
    try {
      expect(save.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name='extension_offer_pending_contract_uq'").get()).toEqual({ sql: expect.stringContaining("WHERE status = 'PENDING'") });
      expect(save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='cba_evidence_immutable_update'").get()).toBeTruthy();
    } finally { save.close(); }
  });
});
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSaveToBuffer, importSaveFromBuffer, extensionOffer, playerAccolade } from './index.js';
function seedLegacy(db: Database.Database) {
  db.exec(`INSERT INTO team(id,abbrev,city,name,conference,division,bae_used_seasons,designated_player_slots_used) VALUES ('T','TT','Test','Team','EAST','ATLANTIC','[]',0);
    INSERT INTO person(id,first_name,last_name,nationality,kind) VALUES ('P','Test','Player','[]','PLAYER');
    INSERT INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES ('P','[]',4,0,'HEALTHY');
    INSERT INTO contract(id,player_id,team_id,type,mechanism,signed_date,start_season,trade_kicker_waived,is_designated,conditional_max_clause,poison_pill_active,over38_adjust,signed_via_sign_and_trade,offer_sheet_arenas_averaging) VALUES ('C','P','T','STANDARD','CAP_ROOM','2024-07-01',2024,0,0,0,0,0,0,0);
    INSERT INTO contract_year(id,contract_id,team_id,season,base_salary,cap_hit,tax_hit,guarantee_type,guarantee_amount,option_type,likely_bonus,unlikely_bonus,is_reimbursed_min) VALUES ('CY','C','T',2026,1000000,1000000,1000000,'FULL',1000000,'NONE',0,0,0);
    INSERT INTO save_meta(id,name,save_seed,engine_version,schema_version,user_team_id,current_date,day_index,settings,created_at) VALUES ('save','Legacy',42,'test',4,'T','2026-11-12',0,'{"offseason":{"custom":1},"world":{"untouched":true}}','2026-11-01');
    INSERT INTO morale_state(id,player_id,date,morale,band,components,reasons) VALUES ('M','P','2026-11-12',70,'CONTENT','{}','[]');
    INSERT INTO team_apron_history(team_id,season,status,team_salary,tax_line,apron1,apron2,measured_date) VALUES ('T',2025,'NONE',100,200,300,400,'2026-04-20');`);
}
const preserved = ['contract','contract_year','save_meta','team_apron_history','morale_state'];
const snapshots = (db: Database.Database) => preserved.map(name => db.prepare(`SELECT * FROM ${name}`).all());

describe('v5 persistence and relational invariants', () => {
  it('opens an actual absent-table v4 file, preserves contracts/settings/apron, reopens and exports/restores', () => {
    const dir = mkdtempSync(join(tmpdir(),'nba-extension-v5-')), path = join(dir,'legacy.sqlite');
    try {
      const old = new Database(path);
      old.exec(schemaDdl(allTables.filter(t => !added.includes(getTableConfig(t).name) && getTableConfig(t).name !== 'season_award_run'))); seedLegacy(old);
      old.exec('PRAGMA user_version=4'); const before = snapshots(old); old.close();
      const save = openSaveDb(path,{backupBeforeMigrate:false});
      expect(snapshots(save.sqlite)).toEqual(before);
      save.sqlite.prepare(`INSERT INTO cba_evidence(id,kind,subject_id,contract_id,status,payload_version,payload,reason,source_kind,source_ref,source_digest,recorded_at,effective_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('unknown','CONTRACT_HISTORY','P','C','UNKNOWN',1,null,'Missing genuine prior history','TRUSTED_IMPORT','fixture:unknown','a'.repeat(64),'2026-11-12T00:00:00.000Z','2026-11-12T00:00:00.000Z');
      save.close();
      const reopened=openSaveDb(path); expect(snapshots(reopened.sqlite)).toEqual(before); expect(reopened.sqlite.prepare('SELECT status,reason FROM cba_evidence').get()).toEqual({status:'UNKNOWN',reason:'Missing genuine prior history'}); reopened.close();
      const restored=importSaveFromBuffer(exportSaveToBuffer({savePath:path}),dir,{newName:'restored'});
      const copy=openSaveDb(restored.savePath);
      try { expect(snapshots(copy.sqlite)).toEqual(before); expect(copy.sqlite.prepare('SELECT id,status FROM cba_evidence').get()).toEqual({id:'unknown',status:'UNKNOWN'}); expect(copy.sqlite.pragma('foreign_key_check')).toEqual([]); } finally { copy.close(); }
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it('rolls back a failed v4 migration and retains v4 version/data', () => {
    const db = new Database(':memory:');
    try {
      db.exec(schemaDdl(allTables.filter(t => !added.includes(getTableConfig(t).name) && getTableConfig(t).name !== 'season_award_run'))); seedLegacy(db);
      db.exec('CREATE TABLE extension_offer(id TEXT); PRAGMA user_version=4;');
      const before=snapshots(db); expect(()=>migrate(db)).toThrow();
      expect(db.pragma('user_version',{simple:true})).toBe(4); expect(snapshots(db)).toEqual(before);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='cba_evidence'").get()).toBeUndefined();
    } finally { db.close(); }
  });
  it('permits historical repeated statuses but enforces one pending offer and team idempotency', () => {
    const save=openSaveDb(':memory:');
    try {
      seedLegacy(save.sqlite);
      const offer=(id:string,status:'PENDING'|'ACCEPTED'|'VOID',key=id)=>({id,teamId:'T',playerId:'P',contractId:'C',kind:'VETERAN' as const,status,createdAt:'2026-11-12T00:00:00.000Z',respondOn:'2026-11-13',expiresAt:'2026-11-14T00:00:00.000Z',idempotencyKey:key,requestHash:'hash',stateVersion:'v1',proposal:{version:1 as const,data:{}},evidenceIds:[],inputHash:'input',ruleVersion:'NBA_CBA_2023',modelVersion:'v1',originalTermSnapshot:{version:1 as const,data:{}}});
      for(const [i,status] of ['ACCEPTED','ACCEPTED','VOID','VOID','PENDING'].entries()) save.db.insert(extensionOffer).values(offer('o'+i,status as 'PENDING'|'ACCEPTED'|'VOID')).run();
      expect(()=>save.db.insert(extensionOffer).values(offer('duplicate','PENDING')).run()).toThrow(/UNIQUE/);
      expect(()=>save.db.insert(extensionOffer).values(offer('duplicate-key','VOID','o0')).run()).toThrow(/UNIQUE/);
      expect(save.sqlite.prepare('SELECT COUNT(*) n FROM extension_offer').get()).toEqual({n:5});
    } finally {save.close();}
  });
  it('permits a single immutable accolade chain, rejecting duplicate roots, forks, cross-player and cross-type revisions', () => {
    const save=openSaveDb(':memory:');
    try {
      seedLegacy(save.sqlite);
      save.sqlite.prepare(`INSERT INTO cba_evidence(id,kind,subject_id,status,payload,reason,source_kind,source_ref,source_digest,recorded_at,effective_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('e','AWARD_HISTORY_COVERAGE','P','UNKNOWN',null,'fixture','TRUSTED_IMPORT','fixture','a'.repeat(64),'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
      const award={id:'a1',playerId:'P',season:2022,type:'MVP' as const,awardedAt:'2023-05-01T00:00:00.000Z',recognition:'OFFICIAL_FINAL' as const,evidenceId:'e',eligibility:{kind:'LEGACY_PRE_2023' as const}};
      save.db.insert(playerAccolade).values(award).run();
      expect(()=>save.db.insert(playerAccolade).values({...award,id:'root2'}).run()).toThrow(/UNIQUE/);
      save.db.insert(playerAccolade).values({...award,id:'a2',supersedesId:'a1',recognition:'REVOKED'}).run();
      expect(()=>save.db.insert(playerAccolade).values({...award,id:'fork',supersedesId:'a1'}).run()).toThrow(/UNIQUE/);
      expect(()=>save.db.insert(playerAccolade).values({...award,id:'cross-type',type:'DPOY',supersedesId:'a2'}).run()).toThrow(/identity/);
      expect(()=>save.sqlite.prepare('DELETE FROM player_accolade WHERE id=?').run('a2')).toThrow(/immutable/);
    } finally { save.close(); }
  });
});
