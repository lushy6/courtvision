import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { game, inboxMessage, playoffSeries, saveMeta, team } from '@nba/schema';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';
import { and, eq, like } from 'drizzle-orm';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { cupGroups, progressCup, rankGroup, type CupGroupRow } from './cup.js';
import { advance, ensureSchedule, initializeSeason } from './loop.js';
import { seasonSeries } from './postseason.js';
import { readOfficialSchedule, scheduleSourceOf } from './officialSchedule.js';
import { teamSchedule } from './views.js';

type G = typeof game.$inferSelect;
const g = (home: string, away: string, hs: number, as: number): G => ({ homeTeamId: home, awayTeamId: away, homeScore: hs, awayScore: as } as G);
const row = (teamId: string, wins: number, pointDiff = 0, points = 0): CupGroupRow => ({ teamId, wins, losses: 4 - wins, pointDiff, points, rank: 0 });

describe('League Cup group tiebreakers', () => {
  it('ranks by record, then head-to-head among the tied, then regulation point differential and points', () => {
    const rows = [row('A', 3, 5), row('B', 3, 20), row('C', 2), row('D', 1), row('E', 1, -10, 400)];
    const games = [g('A', 'B', 110, 100), g('D', 'E', 100, 99)];
    expect(rankGroup(rows, games, new Map(), 1).map((r) => r.teamId)).toEqual(['A', 'B', 'C', 'D', 'E']);
    // No head-to-head between the tied: regulation point differential, then regulation points.
    expect(rankGroup([row('A', 3, 5), row('B', 3, 20)], [], new Map(), 1).map((r) => r.teamId)).toEqual(['B', 'A']);
    expect(rankGroup([row('A', 3, 5, 410), row('B', 3, 5, 420)], [], new Map(), 1).map((r) => r.teamId)).toEqual(['B', 'A']);
  });

  it('skips a scoring criterion when any tied team lacks it (imported score-only finals), never treating it as 0', () => {
    const unknown = (id: string, pointDiff: number | null, points: number | null): CupGroupRow => ({ ...row(id, 3), pointDiff, points });
    // B's differential is unknown: differential is skipped for the tie, so points decide (A 420 > B 410).
    expect(rankGroup([unknown('A', -50, 420), unknown('B', null, 410)], [], new Map(), 1).map((r) => r.teamId)).toEqual(['A', 'B']);
    // Both scoring criteria unknown for one team: prior-season record decides.
    expect(rankGroup([unknown('A', 30, 450), unknown('B', 0, null)], [], new Map([['A', 0.3], ['B', 0.7]]), 1).map((r) => r.teamId)).toEqual(['A', 'B']);
    expect(rankGroup([unknown('A', 30, null), unknown('B', 0, null)], [], new Map([['A', 0.3], ['B', 0.7]]), 1).map((r) => r.teamId)).toEqual(['A', 'B']);
    expect(rankGroup([unknown('A', null, null), unknown('B', 0, null)], [], new Map([['A', 0.3], ['B', 0.7]]), 1).map((r) => r.teamId)).toEqual(['B', 'A']);
  });

  it('falls back to prior-season record, then a seeded draw that is stable for a seed', () => {
    expect(rankGroup([row('A', 2), row('B', 2)], [], new Map([['A', 0.4], ['B', 0.6]]), 1).map((r) => r.teamId)).toEqual(['B', 'A']);
    const a = rankGroup([row('A', 2), row('B', 2), row('C', 2)], [], new Map(), 99).map((r) => r.teamId);
    expect(rankGroup([row('C', 2), row('A', 2), row('B', 2)], [], new Map(), 99).map((r) => r.teamId)).toEqual(a);
  });
});

