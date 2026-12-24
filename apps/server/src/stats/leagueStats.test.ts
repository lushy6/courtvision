import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { game, playerSeasonStats } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureSchedule, playDay } from '../season/loop.js';
import { leagueStatsView } from './leagueStats.js';

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('P10-7 league player stats', () => {
  const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
  const save = createSaveFromLeague(':memory:', league, { name: 'stats-view', saveSeed: 41, userTeamId: 'BOS' });
  afterAll(() => save.close());
  ensureSchedule(save);
  const days = [...new Set(save.db.select({ d: game.date }).from(game).where(eq(game.seasonType, 'REGULAR_SEASON')).orderBy(asc(game.date)).all().map((g) => g.d))].slice(0, 4);
  for (const d of days) playDay(save, d as never, { quiet: true, developmentTick: false });

  it('one row per player whose totals match the stored season rows, with advanced metrics and qualification', () => {
    const v = leagueStatsView(save);
    const stored = save.db.select().from(playerSeasonStats).where(eq(playerSeasonStats.seasonType, 'REGULAR_SEASON')).all();
    expect(v.rows.length).toBe(new Set(stored.map((r) => r.playerId)).size);
    expect(v.rows.reduce((t, r) => t + r.pts, 0)).toBe(stored.reduce((t, r) => t + r.pts, 0));
    const top = v.rows[0]!;
    expect(top.pts).toBeGreaterThan(0);
    expect(top.tsPct).not.toBeNull();
    expect(top.bpm).not.toBeNull();
    expect(v.qualifiedMinGames).toBeGreaterThan(0);
    expect(v.rows.every((r) => r.qualified === (r.gp >= v.qualifiedMinGames))).toBe(true);
    expect(v.rows.every((r) => r.teams.includes(r.teamId))).toBe(true);
    expect(leagueStatsView(save, 'PLAYOFFS').rows).toEqual([]);
  });

  it('serves the view and rejects an unknown season type', async () => {
    const app = buildApp(save);
    try {
      const ok = await app.inject({ method: 'GET', url: '/api/stats/players' });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().rows.length).toBeGreaterThan(0);
      expect((await app.inject({ method: 'GET', url: '/api/stats/players?type=PRESEASON' })).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
