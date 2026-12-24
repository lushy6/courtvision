import { describe, expect, it } from 'vitest';
import { ACTIVE_LIST_SCHEMA_VERSION, SCHEMA_VERSION, openSaveDb, rivalryLedger, team } from './index.js';
describe('additive rivalry schema v8',()=>{
  it('opens and migrates a v7 save without changing its existing rows or active-list version semantics',()=>{
    const old=openSaveDb(':memory:');
    try{
      old.db.insert(team).values({id:'A',abbrev:'A',city:'A',name:'Existing Team',conference:'EAST',division:'ATLANTIC',baeUsedSeasons:[],designatedPlayerSlotsUsed:0}).run();
      const before=old.db.select().from(team).all();old.sqlite.exec('DROP TABLE agency_relation_event; DROP TABLE rivalry_ledger; PRAGMA user_version = 7;');
      const migrated=openSaveDb(old.sqlite.serialize());try{
        expect(ACTIVE_LIST_SCHEMA_VERSION).toBe(7);expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);expect(migrated.sqlite.pragma('user_version',{simple:true})).toBe(SCHEMA_VERSION);
        expect(migrated.db.select().from(team).all()).toEqual(before);expect(migrated.db.select().from(rivalryLedger).all()).toEqual([]);
      }finally{migrated.close();}
    }finally{old.close();}
  });
});
