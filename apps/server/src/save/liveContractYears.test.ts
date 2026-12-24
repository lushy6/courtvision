import Database from 'better-sqlite3';
import type { SaveHandle } from '@nba/schema';
import { describe, expect, it } from 'vitest';
import { declinedContractsBy } from './liveContractYears.js';

describe('declined contract memo', () => {
  it('isolates mutable results, seasons, connections and rolled-back writes', () => {
    const sqlite = new Database(':memory:');
    const other = new Database(':memory:');
    const save = { sqlite } as SaveHandle;
    try {
      for (const db of [sqlite, other]) db.exec('CREATE TABLE contract_year(contract_id TEXT, season INTEGER, option_exercised INTEGER)');
      sqlite.exec("INSERT INTO contract_year VALUES ('a',2027,0),('b',2028,0),('c',2027,1)");
      expect([...declinedContractsBy(save, 2027)]).toEqual(['a']);
      declinedContractsBy(save, 2027).clear();
      expect([...declinedContractsBy(save, 2027)]).toEqual(['a']);
      expect([...declinedContractsBy(save, 2028)]).toEqual(['a', 'b']);
      expect([...declinedContractsBy({ sqlite: other } as SaveHandle, 2028)]).toEqual([]);
      expect(() => sqlite.transaction(() => {
        sqlite.exec("UPDATE contract_year SET option_exercised=0 WHERE contract_id='c'");
        expect([...declinedContractsBy(save, 2027)]).toEqual(['a', 'c']);
        throw new Error('rollback');
      })()).toThrow('rollback');
      expect([...declinedContractsBy(save, 2027)]).toEqual(['a']);
      // A memo read inside a transaction must not survive a savepoint rollback either.
      sqlite.transaction(() => {
        sqlite.exec('SAVEPOINT nested');
        sqlite.exec("UPDATE contract_year SET option_exercised=0 WHERE contract_id='c'");
        expect([...declinedContractsBy(save, 2027)]).toEqual(['a', 'c']);
        sqlite.exec('ROLLBACK TO nested');
        expect([...declinedContractsBy(save, 2027)]).toEqual(['a']);
        sqlite.exec('RELEASE nested');
      })();
      sqlite.exec("UPDATE contract_year SET option_exercised=0 WHERE contract_id='c'");
      expect([...declinedContractsBy(save, 2027)]).toEqual(['a', 'c']);
    } finally { sqlite.close(); other.close(); }
  });
});
