import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import { buildLeagueCalendar, resolveOfficialActiveList, twoWayAllowance, TWO_WAY_FULL_ALLOWANCE } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import { DAY_TO_DAY_MAX_DAYS } from '@nba/health';
import {
  activeListChoice, contract, game, gameClock, gameRosterCommit, gameRosterMember, injury, openSaveDb, player, playerGameLog, rosterSlot, saveMeta,
  teamActiveListDay, transactionLedger, twoWayUsageCoverage, type SaveHandle,
} from '@nba/schema';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { waiveContract } from '../roster/waive.js';
import { rollGameInjuries } from './health.js';
import { updateSettingsNamespace } from '../save/settingsMemo.js';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ActiveListBlockedError, dayFacts, loadTeamListContext, playerTwoWayUsage, resolveTeamList, sha256, teamUnder15Usage } from './activeLists.js';
import { liveSessionManager, LiveSessionError } from './liveSession.js';
import { advance, ensureSchedule, initializeSeason, playDay } from './loop.js';
import { verifyAndReplayGame } from './replay.js';
import { requireActiveListLeague } from './activeListsTestGate.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
requireActiveListLeague(hasLeague);
const TIMEOUT = 90_000;

describe.skipIf(!hasLeague)('Task 4A season-loop integration (real 2026-27 league)', { timeout: TIMEOUT }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const handles: SaveHandle[] = [];
  const dirs: string[] = [];
  const make = (seed: number, path = ':memory:') => {
    const s = createSaveFromLeague(path, league, { name: `al-${seed}`, saveSeed: seed, userTeamId: 'BOS' });
    initializeSeason(s);
    handles.push(s);
    return s;
  };
  afterEach(() => liveSessionManager.clearAll());
  afterAll(() => {
    for (const h of handles) { try { h.close(); } catch { /* closed */ } }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, 60_000); // closing large real-league saves can exceed 10 s under full-suite load
  const m = (s: SaveHandle) => s.db.select().from(saveMeta).get()!;
  const season = 2026;
  const nextUserGame = (s: SaveHandle) => s.db.select().from(game)
    .where(and(eq(game.status, 'SCHEDULED'), or(eq(game.homeTeamId, 'BOS'), eq(game.awayTeamId, 'BOS')))).orderBy(game.date).get()!;
  const counts = (s: SaveHandle) => ({
    commits: s.db.select({ n: sql<number>`count(*)` }).from(gameRosterCommit).get()!.n,
    members: s.db.select({ n: sql<number>`count(*)` }).from(gameRosterMember).get()!.n,
    charges: s.db.select({ n: sql<number>`coalesce(sum(${gameRosterMember.playerCharge}),0)` }).from(gameRosterMember).get()!.n,
  });

  it('records the coverage boundary and writes two receipts per FINAL official game that match the engine identities', () => {
    const s = make(31);
    expect(s.db.select().from(twoWayUsageCoverage).all()).toEqual([
      expect.objectContaining({ season, source: 'SIMULATED_FROM_OPENING', coverageStart: buildLeagueCalendar(season).keyDates.regularSeasonStart }),
    ]);
    const finals = s.db.select().from(game).where(eq(game.status, 'FINAL')).all();
    expect(finals.length).toBeGreaterThan(50);
    for (const g of finals) {
      const commits = s.db.select().from(gameRosterCommit).where(eq(gameRosterCommit.gameId, g.id)).all();
      expect(commits.map((c) => c.teamId).sort()).toEqual([g.homeTeamId, g.awayTeamId].sort());
      for (const c of commits) {
        expect(c.activeIds.length).toBeLessThanOrEqual(15);
        expect(c.activeIds.length).toBeGreaterThanOrEqual(11);
        expect(c.provenance).toBe('SIMULATED_FROM_OPENING');
        const pool = new Set(c.playingIds);
        const logs = s.db.select().from(playerGameLog).where(and(eq(playerGameLog.gameId, g.id), eq(playerGameLog.teamId, c.teamId))).all();
        // Receipts equal saved input membership: every engine log identity is an ACTIVE, playable listed player.
        expect(logs.length).toBe(pool.size);
        for (const l of logs) expect(pool.has(l.playerId)).toBe(true);
        for (const id of c.playingIds) expect(c.activeIds).toContain(id);
      }
      expect(s.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get()).toMatchObject({ lifecycle: 'FINAL', clockSource: 'SIMULATED_SCHEDULE' });
    }
    // Charges follow ACTIVE two-way designation exactly; nobody inactive is charged.
    const members = s.db.select().from(gameRosterMember).all();
    for (const mm of members) expect(mm.playerCharge).toBe(mm.designation === 'ACTIVE' && mm.contractKind === 'TWO_WAY' ? 1 : 0);
    const facts = dayFacts(s, season, m(s).currentDate as IsoDate);
    for (const t of ['BOS', 'NYK', 'LAL']) {
      const u = teamUnder15Usage(s, facts, t);
      expect(u.state).toBe('COMPLETE');
      expect(u.used!).toBeLessThanOrEqual(90);
    }
  });

  it('an ACTIVE two-way who cannot play is charged without a fabricated appearance; INACTIVE players are not', () => {
    const s = make(32);
    const g = nextUserGame(s);
    const facts = dayFacts(s, season, g.date as IsoDate);
    const staff = resolveTeamList(s, facts, 'BOS', g.id, 'REGULAR_SEASON');
    const twoWay = staff.ctx.candidates.find((c) => c.contractKind === 'TWO_WAY' && c.twoWayUsage?.state === 'COMPLETE' && c.withTeam);
    expect(twoWay, 'BOS needs a two-way with complete usage').toBeDefined();
    s.db.update(rosterSlot).set({ isInactive: true }).where(eq(rosterSlot.playerId, twoWay!.playerId)).run();
    const standards = staff.ctx.candidates.filter((c) => c.contractKind === 'STANDARD' && c.withTeam).slice(0, 13).map((c) => c.playerId);
    const before = playerTwoWayUsage(s, facts, twoWay!.playerId, '2026-07-01');
    s.db.insert(activeListChoice).values({ gameId: g.id, teamId: 'BOS', activeIds: [...standards, twoWay!.playerId], planHash: 'test', idempotencyKey: 'k', requestHash: 'h', savedOn: m(s).currentDate }).run();
    while (s.db.select().from(game).where(eq(game.id, g.id)).get()!.status !== 'FINAL') advance(s, 'day');
    const row = s.db.select().from(gameRosterMember).where(and(eq(gameRosterMember.gameId, g.id), eq(gameRosterMember.playerId, twoWay!.playerId))).get()!;
    expect(row).toMatchObject({ designation: 'ACTIVE', canPlay: false, playerCharge: 1 });
    expect(s.db.select().from(playerGameLog).where(and(eq(playerGameLog.gameId, g.id), eq(playerGameLog.playerId, twoWay!.playerId))).get()).toBeUndefined();
    expect(s.db.select().from(gameRosterCommit).where(and(eq(gameRosterCommit.gameId, g.id), eq(gameRosterCommit.teamId, 'BOS'))).get()!.selection).toBe('USER');
    const after = playerTwoWayUsage(s, dayFacts(s, season, m(s).currentDate as IsoDate), twoWay!.playerId, '2026-07-01');
    expect(after.used).toBe(before.used! + 1);
    expect(after.persisted).toBe(true);
    const inactive = s.db.select().from(gameRosterMember).where(and(eq(gameRosterMember.gameId, g.id), eq(gameRosterMember.teamId, 'BOS'), sql`${gameRosterMember.designation} != 'ACTIVE'`)).all();
    for (const r of inactive) expect([r.playerCharge, r.under15Charge]).toEqual([0, 0]);
  });

  it('ruling 2026-11-14: four healthy players no longer deadlock; the game plays with an undermanned GAME_CONVENTION receipt', () => {
    const s = make(34);
    const g = nextUserGame(s);
    const bos = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all().map((r) => r.playerId);
    for (const id of bos.slice(4)) s.db.update(player).set({ injuryStatus: 'Out' }).where(eq(player.personId, id)).run();
    while (s.db.select().from(game).where(eq(game.id, g.id)).get()!.status !== 'FINAL') advance(s, 'day');
    const commit = s.db.select().from(gameRosterCommit).where(and(eq(gameRosterCommit.gameId, g.id), eq(gameRosterCommit.teamId, 'BOS'))).get()!;
    expect(commit.selection).toBe('STAFF');
    expect(commit.playingIds).toHaveLength(5);
    const w = commit.warnings.find((x) => x.code === 'ACTIVE_LIST_UNDERMANNED_WARNING');
    expect(w?.detail).toMatch(/^GAME_CONVENTION:ACTIVE_LIST_UNDERMANNED_V1/);
    const logs = s.db.select().from(playerGameLog).where(and(eq(playerGameLog.gameId, g.id), eq(playerGameLog.teamId, 'BOS'))).all();
    expect(logs.every((l) => commit.playingIds.includes(l.playerId))).toBe(true);
  });

  it('a team that cannot dress five at all stops the whole day atomically', () => {
    const s = make(33);
    const g = nextUserGame(s);
    const before = { ...counts(s), finals: s.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.status, 'FINAL')).get()!.n, date: m(s).currentDate };
    const bos = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all().map((r) => r.playerId);
    for (const id of bos.slice(4)) s.db.delete(rosterSlot).where(and(eq(rosterSlot.teamId, 'BOS'), eq(rosterSlot.playerId, id))).run();
    let err: unknown;
    try { while (s.db.select().from(game).where(eq(game.id, g.id)).get()!.status !== 'FINAL') advance(s, 'day'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ActiveListBlockedError);
    expect((err as ActiveListBlockedError).blockers.map((b) => b.code)).toContain('ACTIVE_PLAYABLE_MINIMUM');
    // The failed day (all of its games, receipts, charges and the date) rolled back.
    const finalsAfter = s.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.status, 'FINAL')).get()!.n;
    const sameDayGames = s.db.select().from(game).where(eq(game.date, g.date)).all();
    expect(sameDayGames.every((x) => x.status === 'SCHEDULED')).toBe(true);
    expect(m(s).currentDate <= g.date).toBe(true);
    expect(finalsAfter).toBeGreaterThanOrEqual(before.finals);
    expect(s.db.select().from(gameRosterCommit).where(eq(gameRosterCommit.gameId, g.id)).all()).toEqual([]);
  });

  it('a failed standalone catch-up day rolls back coverage and duty evidence', () => {
    const s = make(33);
    const g = nextUserGame(s);
    s.db.delete(twoWayUsageCoverage).run();
    const dutyBefore = s.db.select().from(teamActiveListDay).all();
    const before = counts(s);
    const bos = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all();
    for (const row of bos.slice(4)) {
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, row.playerId)).run();
      s.db.update(contract).set({ terminatedDate: g.date }).where(eq(contract.playerId, row.playerId)).run();
    }
    // No outer advance/commit transaction: this is the catch-up caller's contract.
    expect(() => playDay(s, g.date as IsoDate, { quiet: true, developmentTick: false })).toThrow(ActiveListBlockedError);
    expect(s.db.select().from(twoWayUsageCoverage).all()).toEqual([]);
    expect(s.db.select().from(teamActiveListDay).all()).toEqual(dutyBefore);
    expect(counts(s)).toEqual(before);
    expect(s.db.select().from(game).where(eq(game.date, g.date)).all().every((x) => x.status === 'SCHEDULED')).toBe(true);
    // Empty dates must still persist duty evidence and the convention boundary.
    const emptyDate = g.date as IsoDate;
    s.db.delete(game).where(eq(game.date, emptyDate)).run();
    expect(playDay(s, emptyDate, { quiet: true, developmentTick: false })).toBe(0);
    expect(s.db.select().from(twoWayUsageCoverage).all()).toHaveLength(1);
    expect(s.db.select().from(teamActiveListDay).where(eq(teamActiveListDay.date, emptyDate)).all().length).toBeGreaterThan(0);
  });

  it('live start marks tipoff without charging; abandon keeps it; a same-date health change rejects the commit', () => {
    const s = make(34);
    const g = nextUserGame(s);
    while (m(s).currentDate < g.date) advance(s, 'day');
    const before = counts(s);
    liveSessionManager.startSession(s, g.id);
    expect(s.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get()).toMatchObject({ lifecycle: 'IN_PROGRESS', tipoffDate: g.date });
    liveSessionManager.abandonSession(g.id);
    expect(counts(s)).toEqual(before);
    expect(s.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get()!.lifecycle).toBe('IN_PROGRESS');

    liveSessionManager.startSession(s, g.id);
    while (!liveSessionManager.stepSession(g.id).step.isGameOver) { /* play to the end */ }
    const rec = liveSessionManager.getActiveSession(g.id)!;
    const starter = rec.session.getResult().playerLogs.find((p) => p.teamId === 'BOS' && p.started)!;
    s.db.update(player).set({ injuryStatus: 'Out' }).where(eq(player.personId, starter.playerId)).run();
    let err: unknown;
    try { liveSessionManager.commitSession(s, g.id); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(LiveSessionError);
    expect((err as LiveSessionError).code).toBe('SESSION_STALE');
    expect(s.db.select().from(game).where(eq(game.id, g.id)).get()!.status).toBe('SCHEDULED');
    expect(counts(s)).toEqual(before);
  });

  it('a clean live commit writes the same receipts it was started with', () => {
    const s = make(35);
    const g = nextUserGame(s);
    while (m(s).currentDate < g.date) advance(s, 'day');
    liveSessionManager.startSession(s, g.id);
    const locks = liveSessionManager.getActiveSession(g.id)!.lists;
    while (!liveSessionManager.stepSession(g.id).step.isGameOver) { /* play */ }
    liveSessionManager.commitSession(s, g.id);
    const commits = s.db.select().from(gameRosterCommit).where(eq(gameRosterCommit.gameId, g.id)).all();
    expect(commits.map((c) => [c.teamId, c.inputHash]).sort()).toEqual(locks.map((l) => [l.teamId, l.version]).sort());
  });

  it.each([0, DAY_TO_DAY_MAX_DAYS])('live commit preserves locks when day-start recovery flips health (%i days remaining)', (daysLeft) => {
    const s = make(35);
    const g = nextUserGame(s);
    while (m(s).currentDate < g.date) advance(s, 'day');
    const listed = resolveTeamList(s, dayFacts(s, season, g.date as IsoDate), 'BOS', g.id, 'REGULAR_SEASON');
    const id = listed.plan.playingEligibleIds[0]!;
    s.db.delete(injury).where(eq(injury.playerId, id)).run();
    s.db.insert(injury).values({
      id: `review-recovery-${daysLeft}`, playerId: id, class: 'MINOR', bodyPart: 'Ankle',
      dateOccurred: addDays(g.date as IsoDate, -5), expectedReturn: addDays(g.date as IsoDate, daysLeft), earlyReturnOverride: false,
    }).run();
    s.db.update(player).set({ injuryStatus: 'Out (Ankle)' }).where(eq(player.personId, id)).run();
    liveSessionManager.startSession(s, g.id);
    const locks = liveSessionManager.getActiveSession(g.id)!.lists;
    while (!liveSessionManager.stepSession(g.id).step.isGameOver) { /* play */ }
    liveSessionManager.commitSession(s, g.id);
    expect(s.db.select().from(player).where(eq(player.personId, id)).get()!.injuryStatus)
      .toBe(daysLeft === 0 ? 'HEALTHY' : 'Day To Day (Ankle)');
    const commits = s.db.select().from(gameRosterCommit).where(eq(gameRosterCommit.gameId, g.id)).all();
    expect(commits.map((c) => [c.teamId, c.inputHash]).sort()).toEqual(locks.map((l) => [l.teamId, l.version]).sort());
    expect(commits.find((c) => c.teamId === 'BOS')!.playingIds).not.toContain(id);
    expect(s.db.select().from(game).where(eq(game.id, g.id)).get()!.status).toBe('FINAL');
  });

  it('replay never charges, and disk reopen reconstructs the same usage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-4a-'));
    dirs.push(dir);
    const path = join(dir, 'al.sqlite');
    const s = make(36, path);
    advance(s, 'week');
    const facts = dayFacts(s, season, m(s).currentDate as IsoDate);
    const twoWays = s.db.select().from(rosterSlot).where(eq(rosterSlot.slotType, 'TWO_WAY')).all().map((r) => r.playerId).slice(0, 6);
    const usage = (h: SaveHandle) => twoWays.map((id) => playerTwoWayUsage(h, dayFacts(h, season, facts.date), id, '2026-07-01').used);
    const teams = (h: SaveHandle) => ['BOS', 'MIA', 'GSW'].map((t) => teamUnder15Usage(h, dayFacts(h, season, facts.date), t).used);
    const before = { counts: counts(s), usage: usage(s), teams: teams(s) };
    const someFinal = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    expect(verifyAndReplayGame(s, someFinal.id).gameId).toBe(someFinal.id);
    expect(counts(s)).toEqual(before.counts);
    s.close();
    const reopened = openSaveDb(path);
    handles.push(reopened);
    expect({ counts: counts(reopened), usage: usage(reopened), teams: teams(reopened) }).toEqual(before);
  });

  it('postseason lists exclude two-ways and apply the March 1 waiver-request cutoff from ledger evidence', () => {
    const s = make(38);
    const g = nextUserGame(s);
    const facts = dayFacts(s, season, '2027-04-20' as IsoDate);
    const base = loadTeamListContext(s, facts, 'BOS', g.id, 'PLAYOFFS');
    const standards = base.ctx.candidates.filter((c) => c.contractKind === 'STANDARD');
    expect(standards.every((c) => c.postseasonEligible === true)).toBe(true);
    const ledger = (id: string, playerId: string, date: string) => s.db.insert(transactionLedger).values({
      id, transactionId: id, seq: 0, timestamp: date, date, season, phase: 'REGULAR_SEASON_POST_DEADLINE', type: 'WAIVE', teamId: 'NYK',
      teamIds: ['NYK'], playerIds: [playerId], pickIds: [], salaryDelta: 0, cashDelta: 0,
    }).run();
    const [early, onDay, late] = standards.slice(0, 3).map((c) => c.playerId);
    ledger('w-early', early!, '2027-02-28');
    ledger('w-onday', onDay!, '2027-03-01');
    ledger('w-late', late!, '2027-03-02');
    const after = loadTeamListContext(s, facts, 'BOS', g.id, 'PLAYOFFS');
    const elig = (id: string) => after.ctx.candidates.find((c) => c.playerId === id)!.postseasonEligible;
    // Ruling 4A5: a date-only waiver ON March 1 is on time; March 2 is late.
    expect([elig(early!), elig(onDay!), elig(late!)]).toEqual([true, true, false]);
    const plan = resolveOfficialActiveList(after.ctx);
    for (const d of plan.designations) {
      const c = after.ctx.candidates.find((x) => x.playerId === d.playerId)!;
      if (c.contractKind === 'TWO_WAY' || d.playerId === late) expect(d.designation).not.toBe('ACTIVE');
    }
  });

  it('a legacy save without a coverage boundary seeds two-way usage by GAME_CONVENTION (0 used, prorated allowance) and persists it on the first processed day', () => {
    const s = createSaveFromLeague(':memory:', league, { name: 'legacy', saveSeed: 37, userTeamId: 'BOS' });
    handles.push(s);
    ensureSchedule(s);
    s.db.delete(twoWayUsageCoverage).run();
    const today = m(s).currentDate as IsoDate;
    const cal = buildLeagueCalendar(season);
    expect(today > cal.keyDates.regularSeasonStart).toBe(true);
    const g = nextUserGame(s);
    const plan = resolveTeamList(s, dayFacts(s, season, g.date as IsoDate), 'BOS', g.id, 'REGULAR_SEASON');
    const twoWays = plan.ctx.candidates.filter((c) => c.contractKind === 'TWO_WAY');
    expect(twoWays.length).toBeGreaterThan(0);
    for (const c of twoWays) {
      // Never UNKNOWN: seeded at 0 used, allowance prorated from today (or the later signing date).
      expect(c.twoWayUsage).toMatchObject({ used: 0, state: 'COMPLETE', source: 'GAME_CONVENTION' });
      const signed = plan.contracts.get(c.playerId)!.signedDate;
      expect(c.twoWayUsage!.limit).toBe(twoWayAllowance((signed > today ? signed : today) as IsoDate, cal));
      expect(c.twoWayUsage!.limit!).toBeLessThan(TWO_WAY_FULL_ALLOWANCE);
    }
    expect(plan.ctx.teamUnder15).toMatchObject({ used: 0, state: 'COMPLETE', source: 'GAME_CONVENTION' });
    expect(plan.plan.committable).toBe(true);
    expect(plan.version).toBe(sha256(plan.plan.fingerprint));

    advance(s, 'day');
    expect(s.db.select().from(twoWayUsageCoverage).all()).toEqual([expect.objectContaining({ season, source: 'GAME_CONVENTION', coverageStart: today, recordedOn: today })]);
    const receipts = s.db.select().from(gameRosterCommit).all();
    expect(receipts.length).toBeGreaterThan(0);
    for (const r of receipts) expect(r.provenance).toBe('GAME_CONVENTION');
  });

  it('an invalid saved list falls back to the staff list at tipoff with a diagnostic instead of halting the day', () => {
    const s = make(39);
    const g = nextUserGame(s);
    while (m(s).currentDate < g.date) advance(s, 'day');
    const staff = resolveTeamList(s, dayFacts(s, season, g.date as IsoDate), 'BOS', g.id, 'REGULAR_SEASON');
    const ids = [...staff.plan.activeIds.slice(0, 12), 'not-on-this-roster'];
    s.db.insert(activeListChoice).values({ gameId: g.id, teamId: 'BOS', activeIds: ids, planHash: 'stale', idempotencyKey: 'k-stale', requestHash: 'h', savedOn: m(s).currentDate }).run();
    advance(s, 'day');
    expect(s.db.select().from(game).where(eq(game.id, g.id)).get()!.status).toBe('FINAL');
    const receipt = s.db.select().from(gameRosterCommit).where(and(eq(gameRosterCommit.gameId, g.id), eq(gameRosterCommit.teamId, 'BOS'))).get()!;
    expect(receipt.selection).toBe('STAFF');
    expect(receipt.activeIds).not.toContain('not-on-this-roster');
    expect(receipt.activeIds.length).toBeGreaterThanOrEqual(12);
    expect(receipt.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'SAVED_LIST_INVALID_FALLBACK', blockers: ['ACTIVE_NOT_ELIGIBLE'] })]));
  });

  it('a waive or a new injury clears the team\'s saved lists for games not yet tipped off (other teams untouched)', () => {
    const s = make(40);
    const upcoming = s.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), or(eq(game.homeTeamId, 'BOS'), eq(game.awayTeamId, 'BOS')))).orderBy(game.date).limit(3).all();
    const other = s.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), sql`${game.homeTeamId} != 'BOS'`, sql`${game.awayTeamId} != 'BOS'`)).orderBy(game.date).get()!;
    const save = (gameId: string, teamId: string) => s.db.insert(activeListChoice).values({ gameId, teamId, activeIds: ['x'], planHash: 'p', idempotencyKey: `k-${gameId}-${teamId}`, requestHash: 'h', savedOn: m(s).currentDate }).run();
    for (const g of upcoming) save(g.id, 'BOS');
    save(other.id, other.homeTeamId);
    const choices = (teamId: string) => s.db.select().from(activeListChoice).where(eq(activeListChoice.teamId, teamId)).all();
    expect(choices('BOS')).toHaveLength(3);

    const waivable = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), isNull(contract.terminatedDate), sql`${contract.type} != 'TWO_WAY'`)).orderBy(contract.id).all().at(-1)!;
    waiveContract(s, waivable.id);
    expect(choices('BOS')).toEqual([]);
    expect(choices(other.homeTeamId)).toHaveLength(1);

    // A new in-game injury clears the injured player's team (rollGameInjuries hook).
    for (const g of upcoming) save(g.id, 'BOS');
    const bosPlayer = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).get()!.playerId;
    const fakeResult = { playerLogs: [{ playerId: bosPlayer, teamId: 'BOS', courtTimeDs: 600 * 48, name: 'x', started: true }] };
    const injuredBefore = s.db.select({ n: sql<number>`count(*)` }).from(injury).get()!.n;
    // Real (FINAL) game ids satisfy the injury FK; the seeded roll is deterministic per game id.
    const finals = s.db.select({ id: game.id }).from(game).where(eq(game.status, 'FINAL')).all().map((r) => r.id);
    updateSettingsNamespace(s, 'game', () => ({ injuryFrequency: 0 }));
    for (const gameId of finals.slice(0, 20)) rollGameInjuries(s, m(s).currentDate as IsoDate, gameId, fakeResult as never, new Set(), true);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(injury).get()!.n).toBe(injuredBefore);
    expect(choices('BOS')).toHaveLength(upcoming.length);
    updateSettingsNamespace(s, 'game', () => ({ injuryFrequency: 1 }));
    for (const gameId of finals) {
      if (s.db.select({ n: sql<number>`count(*)` }).from(injury).get()!.n > injuredBefore) break;
      rollGameInjuries(s, m(s).currentDate as IsoDate, gameId, fakeResult as never, new Set(), true);
    }
    expect(s.db.select({ n: sql<number>`count(*)` }).from(injury).get()!.n).toBeGreaterThan(injuredBefore);
    expect(choices('BOS')).toEqual([]);
    expect(choices(other.homeTeamId)).toHaveLength(1);
  });
});
