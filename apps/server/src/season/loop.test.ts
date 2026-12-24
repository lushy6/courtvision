import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { addDays, type IsoDate } from '@nba/core';
import { game, inboxMessage, injury, player, playerGameLog, saveMeta } from '@nba/schema';
import { and, eq, lt, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { AdvanceResultDto, GameDto, InboxMessageDto, PlayerDto, StandingsDto, TeamRosterDto, TeamScheduleDto } from '../api/types.js';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { standings } from './views.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

// Real-league season simulation runs 10–14 s alone; parallel worktrees throttle CPU, so these get a
// larger budget than the global 15 s (user-approved 2026-11-07).
const LOOP_TEST_TIMEOUT_MS = 45_000;

describe.skipIf(!hasLeague)('season loop (real 2026-27 league file)', { timeout: LOOP_TEST_TIMEOUT_MS }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const save = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'loop-test', saveSeed: 7, userTeamId: 'BOS' }) : (undefined as never);
  const app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => {
    await app?.close();
    save?.close();
  });
  const get = async <T>(url: string) => {
    const r = await app.inject({ method: 'GET', url });
    expect(r.statusCode, url).toBe(200);
    return r.json() as T;
  };
  const post = (mode: string) => app.inject({ method: 'POST', url: '/api/advance', payload: { mode } });
  const startDate = () => save.db.select().from(saveMeta).get()!.currentDate;

  it('schedules 1,200 games with 30 reserved for Cup results and plays every one before the start date', () => {
    const total = save.db.select({ n: sql<number>`count(*)` }).from(game).get()!.n;
    expect(total).toBe(1200);
    const before = save.db.select().from(game).where(lt(game.date, startDate())).all();
    expect(before.length).toBeGreaterThan(50);
    expect(before.every((g) => g.status === 'FINAL' && g.homeScore !== g.awayScore)).toBe(true);
    // Catch-up is quiet: no recap messages.
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.category, 'MEDIA')).all()).toHaveLength(0);
  });

  it('standings are consistent: wins equal losses, records match games played', async () => {
    const s = await get<StandingsDto>('/api/standings');
    const rows = s.conferences.flatMap((c) => c.rows);
    expect(rows).toHaveLength(30);
    const wins = rows.reduce((a, r) => a + r.wins, 0);
    const losses = rows.reduce((a, r) => a + r.losses, 0);
    expect(wins).toBe(losses);
    expect(wins).toBe(save.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.status, 'FINAL')).get()!.n);
    for (const c of s.conferences) {
      expect(c.rows.map((r) => r.seed)).toEqual([...Array(15)].map((_, i) => i + 1));
      expect(c.rows[0]!.gb).toBe(0);
    }
  });

  it('box score: minutes sum to 240 per side (plus OT), points match the score', async () => {
    const g = save.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    const box = await get<GameDto>(`/api/games/${g.id}`);
    for (const side of [box.home, box.away]) {
      const mins = side.players.reduce((a, p) => a + p.minutes, 0);
      expect(mins).toBeCloseTo(240 + 25 * ((box.periods ?? 4) - 4), 0);
      expect(side.players.reduce((a, p) => a + p.pts, 0)).toBe(side.score);
      expect(side.players.filter((p) => p.started)).toHaveLength(5);
      expect(side.lineScore.reduce((a, b) => a + b, 0)).toBe(side.score);
    }
  });

  it('advance a week: date moves 7 days, user games produce recaps, roster shows season stats', async () => {
    const from = startDate();
    const r = await post('week');
    expect(r.statusCode).toBe(200);
    const res = r.json() as AdvanceResultDto;
    expect(res.from).toBe(from);
    expect(res.daysAdvanced).toBe(7);
    expect(res.gamesPlayed).toBeGreaterThan(30);
    expect(res.userGames.length).toBeGreaterThan(0);
    const inbox = await get<InboxMessageDto[]>('/api/inbox');
    expect(inbox.filter((m) => m.category === 'MEDIA').length).toBe(res.userGames.length);
    expect(inbox.find((m) => m.category === 'MEDIA')!.gameId).toBeTruthy();

    const roster = await get<TeamRosterDto>('/api/teams/BOS/roster');
    const withStats = roster.players.filter((p) => p.stats);
    expect(withStats.length).toBeGreaterThanOrEqual(8);
    const top = withStats.sort((a, b) => b.stats!.mpg - a.stats!.mpg)[0]!;
    expect(top.stats!.mpg).toBeGreaterThan(25);
    const p = await get<PlayerDto>(`/api/players/${top.id}`);
    expect(p.recentGames.length).toBeGreaterThan(0);
    expect(p.recentGames).toHaveLength(Math.min(10, p.stats!.gp));
    if (p.stats!.gp <= 10) expect(p.recentGames.reduce((a, g) => a + g.pts, 0) / p.recentGames.length).toBeCloseTo(p.stats!.ppg, 0);
  });

  it('team schedule lists 80 games before Cup knockout scheduling with the record', async () => {
    const s = await get<TeamScheduleDto>('/api/teams/BOS/schedule');
    expect(s.games).toHaveLength(80);
    const [w, l] = s.record.split('-').map(Number) as [number, number];
    expect(w + l).toBe(s.games.filter((g) => g.status === 'FINAL').length);
  });

  it('next-game stops on the day after the user plays', async () => {
    const res = (await post('next-game')).json() as AdvanceResultDto;
    expect(res.userGames).toHaveLength(1);
    expect(res.to > res.userGames[0]!.date).toBe(true);
  });

  it('rejects unknown modes', async () => {
    expect((await post('year')).statusCode).toBe(400);
  });

  it('every player-game log references a final game', () => {
    const orphans = save.db.select({ n: sql<number>`count(*)` }).from(playerGameLog)
      .innerJoin(game, eq(game.id, playerGameLog.gameId)).where(and(eq(game.status, 'SCHEDULED'))).get()!.n;
    expect(orphans).toBe(0);
  });
});

