import { copyFileSync, readFileSync } from 'node:fs';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { capException, capHold, contract, contractYear, deadMoney, game, leagueFinancials, openSaveDb, rosterSlot, saveMeta, team, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { changes, cleanup, financialsRowFor, tempPath, track } from '../draft/testFixture.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { advance, playDay } from '../season/loop.js';
import { syncDeadlineReminders, dismissDeadlineReminder } from '../season/deadlineReminders.js';
import { offseasonSettings } from './store.js';
import { captureLastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';

afterEach(cleanup);
const date = addDays(buildLeagueCalendar(2026).keyDates.regularSeasonEnd, -3);
const ids = ['ATL', 'BKN', 'BOS', 'CHA'] as const;
function setup(path = ':memory:') {
  const s = track(createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Last game books', saveSeed: 7, userTeamId: 'BOS' }));
  s.db.update(saveMeta).set({ currentDate: date }).run();
  for (let i = 0; i < 3; i++) s.db.insert(game).values({ id: `last-${i}`, season: 2026, seasonType: 'REGULAR_SEASON', date: addDays(date, i),
    homeTeamId: ids[i]!, awayTeamId: ids[i + 1]!, status: 'SCHEDULED', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  for (let i = 0; i < 3; i++) for (const reminder of syncDeadlineReminders(s, addDays(date, i)))
    expect(dismissDeadlineReminder(s, reminder.id)).toBe(true);
  return s;
}
function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}
function books(s: SaveHandle) { return offseasonSettings(s).lastRegularSeasonGameBooks?.[2026]; }
function capture(s: SaveHandle, id = 'last-0', d = date) { s.sqlite.transaction(() => captureLastRegularSeasonGameBooks(s, id, d)).immediate(); }

describe('team books at the start of its last scheduled regular-season game', () => {
  it('captures only the team finishing today before its game result can change the books', () => {
    const s = setup();
    const original = s.db.select().from(contractYear).where(and(eq(contractYear.teamId, ids[0]), eq(contractYear.season, 2026))).orderBy(asc(contractYear.id)).all();
    s.sqlite.exec(`CREATE TRIGGER require_pre_game BEFORE UPDATE ON game WHEN NEW.id = 'last-0' AND NEW.status = 'FINAL'
      BEGIN SELECT CASE WHEN json_extract((SELECT doc FROM save_namespace WHERE key = 'archive:offseason.lastRegularSeasonGameBooks:2026'), '$."2026".ATL.game.status') IS NOT 'SCHEDULED'
      THEN RAISE(ABORT, 'missing pre-game books') END; END`);
    s.sqlite.exec(`CREATE TRIGGER mutate_after_result AFTER UPDATE ON game WHEN NEW.id = 'last-0' AND NEW.status = 'FINAL'
      BEGIN UPDATE contract_year SET tax_hit = 123 WHERE team_id = 'ATL'; END`);
    advance(s, 'day');
    expect(Object.keys(books(s)!)).toEqual([ids[0]]);
    expect(books(s)![ids[0]]!.contractYears).toEqual(original);
    expect(books(s)![ids[0]]!.game).toMatchObject({ status: 'SCHEDULED', homeScore: null, awayScore: null });
    expect(s.db.select().from(game).where(eq(game.id, 'last-0')).get()!.status).toBe('FINAL');
    expect(s.db.select().from(contractYear).where(eq(contractYear.teamId, ids[0])).all().every(y => y.taxHit === 123)).toBe(true);
    expect(offseasonSettings(s).seasonCloseBooks).toBeUndefined();
    advance(s, 'day');
    expect(Object.keys(books(s)!)).toEqual([ids[0], ids[1]]);
    advance(s, 'day');
    expect(Object.keys(books(s)!)).toEqual([...ids]);
    advance(s, 'day');
    expect(offseasonSettings(s).seasonCloseBooks?.[2026]?.contractYears.some(r => r.year.teamId === 'ATL' && r.year.taxHit === 123)).toBe(true);
    expect(books(s)![ids[0]]!.contractYears).toEqual(original);
  });

  it('preserves terminated headers, raw unequal money, nulls, quality and existing operational evidence exactly', () => {
    const s = setup();
    const c = s.db.select().from(contract).where(eq(contract.teamId, 'ATL')).get()!;
    s.db.update(contract).set({ terminatedDate: date, dataQuality: { mechanism: 'GENERATED', signedDate: 'REAL' } }).where(eq(contract.id, c.id)).run();
    s.db.insert(contract).values({ ...c, id: 'terminated-header-only', terminatedDate: date }).run();
    s.db.update(contractYear).set({ capHit: 101, taxHit: 202, likelyBonus: 303, unlikelyBonus: 404, leagueReimbursement: null }).where(eq(contractYear.contractId, c.id)).run();
    s.db.insert(deadMoney).values({ id: 'raw-dead', teamId: 'ATL', playerId: c.playerId, contractId: c.id, season: 2026, amount: 1234, isStretched: false, source: 'WAIVE', setOffApplied: 7 }).run();
    const headers = s.db.select().from(contract).where(eq(contract.teamId, 'ATL')).orderBy(asc(contract.id)).all();
    const years = s.db.select().from(contractYear).where(and(eq(contractYear.teamId, 'ATL'), eq(contractYear.season, 2026))).orderBy(asc(contractYear.id)).all();
    const fin = s.db.select().from(leagueFinancials).where(eq(leagueFinancials.season, 2026)).get()!;
    capture(s);
    const b = books(s)!.ATL!;
    expect(b.contracts).toEqual(headers);
    expect(b.contractYears).toEqual(years);
    expect(b.contracts.find(h => h.id === c.id)?.dataQuality).toEqual({ mechanism: 'GENERATED', signedDate: 'REAL' });
    expect(b.contracts.find(h => h.id === 'terminated-header-only')).toMatchObject({ terminatedDate: date });
    expect(b.deadMoney).toEqual(s.db.select().from(deadMoney).where(and(eq(deadMoney.teamId, 'ATL'), eq(deadMoney.season, 2026))).orderBy(asc(deadMoney.id)).all());
    expect(b.operationalSnapshots).toEqual(s.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, 'ATL'), eq(teamSeasonSnapshot.season, 2026))).orderBy(asc(teamSeasonSnapshot.id)).all());
    expect(b.team).toEqual(s.db.select().from(team).where(eq(team.id, 'ATL')).get());
    expect(b.rosterSlots).toEqual(s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'ATL')).orderBy(asc(rosterSlot.id)).all());
    expect(b.capHolds).toEqual(s.db.select().from(capHold).where(and(eq(capHold.teamId, 'ATL'), eq(capHold.season, 2026))).orderBy(asc(capHold.id)).all());
    expect(b.capExceptions).toEqual(s.db.select().from(capException).where(and(eq(capException.teamId, 'ATL'), eq(capException.season, 2026))).orderBy(asc(capException.id)).all());
    expect(b.financials).toEqual({ source: 'LEAGUE_FINANCIALS', projected: fin.isProjection, leagueRow: fin, projection: null });
    expect(b).not.toHaveProperty('taxTeamSalary');
    expect(b).not.toHaveProperty('taxBill');
    expect(b).not.toHaveProperty('floorShortfall');
  });

  it.each(['missing', 'invalid'] as const)('rejects %s authority atomically before the last game', kind => {
    const s = setup();
    if (kind === 'missing') s.db.delete(leagueFinancials).where(eq(leagueFinancials.season, 2026)).run();
    else s.db.update(leagueFinancials).set({ cap: -1 }).where(eq(leagueFinancials.season, 2026)).run();
    const before = snapshot(s);
    expect(() => advance(s, 'day')).toThrow(/LAST_GAME_BOOKS.*(MISSING|MALFORMED)/);
    expect(snapshot(s)).toBe(before);
  });

  it('preserves the original legacy projection and provenance without normalizing its shape', () => {
    const s = setup();
    s.db.delete(leagueFinancials).where(eq(leagueFinancials.season, 2026)).run();
    const raw = { ...financialsRowFor(2026, []), provenance: { source: 'fixture', nullable: null }, extra: 17 };
    const settings = s.db.select().from(saveMeta).get()!.settings;
    s.db.update(saveMeta).set({ settings: { ...settings, offseason: { ...offseasonSettings(s), financials: { 2026: raw } } } }).run();
    capture(s);
    expect(books(s)!.ATL!.financials).toEqual({ source: 'OFFSEASON_PROJECTION', projected: true, leagueRow: null, projection: raw });
  });

  it.each(['game', 'phase', 'capture'] as const)('rolls back every table on late %s failure and succeeds on retry', kind => {
    const s = setup(), before = snapshot(s);
    const trigger = kind === 'game'
      ? "CREATE TRIGGER fail_boundary BEFORE INSERT ON team_game_log BEGIN SELECT RAISE(ABORT, 'late boundary failure'); END"
      : kind === 'phase'
      ? "CREATE TRIGGER fail_boundary BEFORE UPDATE ON season BEGIN SELECT RAISE(ABORT, 'late boundary failure'); END"
      : "CREATE TRIGGER fail_boundary BEFORE INSERT ON save_namespace WHEN NEW.key = 'archive:offseason.lastRegularSeasonGameBooks:2026' BEGIN SELECT RAISE(ABORT, 'late boundary failure'); END";
    s.sqlite.exec(trigger);
    expect(() => advance(s, 'day')).toThrow('late boundary failure');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_boundary');
    expect(advance(s, 'day').gamesPlayed).toBe(1);
    expect(books(s)!.ATL).toBeDefined();
  });

  it('replays without any writes or replacement, and reads are write-free', () => {
    const s = setup(); capture(s);
    const before = snapshot(s), n = changes(s);
    capture(s); books(s); offseasonSettings(s);
    expect(snapshot(s)).toBe(before); expect(changes(s)).toBe(n);
    s.db.update(contractYear).set({ taxHit: 999 }).run();
    const after = snapshot(s), m = changes(s);
    capture(s);
    expect(snapshot(s)).toBe(after); expect(changes(s)).toBe(m);
  });

  it('rolls back earlier team boundaries when a later game in the same advance fails', () => {
    const s = setup(), before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_later_game BEFORE UPDATE ON game WHEN NEW.id = 'last-2' AND NEW.status = 'FINAL' BEGIN SELECT RAISE(ABORT, 'later game failure'); END");
    expect(() => advance(s, 'week')).toThrow('later game failure');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_later_game');
    expect(advance(s, 'week').gamesPlayed).toBe(3);
    expect(Object.keys(books(s)!)).toEqual([...ids]);
    expect(ids.map(id => books(s)![id]!.date)).toEqual([date, addDays(date, 1), addDays(date, 2), addDays(date, 2)]);
  });

  it('reopens persisted evidence and restores the pre-boundary backup deterministically', () => {
    const path = tempPath(); let s = setup(path);
    const backup = tempPath(); s.sqlite.prepare('VACUUM INTO ?').run(backup);
    advance(s, 'day'); const after = snapshot(s), evidence = books(s);
    s.close(); s = track(openSaveDb(path));
    expect(snapshot(s)).toBe(after); expect(books(s)).toEqual(evidence);
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    advance(s, 'day'); expect(snapshot(s)).toBe(after);
  });

  it('never backfills FINAL or already-passed games from later available books', () => {
    const s = setup();
    s.db.update(game).set({ status: 'FINAL', homeScore: 101, awayScore: 99 }).where(eq(game.id, 'last-0')).run();
    const before = snapshot(s), n = changes(s); capture(s);
    expect(snapshot(s)).toBe(before); expect(changes(s)).toBe(n); expect(books(s)).toBeUndefined();
    s.db.update(game).set({ status: 'SCHEDULED' }).where(eq(game.id, 'last-0')).run();
    s.db.update(saveMeta).set({ currentDate: addDays(date, 1) }).run();
    s.db.update(contractYear).set({ taxHit: 999 }).run();
    const later = snapshot(s), m = changes(s); capture(s);
    expect(snapshot(s)).toBe(later); expect(changes(s)).toBe(m);
    advance(s, 'day'); expect(books(s)?.ATL).toBeUndefined(); expect(books(s)?.BKN).toBeDefined();
  });

  it('does not capture during quiet historical catch-up or for postseason games', () => {
    const s = setup();
    playDay(s, date, { quiet: true, developmentTick: false });
    expect(books(s)).toBeUndefined();
    s.db.update(game).set({ seasonType: 'PLAYOFFS' }).where(eq(game.id, 'last-1')).run();
    const before = snapshot(s), n = changes(s); capture(s, 'last-1', addDays(date, 1));
    expect(snapshot(s)).toBe(before); expect(changes(s)).toBe(n);
  });

  it('requires a transaction and refuses ambiguous last-date ordering without writes', () => {
    const s = setup(), before = snapshot(s);
    expect(() => captureLastRegularSeasonGameBooks(s, 'last-0', date)).toThrow(/transaction/);
    expect(snapshot(s)).toBe(before);
    const g = s.db.select().from(game).where(eq(game.id, 'last-0')).get()!;
    s.db.insert(game).values({ ...g, id: 'same-date' }).run();
    const ambiguous = snapshot(s);
    expect(() => advance(s, 'day')).toThrow(/LAST_GAME_BOOKS.*last game/);
    expect(snapshot(s)).toBe(ambiguous);
  });
});
