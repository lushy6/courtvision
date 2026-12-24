import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { game, saveMeta } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureSchedule, playDay } from '../season/loop.js';
import { AWARD_RACE_SIZE, awardRaceView, eligibilityPace } from './awardRace.js';
import { awardModelContext, awardModelRows, scoreAwardModel } from './awardModel.js';

describe('P10-8 eligibility pace', () => {
  it('projects the 65-game rule over 82 team games', () => {
    expect(eligibilityPace(10, 10)).toBe('ON_PACE');
    expect(eligibilityPace(7, 10)).toBe('AT_RISK');
    expect(eligibilityPace(40, 60)).toBe('INELIGIBLE'); // 40 + 22 remaining < 65
    expect(eligibilityPace(0, 0)).toBe('ON_PACE');
  });
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('P10-8 award race', () => {
  const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
  const save = createSaveFromLeague(':memory:', league, { name: 'race', saveSeed: 41, userTeamId: 'BOS' });
  afterAll(() => save.close());
  ensureSchedule(save);
  const days = [...new Set(save.db.select({ d: game.date }).from(game).where(eq(game.seasonType, 'REGULAR_SEASON')).orderBy(asc(game.date)).all().map((g) => g.d))].slice(0, 10);
  for (const d of days) playDay(save, d as never, { quiet: true, developmentTick: false });
  save.db.update(saveMeta).set({ currentDate: days.at(-1)! }).run();

  it('ranks top-10 ladders whose parts add up, with weekly movement against 7 days earlier', () => {
    const v = awardRaceView(save);
    for (const award of ['MVP', 'DPOY'] as const) {
      const rows = v.races[award];
      expect(rows).toHaveLength(AWARD_RACE_SIZE);
      rows.forEach((r, i) => {
        expect(r.rank).toBe(i + 1);
        expect(r.components.reduce((t, c) => t + c.value, 0)).toBeCloseTo(r.score, 9);
        if (i > 0) expect(r.score).toBeLessThanOrEqual(rows[i - 1]!.score);
      });
    }
    // 10 game days span more than a week, so last week's ladder exists and someone has a previous rank.
    expect(v.races.MVP.some((r) => r.previousRank !== null)).toBe(true);
    expect(awardRaceView(save)).toEqual(v); // pure read
  });

  it('serves the ladder', async () => {
    const app = buildApp(save);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/mvp-race' });
      expect(res.statusCode).toBe(200);
      expect(res.json().races.MVP[0].name).toBeTruthy();
    } finally { await app.close(); }
  });

  it('excludes players with no appearances from every ladder', () => {
    const playerId = awardRaceView(save).races.MVP[0]!.playerId;
    save.sqlite.exec('SAVEPOINT no_appearances');
    try {
      save.sqlite.prepare('UPDATE player_game_log SET seconds_played_ds = 0 WHERE player_id = ?').run(playerId);
      for (const rows of Object.values(awardRaceView(save).races)) {
        expect(rows.some(row => row.playerId === playerId)).toBe(false);
        expect(rows.every(row => row.gamesPlayed > 0)).toBe(true);
      }
    } finally { save.sqlite.exec('ROLLBACK TO no_appearances; RELEASE no_appearances'); }
  });

  it('distinguishes actual appearances from counted games, and hides unqualified players from the ladder', () => {
    const playerId = awardRaceView(save).races.MVP[0]!.playerId;
    save.sqlite.exec('SAVEPOINT short_appearances');
    try {
      save.sqlite.prepare('UPDATE player_game_log SET seconds_played_ds = 6000 WHERE player_id = ? AND seconds_played_ds > 0').run(playerId);
      // AWARD_MODEL_V2: 10-minute appearances leave the qualified pool (24 MPG) and cannot reach 65 counted games.
      expect(awardRaceView(save).races.MVP.find(row => row.playerId === playerId)).toBeUndefined();
      const v = awardRaceView(save);
      const { logs, games } = awardModelRows(save, v.season, v.asOf);
      const scored = scoreAwardModel(logs, games, v.asOf, awardModelContext(save, v.season, new Map())).MVP.find(x => x.playerId === playerId)!;
      expect(scored.played).toBeGreaterThan(0);
      expect(scored.counted).toBe(0);
      expect(scored.qualified).toBe(false);
    } finally { save.sqlite.exec('ROLLBACK TO short_appearances; RELEASE short_appearances'); }
  });
});
