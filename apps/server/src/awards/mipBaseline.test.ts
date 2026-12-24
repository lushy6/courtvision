import { describe, expect, it } from 'vitest';
import { saveMeta } from '@nba/schema';
import { capturePublicStats } from '../save/publicStats.js';
import { publicStatsLeague } from '../save/publicStats.test.js';
import { addLogs, awardSave, BASE, full, S, END } from './awardTestFixture.js';
import { priorMipGameScores } from './mipBaseline.js';
import { awardSeasonExtras } from './extraAwards.js';
import { awardRaceView } from './awardRace.js';

function snapshot() {
  const league = publicStatsLeague();
  league.players[0]!.stats[2025]!.totals = { games: 40, pts: 400, fg: 160, fga: 360, ft: 80, fta: 80, orb: 40, drb: 160, stl: 40, ast: 120, blk: 0, pf: 80, tov: 40 };
  return capturePublicStats(league);
}
describe('MIP imported prior-season baseline', () => {
  it('uses the same imported first-season baseline in the race and final MIP award', () => {
    const save = awardSave();
    try {
      save.db.update(saveMeta).set({ settings: { publicStatsSource: snapshot() } }).run();
      addLogs(save, 'b', 'T00', full(82), { ...BASE, pts: 20 });
      addLogs(save, 'no-history', 'T01', full(82), { ...BASE, pts: 40 });
      const race = awardRaceView(save).races.MIP;
      expect(race.map(r => r.playerId)).toEqual(['b']);
      // AWARD_MODEL_V2 z-scores a one-player pool to 0; the breakdown still shows the exact baseline rise.
      expect(race[0]!.components.find(c => c.label === 'Improvement')!.detail).toMatch(/up from 8\.5/);
      expect(awardSeasonExtras(save, S)).toContain('MIP');
      expect(save.sqlite.prepare("SELECT person_id AS id FROM award WHERE type='MIP'").get()).toEqual({ id: 'b' });
      awardSeasonExtras(save, S);
      expect(save.sqlite.prepare("SELECT COUNT(*) AS n FROM award WHERE type='MIP'").get()).toEqual({ n: 1 });
    } finally { save.close(); }
  });
  it('derives exact average Game Score from complete saved season totals, without inventing game logs', () => {
    const save = awardSave();
    try {
      const source = snapshot();
      save.db.update(saveMeta).set({ settings: { publicStatsSource: source } }).run();
      const before = save.sqlite.serialize();
      expect(priorMipGameScores(save, S, END).get('b')).toBeCloseTo(8.5, 10);
      expect(priorMipGameScores(save, S, END).has('rookie')).toBe(false);
      expect(priorMipGameScores(save, S + 1, `${S + 1}-11-01`).has('b')).toBe(false);
      expect(save.sqlite.serialize()).toEqual(before);
    } finally { save.close(); }
  });
  it('refuses tampered or incomplete history and insufficient games rather than assuming zero', () => {
    const save = awardSave();
    try {
      const source = snapshot();
      source.players.b!.totals!.ast = null;
      save.db.update(saveMeta).set({ settings: { publicStatsSource: source } }).run();
      expect(priorMipGameScores(save, S, END).size).toBe(0);
      const league = publicStatsLeague();
      league.players[0]!.stats[2025]!.totals = { ...snapshot().players.b!.totals as Record<string, number>, games: 39 };
      save.db.update(saveMeta).set({ settings: { publicStatsSource: capturePublicStats(league) } }).run();
      expect(priorMipGameScores(save, S, END).has('b')).toBe(false);
    } finally { save.close(); }
  });
  it('prefers simulated previous-season logs; a short simulated season cannot fall back to imported history', () => {
    const save = awardSave();
    try {
      save.db.update(saveMeta).set({ settings: { publicStatsSource: snapshot() } }).run();
      addLogs(save, 'b', 'T00', full(40), BASE);
      save.sqlite.exec(`UPDATE game SET season=${S - 1} WHERE id LIKE 'a%'; UPDATE player_game_log SET season=${S - 1}`);
      expect(priorMipGameScores(save, S, END).get('b')).toBeCloseTo(8.5, 10);
      save.sqlite.exec("DELETE FROM player_game_log WHERE game_id <> 'a1'");
      expect(priorMipGameScores(save, S, END).has('b')).toBe(false);
    } finally { save.close(); }
  });
});
