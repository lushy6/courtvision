import { describe, expect, it } from 'vitest';
import type { TeamGameLog } from '../../../packages/engine/src/gameTypes.js';
import { summarizeGames, assessTargets } from './metrics.js';

const log = (teamId: string, over: Partial<TeamGameLog> = {}): TeamGameLog => ({
  teamId, pts: 114, fgm: 42, fga: 90, fg3m: 13, fg3a: 38, ftm: 17, fta: 22,
  orb: 11, drb: 33, ast: 27, stl: 8, blk: 5, tov: 14, pf: 19, possessions: 100,
  teamRebounds: 2, foulLimitExceptions: 0, ...over,
});

describe('calibration metric aggregation', () => {
  it('uses total opportunities for rates and regulation-equivalent time for pace', () => {
    const metrics = summarizeGames([
      { durationDs: 28_800, teamLogs: [log('A'), log('B')] },
      { durationDs: 31_800, teamLogs: [log('A', { possessions: 110 }), log('B', { possessions: 110 })] },
    ]);
    expect(metrics.pace).toBeCloseTo(420 / 2 / (60_600 / 28_800), 10);
    expect(metrics.offensiveRating).toBeCloseTo(456 / 420 * 100, 10);
    expect(metrics.effectiveFgPct).toBeCloseTo((42 + 0.5 * 13) / 90, 10);
    expect(metrics.turnoverPct).toBeCloseTo(14 / (90 + 0.44 * 22 + 14) * 100, 10);
    expect(metrics.offensiveReboundPct).toBeCloseTo(11 / (11 + 33), 10);
    expect(metrics.threePointAttemptRate).toBeCloseTo(38 / 90, 10);
    expect(metrics.pointsPerTeam).toBe(114);
  });

  it('rejects missing or invalid sample games instead of reporting success', () => {
    expect(() => summarizeGames([])).toThrow();
    expect(() => summarizeGames([{ durationDs: 0, teamLogs: [log('A'), log('B')] }])).toThrow();
    expect(() => summarizeGames([{ durationDs: 28_800, teamLogs: [log('A')] }])).toThrow();
  });

  it('keeps all six milestone target tolerances fixed and reports failing metrics', () => {
    const metrics = { pace: 98.8, offensiveRating: 114.5, effectiveFgPct: 0.543, turnoverPct: 12.6, offensiveReboundPct: 0.252, threePointAttemptRate: 0.421, pointsPerTeam: 113.8, freeThrowPct: 0.78, fieldGoalPct: 0.467, threePointPct: 0.36, assistsPerTeam: 26.5, foulsPerTeam: 18.6 };
    expect(assessTargets(metrics).every((t) => t.pass)).toBe(true);
    const checks = assessTargets({ ...metrics, pace: 100, offensiveRating: 118, effectiveFgPct: 0.53 });
    expect(checks.filter((t) => !t.pass).map((t) => t.metric)).toEqual(['pace', 'offensiveRating', 'effectiveFgPct']);
    expect(checks.map((t) => t.tolerance)).toEqual([1, 1, 0.005, 0.4, 0.008, 0.01]);
  });
});
