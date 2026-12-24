import { copyFileSync, readFileSync } from 'node:fs';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { contract, contractYear, deadMoney, game, leagueFinancials, openSaveDb, person, player, saveMeta, season, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancialsRow, tempPath, track } from '../draft/testFixture.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { offseasonSettings } from './store.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';

afterEach(cleanup);
const end = buildLeagueCalendar(2026).keyDates.regularSeasonEnd;
function closing(path = ':memory:') {
  const s = fixture({ path, open: false });
  insertFinancialsRow(s, 2026, []);
  s.db.update(saveMeta).set({ currentDate: end }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_POST_DEADLINE' }).run();
  s.db.insert(person).values({ id: 'veteran', firstName: 'Test', lastName: 'Veteran', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'veteran', positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: 'veteran-deal', playerId: 'veteran', teamId: 'T05', type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  s.db.insert(contractYear).values({ id: 'veteran-year', contractId: 'veteran-deal', teamId: 'T05', season: 2026, baseSalary: 3_000_000, capHit: 2_000_000, taxHit: 2_100_000,
    guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', likelyBonus: 100_000, unlikelyBonus: 200_000, isReimbursedMin: false }).run();
  s.db.insert(deadMoney).values({ id: 'dead', playerId: 'veteran', teamId: 'T05', season: 2026, amount: 321, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
  s.db.insert(game).values({ id: 'last', season: 2026, seasonType: 'REGULAR_SEASON', date: end, homeTeamId: 'T05', awayTeamId: 'T06', homeScore: 101, awayScore: 99,
    status: 'FINAL', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  return s;
}
function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

describe('regular-season closing books history', () => {
  it('captures committed terms at the actual boundary without certifying tax or floor accounting', () => {
    const s = closing();
    advance(s, 'day');
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(addDays(end, 1));
    const saved = offseasonSettings(s).seasonCloseBooks?.[2026];
    expect(saved).toMatchObject({ version: 1, season: 2026, date: end, status: 'BOOKS_CAPTURED',
      financials: { source: 'LEAGUE_FINANCIALS', projected: true },
      contractYears: [{ contract: { id: 'veteran-deal', teamId: 'T05' }, year: { id: 'veteran-year', baseSalary: 3_000_000, capHit: 2_000_000, taxHit: 2_100_000, unlikelyBonus: 200_000 } }],
      deadMoney: [{ id: 'dead', amount: 321 }] });
    expect(saved).not.toHaveProperty('taxBill');
    expect(saved).not.toHaveProperty('floorShortfall');
    expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject({ unrelated: { keep: true } });
    expect(offseasonSettings(s).events?.['2026:CLOSE_BOOKS']).toMatchObject({ date: end, kind: 'CLOSE_BOOKS' });
    const beforeReplay = snapshot(s), changes = s.sqlite.prepare('SELECT total_changes() AS n').get();
    s.sqlite.transaction(() => captureSeasonCloseBooks(s, 2026, end)).immediate();
    expect(snapshot(s)).toBe(beforeReplay);
    expect(s.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
  });

  it.each(['missing', 'malformed', 'unfinished'] as const)('rejects %s closing inputs with no partial advance', kind => {
    const s = closing();
    if (kind === 'missing') s.db.delete(leagueFinancials).run();
    if (kind === 'malformed') s.db.update(leagueFinancials).set({ cap: -1 }).run();
    if (kind === 'unfinished') s.db.update(game).set({ date: addDays(end, -1), status: 'SCHEDULED' }).run();
    const before = snapshot(s);
    expect(() => advance(s, 'day')).toThrow(/CLOSE_BOOKS/);
    expect(snapshot(s)).toBe(before);
  });

  it('rolls back the date, phase and all tables on capture failure, then reopens and restores deterministically', () => {
    const path = tempPath(); let s = closing(path);
    const before = snapshot(s), backup = tempPath();
    s.sqlite.prepare('VACUUM INTO ?').run(backup);
    s.sqlite.exec("CREATE TRIGGER fail_close BEFORE INSERT ON save_namespace WHEN NEW.key = 'archive:offseason.seasonCloseBooks:2026' BEGIN SELECT RAISE(ABORT, 'close injection'); END");
    expect(() => advance(s, 'day')).toThrow('close injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_close');
    advance(s, 'day');
    const after = snapshot(s), saved = offseasonSettings(s).seasonCloseBooks?.[2026];
    s.close(); s = track(openSaveDb(path));
    expect(snapshot(s)).toBe(after);
    // Later changes must never rewrite the captured closing terms.
    s.db.update(contractYear).set({ taxHit: 999 }).where(eq(contractYear.id, 'veteran-year')).run();
    advance(s, 'day');
    expect(offseasonSettings(s).seasonCloseBooks?.[2026]).toEqual(saved);
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    advance(s, 'day');
    expect(snapshot(s)).toBe(after);
  });

  it('never backfills a past boundary from post-season books', () => {
    const s = closing();
    s.db.update(saveMeta).set({ currentDate: addDays(end, 1) }).run();
    advance(s, 'day');
    expect(offseasonSettings(s).seasonCloseBooks).toBeUndefined();
  });

  it('rolls back an already written capture if the later date/phase transition fails', () => {
    const s = closing(), before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_close_phase BEFORE UPDATE ON season BEGIN SELECT RAISE(ABORT, 'late close injection'); END");
    expect(() => advance(s, 'day')).toThrow('late close injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_close_phase');
    advance(s, 'day');
    expect(offseasonSettings(s).seasonCloseBooks?.[2026]).toBeDefined();
  });

  it('reads another writer\'s committed authority and refuses a busy save without writes', () => {
    const path = tempPath(), a = closing(path), b = track(openSaveDb(path));
    b.db.update(leagueFinancials).set({ cap: -1 }).run();
    const invalid = snapshot(a);
    expect(() => advance(a, 'day')).toThrow(/CLOSE_BOOKS.*MALFORMED/);
    expect(snapshot(a)).toBe(invalid);
    b.db.update(leagueFinancials).set({ cap: 170_000_000 }).run();
    a.sqlite.pragma('busy_timeout = 1');
    b.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const before = snapshot(a);
      expect(() => advance(a, 'day')).toThrow(/locked/);
      expect(snapshot(a)).toBe(before);
    } finally { b.sqlite.exec('ROLLBACK'); }
    advance(a, 'day');
    expect(offseasonSettings(a).seasonCloseBooks?.[2026]?.financials.lf.cap).toBe(170_000_000);
  });

  it('rolls back simulated final-day games and logs with a failed closing capture', () => {
    // Approved private dataset is required here: missing provisioning must fail, not skip.
    const s = track(createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Closing day', saveSeed: 7, userTeamId: 'BOS' }));
    ensureSchedule(s);
    s.sqlite.prepare("UPDATE game SET status = 'FINAL', home_score = 101, away_score = 99 WHERE date < ?").run(end);
    s.db.update(saveMeta).set({ currentDate: end }).run();
    const before = snapshot(s);
    expect(s.db.select().from(game).all().some(g => g.date === end && g.status === 'SCHEDULED')).toBe(true);
    s.sqlite.exec("CREATE TRIGGER fail_real_close BEFORE INSERT ON save_namespace WHEN NEW.key = 'archive:offseason.seasonCloseBooks:2026' BEGIN SELECT RAISE(ABORT, 'real close injection'); END");
    expect(() => advance(s, 'day')).toThrow('real close injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_real_close');
    const result = advance(s, 'day');
    expect(result.gamesPlayed).toBeGreaterThan(0);
    expect(s.db.select().from(game).all().filter(g => g.date === end).every(g => g.status === 'FINAL')).toBe(true);
    expect(offseasonSettings(s).seasonCloseBooks?.[2026]?.contractYears.length).toBeGreaterThan(400);
  });
});