const hasData = existsSync(DEFAULT_LEAGUE) && existsSync(DEFAULT_SCHEDULE);
describe.skipIf(!hasData)('League Cup through the Championship Game (official 2026-27 schedule)', () => {
  it('draws 6 groups, plays the knockout, backfills everyone to 82 and keeps the final out of the standings', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const save = createSaveFromLeague(':memory:', league, { name: 'cup', saveSeed: 41, startDate: '2026-12-20', userTeamId: 'CHI' });
    try {
      const st = save.db.select().from(saveMeta).get()!.settings as Record<string, unknown>;
      save.db.update(saveMeta).set({ settings: { ...st, scheduleSource: scheduleSourceOf(readOfficialSchedule(DEFAULT_SCHEDULE)!) } }).run();
      initializeSeason(save, { schedulePath: DEFAULT_SCHEDULE });

      const groups = cupGroups(save, 2026);
      expect(groups.map((x) => x.rows.length)).toEqual([5, 5, 5, 5, 5, 5]);
      expect(groups.filter((x) => x.conference === 'EAST')).toHaveLength(3);

      const series = save.db.select().from(playoffSeries).where(like(playoffSeries.round, 'CUP_%')).all();
      expect(series.map((x) => x.round).sort()).toEqual(['CUP_FINAL', 'CUP_QF', 'CUP_QF', 'CUP_QF', 'CUP_QF', 'CUP_SF', 'CUP_SF']);
      expect(series.every((x) => x.winnerTeamId)).toBe(true);
      const qf = series.filter((x) => x.round === 'CUP_QF').flatMap((x) => [x.highSeedTeamId, x.lowSeedTeamId]);
      for (const grp of groups) expect(qf).toContain(grp.rows[0]!.teamId); // every group winner advanced

      const games = save.db.select().from(game).where(eq(game.season, 2026)).all();
      const regular = games.filter((x) => x.seasonType === 'REGULAR_SEASON');
      expect(regular).toHaveLength(1230);
      const per = new Map<string, number>(); const day = new Set<string>();
      for (const x of games) for (const t of [x.homeTeamId, x.awayTeamId]) {
        if (x.seasonType === 'REGULAR_SEASON') per.set(t, (per.get(t) ?? 0) + 1);
        expect(day.has(`${x.date}:${t}`)).toBe(false);
        day.add(`${x.date}:${t}`);
      }
      expect(new Set(per.values())).toEqual(new Set([82]));
      const final = games.find((x) => x.seasonType === 'CUP_FINAL')!;
      expect(final).toMatchObject({ status: 'FINAL', neutralSite: true, isCupGame: true });
      // League games resume inside the calendar window, so the final takes the last empty night, never a later one.
      expect(final.date).toBe(addDays(buildLeagueCalendar(2026).keyDates.cupKnockoutStart, 3));
      const schedule = teamSchedule(save, final.homeTeamId)!;
      expect(schedule.games.find((x) => x.id === final.id)?.isCupGame).toBe(true);
      expect(schedule.games.filter((x) => x.isCupGame)).toHaveLength(7);
      expect(schedule.games.some((x) => x.isCupGame === false)).toBe(true);

      const history = (save.db.select().from(saveMeta).get()!.settings as { cupHistory?: Record<string, { winnerTeamId: string; mvpPlayerId: string | null; championPlayerIds: string[] }> }).cupHistory?.['2026'];
      expect(history?.winnerTeamId).toBe(series.find((x) => x.round === 'CUP_FINAL')!.winnerTeamId);
      expect(history?.championPlayerIds.length).toBeGreaterThan(0);
      expect(history?.championPlayerIds).toContain(history?.mvpPlayerId);
      expect((save.db.select().from(saveMeta).get()!.settings as { scheduleSource?: { cupKnockout?: string } }).scheduleSource?.cupKnockout).toBe('DONE');
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, '2026-cup-champion')).get()?.body).toMatch(/does not count in the standings/);
      // Cup knockout rows must never look like a started League postseason (desktop smoke: playoffs never began).
      expect(seasonSeries(save, 2026).size).toBe(0);
    } finally { save.close(); }
  }, 300_000);
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('League Cup on a generated season (P11-3b)', () => {
  it('the normal generated season schedules Cup groups, fills 82 games and crowns a champion', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const save = createSaveFromLeague(':memory:', league, { name: 'cup-gen', saveSeed: 41, userTeamId: 'CHI' });
    try {
      const k = buildLeagueCalendar(2026).keyDates;
      save.db.delete(game).where(eq(game.season, 2026)).run();
      expect(ensureSchedule(save)).toBe(1200);
      const sched = save.db.select().from(game).where(eq(game.season, 2026)).all();
      expect(sched.filter(g => g.isCupGame)).toHaveLength(60);
      let n = 0;
      for (const x of sched) {
        const done = x.date < k.cupKnockoutStart;
        n++;
        if (done) save.db.update(game).set({ status: 'FINAL', homeScore: 120 + (n % 17), awayScore: 100 + ((n * 7) % 13), periods: 4 }).where(eq(game.id, x.id)).run();
      }
      progressCup(save, 2026, k.cupKnockoutStart);
      expect(cupGroups(save, 2026).map((x) => x.rows.length)).toEqual([5, 5, 5, 5, 5, 5]);
      expect(save.db.select().from(playoffSeries).where(like(playoffSeries.round, 'CUP_QF')).all()).toHaveLength(4);
      expect(save.db.select().from(game).where(like(game.id, '2026-CUP-X-%')).all()).toHaveLength(22);
      // Deterministic results exercise the real daily knockout hook without simulating a whole season.
      for (let date = k.cupKnockoutStart; date <= addDays(k.cupFinal, 7); date = addDays(date, 1)) {
        progressCup(save, 2026, date);
        for (const g of save.db.select().from(game).where(eq(game.date, date)).all()) {
          save.db.update(game).set({ status: 'FINAL', homeScore: 110, awayScore: 100, periods: 4 }).where(eq(game.id, g.id)).run();
        }
        progressCup(save, 2026, date);
      }
      const final = save.db.select().from(playoffSeries).where(eq(playoffSeries.round, 'CUP_FINAL')).get()!;
      expect(final.winnerTeamId).toBeTruthy();
      // A generated schedule reserves the window, so the final keeps its usual night.
      expect(save.db.select().from(game).where(eq(game.id, '2026-CUP_FINAL-G1')).get()!.date).toBe(addDays(k.cupKnockoutStart, 5));
      expect(save.db.select().from(saveMeta).get()!.settings).toMatchObject({ scheduleSource: { cupKnockout: 'DONE' }, cupHistory: { 2026: { winnerTeamId: final.winnerTeamId } } });
      // Knockout/champion announcements are informational and never block automatic advance.
      save.db.update(saveMeta).set({ currentDate: addDays(k.cupFinal, 1) }).run();
      expect(advance(save, 'day')).toMatchObject({ stoppedReason: 'COMPLETED', daysAdvanced: 1 });
      const regular = save.db.select().from(game).where(eq(game.seasonType, 'REGULAR_SEASON')).all();
      expect(regular).toHaveLength(1230);
      for (const t of save.db.select().from(team).all()) expect(regular.filter(g => g.homeTeamId === t.id || g.awayTeamId === t.id)).toHaveLength(82);
    } finally { save.close(); }
  }, 120_000);

  it('still records the champion when busy finalists push the final past its calendar week', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const save = createSaveFromLeague(':memory:', league, { name: 'cup-late', saveSeed: 41, userTeamId: 'CHI' });
    try {
      const k = buildLeagueCalendar(2026).keyDates;
      save.db.delete(game).where(eq(game.season, 2026)).run();
      ensureSchedule(save);
      let n = 0;
      for (const x of save.db.select().from(game).where(eq(game.season, 2026)).all()) {
        n++;
        if (x.date < k.cupKnockoutStart) save.db.update(game).set({ status: 'FINAL', homeScore: 120 + (n % 17), awayScore: 100 + ((n * 7) % 13), periods: 4 }).where(eq(game.id, x.id)).run();
      }
      const late = addDays(k.cupFinal, 12);
      for (let date = k.cupKnockoutStart; date <= addDays(late, 1); date = addDays(date, 1)) {
        progressCup(save, 2026, date);
        save.db.update(game).set({ date: late }).where(and(eq(game.id, '2026-CUP_FINAL-G1'), eq(game.status, 'SCHEDULED'))).run();
        for (const g of save.db.select().from(game).where(eq(game.date, date)).all()) {
          save.db.update(game).set({ status: 'FINAL', homeScore: 110, awayScore: 100, periods: 4 }).where(eq(game.id, g.id)).run();
        }
        progressCup(save, 2026, date);
      }
      expect(save.db.select().from(playoffSeries).where(eq(playoffSeries.round, 'CUP_FINAL')).get()!.winnerTeamId).toBeTruthy();
    } finally { save.close(); }
  }, 120_000);
});
