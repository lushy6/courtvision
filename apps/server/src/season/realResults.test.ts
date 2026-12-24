import { describe, expect, it } from 'vitest';
import { game, openSaveDb, saveMeta, season, team } from '@nba/schema';
import { applyRealResults } from './realResults.js';
import { gameBox } from './views.js';

describe('new-franchise real results', () => {
  it('persists real finals without fabricated box stats, atomically rejects missing matchups, and is idempotent', () => {
    const save = openSaveDb(':memory:');
    try {
      for (const id of ['BOS', 'NYK']) save.db.insert(team).values({ id, abbrev: id, city: id, name: id, conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
      save.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
      save.db.insert(saveMeta).values({ id: 'save', name: 'test', saveSeed: 41, engineVersion: 'test', schemaVersion: 1, currentDate: '2026-11-15', dayIndex: 0, createdAt: '2026-11-15', settings: {} }).run();
      save.db.insert(game).values({ id: 'g', season: 2026, seasonType: 'REGULAR_SEASON', date: '2026-11-14', homeTeamId: 'BOS', awayTeamId: 'NYK', status: 'SCHEDULED', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
      const r = { date: '2026-11-14', homeTeamId: 'BOS', awayTeamId: 'NYK', homeScore: 110, awayScore: 100, periods: 4, boxScoreUrl: 'https://www.basketball-reference.com/boxscores/202611140BOS.html' };
      const file = { version: 1 as const, season: 2026, through: '2026-11-15', games: [r], source: { provider: 'basketball-reference' as const, urls: [], retrievedAt: '2026-11-15T22:00:00Z' }, gamesSha256: 'test' };
      const before = save.sqlite.serialize();
      expect(() => applyRealResults(save, { ...file, games: [r, { ...r, date: '2026-11-13' }] })).toThrow(/match/);
      expect(save.sqlite.serialize()).toEqual(before);
      expect(applyRealResults(save, file)).toBe(1);
      expect(save.db.select().from(game).get()).toMatchObject({ status: 'FINAL', homeScore: 110, awayScore: 100, engineVersion: 'REAL_RESULTS_V1', lineScore: null });
      expect(save.sqlite.prepare('SELECT count(*) AS n FROM player_game_log').get()).toEqual({ n: 0 });
      expect(applyRealResults(save, file)).toBe(0);
      expect(() => applyRealResults(save, { ...file, games: [{ ...r, homeScore: 111 }] })).toThrow(/existing/);
      save.sqlite.exec("UPDATE game SET status = 'SCHEDULED'");
      const home = { playerId: 'nba:1', name: 'Home League Player', minutes: 48, started: true, dnp: null, pts: 110,
        fgm: 30, fga: 40, fg3m: 20, fg3a: 20, ftm: 30, fta: 30, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plusMinus: 10 };
      const away = { ...home, playerId: 'nba:2', name: 'Away League Player', pts: 100, ftm: 20, plusMinus: -10 };
      const official = { ...r, boxScoreUrl: 'https://www.nba.com/game/0022600001/box-score', lineScore: { home: [20, 30, 40, 20], away: [20, 30, 30, 20] }, boxScore: { home: [home], away: [away] } };
      expect(applyRealResults(save, { ...file, source: { ...file.source, provider: 'nba.com' }, games: [official] })).toBe(1);
      expect(gameBox(save, 'g')).toMatchObject({ sourceUrl: official.boxScoreUrl, home: { lineScore: official.lineScore.home,
        players: [{ name: 'Home League Player', profileAvailable: false }] } });
      expect(save.sqlite.prepare('SELECT count(*) AS n FROM player_game_log').get()).toEqual({ n: 0 });
    } finally { save.close(); }
  });
});