describe.skipIf(!hasLeague)('injuries through a month of play', { timeout: LOOP_TEST_TIMEOUT_MS }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const save = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'health-test', saveSeed: 3, userTeamId: 'BOS' }) : (undefined as never);
  const app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => {
    await app?.close();
    save?.close();
  });

  it('imported injuries get records; a month of games injures some and heals others; Out players sit', async () => {
    const start = save.db.select().from(saveMeta).get()!.currentDate;
    const imported = save.db.select().from(injury).all();
    expect(imported.length).toBe(save.db.select().from(player).all().filter((p) => p.injuryStatus !== 'HEALTHY').length);

    expect((await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'month' } })).statusCode).toBe(200);

    const all = save.db.select().from(injury).all();
    const fromGames = all.filter((i) => i.gameId);
    expect(fromGames.length).toBeGreaterThan(15); // ~30 teams × 15 games × ~0.17 per team-game
    expect(fromGames.length).toBeLessThan(200);
    expect(all.some((i) => i.actualReturn)).toBe(true);

    // Nobody plays while out: for every injury that kept a player out, no minutes between occurrence and return.
    for (const i of all.filter((x) => x.dateOccurred >= start && x.expectedReturn)) {
      const outFrom = addDays(i.dateOccurred as IsoDate, 1);
      const outUntil = addDays(i.expectedReturn as IsoDate, -4); // day-to-day for the last 3 days
      if (outUntil < outFrom) continue;
      const played = save.db.select({ g: game.date }).from(playerGameLog).innerJoin(game, eq(game.id, playerGameLog.gameId))
        .where(and(eq(playerGameLog.playerId, i.playerId), sql`${playerGameLog.secondsPlayedDs} > 0`, sql`${game.date} between ${outFrom} and ${outUntil}`)).all();
      expect(played, `${i.playerId} ${i.bodyPart}`).toEqual([]);
    }

    // Healed players are healthy unless another injury is open.
    for (const i of all.filter((x) => x.actualReturn)) {
      const stillOpen = all.some((x) => x.playerId === i.playerId && !x.actualReturn);
      if (!stillOpen) expect(save.db.select().from(player).where(eq(player.personId, i.playerId)).get()!.injuryStatus).toBe('HEALTHY');
    }
  });
});

describe.skipIf(!hasLeague)('season loop determinism', { timeout: LOOP_TEST_TIMEOUT_MS }, () => {
  it('same seed, same results', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const run = () => {
      const s = createSaveFromLeague(':memory:', league, { name: 'det', saveSeed: 11, userTeamId: 'LAL' });
      buildApp(s);
      const out = standings(s).conferences.flatMap((c) => c.rows.map((r) => `${r.teamId}:${r.wins}-${r.losses}:${r.diff}`));
      s.close();
      return out;
    };
    expect(run()).toEqual(run());
  });
});
