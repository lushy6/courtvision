import { readFileSync, writeFileSync } from 'node:fs';
import { buildLeagueCalendar } from '@nba/cba';
import { openSaveDb, saveMeta, season, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, tempPath, track } from '../draft/testFixture.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { cpuRoomTrade, roomMemoRollbackGuard, type RoomSnapshotMemo } from './cpuTrades.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const date = buildLeagueCalendar(2026).keyDates.tradeDeadline;
const real = (): SaveHandle => {
  const s = track(createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Room memo', saveSeed: 41, userTeamId: 'BOS' }));
  s.db.update(saveMeta).set({ currentDate: date, dayIndex: 100 }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  return s;
};
const clone = (s: SaveHandle): SaveHandle => { const p = tempPath(); writeFileSync(p, s.sqlite.serialize()); return track(openSaveDb(p)); };
const state = (s: SaveHandle) => JSON.stringify(['contract', 'roster_slot', 'draft_pick', 'trade', 'transaction_ledger']
  .map(t => s.sqlite.prepare(`select * from "${t}" order by rowid`).all()));
const inDay = <T>(s: SaveHandle, fn: () => T): T => s.sqlite.transaction(fn).immediate();
const prepares = (s: SaveHandle) => { const spy = vi.spyOn(s.sqlite, 'prepare'); return () => spy.mock.calls.length; };

describe('cpuRoomTrade snapshot reuse', () => {
  const TEAMS = ['LAL', 'NYK', 'GSW'];
  const NEEDS = [3_000_000, 9_000_000, 25_000_000, 60_000_000];

  it('repeated calls with a memo return exactly what independent unmemoized calls return and leave the same state', () => {
    const a = real(); const b = clone(a);
    const memo: RoomSnapshotMemo = {};
    const withMemo = inDay(a, () => TEAMS.flatMap(t => NEEDS.map(n => cpuRoomTrade(a, date, t, n, undefined, memo))));
    const without = inDay(b, () => TEAMS.flatMap(t => NEEDS.map(n => cpuRoomTrade(b, date, t, n))));
    expect(withMemo).toEqual(without);
    expect(state(a)).toBe(state(b));
  });

  it('reloads after a write: a memo never serves a snapshot older than the connection\'s last change', () => {
    const a = real(); const b = clone(a);
    const memo: RoomSnapshotMemo = {};
    // Free a lot of cap room on the three lowest payroll partners, then ask again.
    const loosen = (s: SaveHandle) => s.sqlite.exec(`update contract_year set cap_hit = 1000000 where contract_id in
      (select id from contract where team_id in (select team_id from contract group by team_id order by sum(coalesce((select cap_hit from contract_year y where y.contract_id = contract.id limit 1), 0)) limit 3))`);
    const run = (s: SaveHandle, m?: RoomSnapshotMemo) => inDay(s, () => {
      const first = cpuRoomTrade(s, date, 'LAL', 25_000_000, undefined, m);
      loosen(s);
      const second = cpuRoomTrade(s, date, 'LAL', 25_000_000, undefined, m);
      return [first, second];
    });
    expect(run(a, memo)).toEqual(run(b));
    expect(state(a)).toBe(state(b));
  });

  it('a write between calls forces a fresh snapshot (statement cost returns to a full load), but not a no-write call', () => {
    const s = real();
    const count = prepares(s);
    const memo: RoomSnapshotMemo = {};
    inDay(s, () => {
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      const full = count();
      let mark = count();
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      const cached = count() - mark;
      s.sqlite.exec('update contract_year set cap_hit = cap_hit + 1 where rowid = (select min(rowid) from contract_year)');
      mark = count();
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      const reloaded = count() - mark;
      expect(cached).toBeLessThan(full / 2);
      expect(reloaded).toBeGreaterThan(cached + 500); // a full snapshot load is ~900 statements
    });
  });

  it('skips the snapshot reload while nothing was written (fewer statements on repeat calls)', () => {
    const s = real();
    const count = prepares(s);
    const memo: RoomSnapshotMemo = {};
    inDay(s, () => {
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      const afterFirst = count();
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      const secondCost = count() - afterFirst;
      expect(secondCost).toBeLessThan(afterFirst / 2);
    });
  });
});

describe('cpuRoomTrade snapshot reuse across a rolled-back trial (roomMemoRollbackGuard)', () => {
  const write = (s: SaveHandle) => s.sqlite.exec('update contract_year set cap_hit = cap_hit + 1 where rowid = (select min(rowid) from contract_year)');
  /** Costs (prepares) of: a plain cached repeat, and the call right after `scenario` ran. */
  const measure = (scenario: (s: SaveHandle, memo: RoomSnapshotMemo) => void) => {
    const s = real();
    const count = prepares(s);
    const memo: RoomSnapshotMemo = {};
    let cached = 0; let after = 0;
    inDay(s, () => {
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      let mark = count();
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      cached = count() - mark;
      scenario(s, memo);
      mark = count();
      cpuRoomTrade(s, date, 'LAL', 3_000_000, undefined, memo);
      after = count() - mark;
    });
    return { cached, after };
  };
  const trial = (s: SaveHandle, memo: RoomSnapshotMemo, how: 'rollback' | 'release') => {
    const restore = roomMemoRollbackGuard(s, memo);
    s.sqlite.exec('SAVEPOINT trial');
    write(s);
    if (how === 'rollback') { s.sqlite.exec('ROLLBACK TO trial; RELEASE trial'); restore(); } else s.sqlite.exec('RELEASE trial');
  };

  it('a valid memo survives a fully rolled-back trial (no reload)', () => {
    const { cached, after } = measure((s, m) => trial(s, m, 'rollback'));
    expect(after).toBeLessThan(cached + 100);
  });
  it('a kept trial write (RELEASE) invalidates: the next call reloads', () => {
    const { cached, after } = measure((s, m) => trial(s, m, 'release'));
    expect(after).toBeGreaterThan(cached + 500);
  });
  it('a write BEFORE the guard is never masked by a later rollback', () => {
    const { cached, after } = measure((s, m) => { write(s); trial(s, m, 'rollback'); });
    expect(after).toBeGreaterThan(cached + 500);
  });
  it('a restore on an empty memo never fabricates validity', () => {
    const s = real(); const memo: RoomSnapshotMemo = {};
    inDay(s, () => { const restore = roomMemoRollbackGuard(s, memo); restore(); expect(memo.key).toBeUndefined(); });
  });
  it('results after a rolled-back trial equal unmemoized results on an identical clone', () => {
    const a = real(); const b = clone(a);
    const memo: RoomSnapshotMemo = {};
    const ra = inDay(a, () => { cpuRoomTrade(a, date, 'LAL', 9_000_000, undefined, memo); trial(a, memo, 'rollback'); return cpuRoomTrade(a, date, 'NYK', 25_000_000, undefined, memo); });
    const rb = inDay(b, () => { cpuRoomTrade(b, date, 'LAL', 9_000_000); return cpuRoomTrade(b, date, 'NYK', 25_000_000); });
    expect(ra).toEqual(rb);
    expect(state(a)).toBe(state(b));
  });
});

describe('cpuRoomTrade inspect reuse', () => {
  it('shares one inspect base and acceptance evidence across a no-write search, and replaces them after a write', () => {
    const s = real();
    const memo: RoomSnapshotMemo = {};
    inDay(s, () => {
      for (const t of ['LAL', 'NYK', 'GSW']) for (const n of [3_000_000, 9_000_000, 25_000_000, 60_000_000]) cpuRoomTrade(s, date, t, n, undefined, memo);
      const first = memo.inspect;
      expect(first?.base).toBeDefined();
      expect(first?.reuse.env).toBeDefined();
      cpuRoomTrade(s, date, 'LAL', 25_000_000, undefined, memo);
      expect(memo.inspect).toBe(first);
      const restore = roomMemoRollbackGuard(s, memo);
      s.sqlite.exec('SAVEPOINT inspect_trial');
      s.sqlite.exec('update contract_year set cap_hit = cap_hit + 1 where rowid = (select min(rowid) from contract_year)');
      s.sqlite.exec('ROLLBACK TO inspect_trial; RELEASE inspect_trial');
      restore();
      cpuRoomTrade(s, date, 'LAL', 25_000_000, undefined, memo);
      expect(memo.inspect).toBe(first);
      s.sqlite.exec(`update contract_year set cap_hit = cap_hit + 1 where rowid = (select min(rowid) from contract_year)`);
      cpuRoomTrade(s, date, 'LAL', 25_000_000, undefined, memo);
      expect(memo.inspect).not.toBe(first);
    });
  });
});
