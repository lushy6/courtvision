import { describe, expect, it } from 'vitest';
import { derivePlayerShooting, deriveTeamAdvanced } from './analytics.js';
import type { BoxStats, PlayerGameLog, TeamGameLog } from './gameTypes.js';

const zero: BoxStats = { pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0 };
const team = (teamId: string, box: Partial<TeamGameLog> = {}): TeamGameLog => ({ ...zero, teamId, possessions: 0, teamRebounds: 0, foulLimitExceptions: 0, ...box });
const player = (box: Partial<PlayerGameLog> = {}): PlayerGameLog => ({ ...zero, playerId: 'p1', teamId: 'BOS', name: 'Player', started: false, courtTimeDs: 0, plusMinus: 0, fouledOut: false, ...box });
const home = team('BOS', { pts: 110, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 20, fta: 25, orb: 10, drb: 30, ast: 24, tov: 12, possessions: 100 });
const away = team('LAL', { pts: 98, fgm: 35, fga: 90, fg3m: 8, fg3a: 25, ftm: 20, fta: 30, orb: 15, drb: 40, ast: 18, tov: 10, possessions: 98 });

describe('deriveTeamAdvanced', () => {
  it('uses hand-calculated team opportunities and exact possessions without mutating inputs', () => {
    const before = structuredClone([home, away]);
    const result = deriveTeamAdvanced(home, away, 28_800);
    expect(result.offensiveRating).toBeCloseTo(110);
    expect(result.defensiveRating).toBeCloseTo(100);
    expect(result.netRating).toBeCloseTo(10);
    expect(result.pace).toBe(99);
    expect(result.effectiveFgPct).toBe(0.5625); // (40 + 0.5 * 10) / 80
    expect(result.trueShootingPct).toBeCloseTo(110 / 182); // 2 * (80 + .44 * 25)
    expect(result.turnoverPct).toBeCloseTo(1200 / 103); // FGA + .44*FTA + TOV
    expect(result.offensiveReboundPct).toBe(0.2); // own OREB / (own OREB + opponent DREB)
    expect(result.defensiveReboundPct).toBeCloseTo(2 / 3);
    expect(result.assistRate).toBe(0.6); // assisted share of own made field goals
    expect(result.threePointAttemptRate).toBe(0.375);
    expect(result.freeThrowRate).toBe(0.3125); // attempts / field-goal attempts
    expect([home, away]).toEqual(before);
  });

  it('normalizes overtime pace to 48 minutes using both possession counts', () => {
    expect(deriveTeamAdvanced(team('BOS', { possessions: 112 }), team('LAL', { possessions: 110 }), 31_800).pace).toBeCloseTo(111 * 48 / 53);
  });

  it('uses the opponent opportunities when reversing the matchup', () => {
    const result = deriveTeamAdvanced(away, home, 28_800);
    expect(result.offensiveRating).toBeCloseTo(100);
    expect(result.defensiveRating).toBeCloseTo(110);
    expect(result.netRating).toBeCloseTo(-10);
    expect(result.offensiveReboundPct).toBeCloseTo(1 / 3);
    expect(result.defensiveReboundPct).toBe(0.8);
  });

  it('returns null only for unavailable opportunities and zero pace for empty boxes', () => {
    const result = deriveTeamAdvanced(team('BOS'), team('LAL'), 28_800);
    expect(result).toEqual({ offensiveRating: null, defensiveRating: null, netRating: null, pace: 0, effectiveFgPct: null, trueShootingPct: null, turnoverPct: null, offensiveReboundPct: null, defensiveReboundPct: null, assistRate: null, threePointAttemptRate: null, freeThrowRate: null });
    expect(deriveTeamAdvanced(team('BOS', { possessions: 1 }), team('LAL'), 28_800)).toMatchObject({ offensiveRating: 0, defensiveRating: null, netRating: null });
  });

  it.each([0, -1, 1.5, NaN, Infinity])('rejects invalid decisecond duration %s', (duration) => {
    expect(() => deriveTeamAdvanced(home, away, duration)).toThrow(/duration/i);
  });

  it.each(['', ' ', 'BOS'])('rejects missing or identical opponent IDs %s', (teamId) => {
    expect(() => deriveTeamAdvanced(home, { ...away, teamId }, 28_800)).toThrow(/team/i);
  });

  it.each(Object.keys(zero) as (keyof BoxStats)[])('rejects invalid %s in either team', (key) => {
    for (const invalid of [-1, NaN, Infinity]) {
      expect(() => deriveTeamAdvanced({ ...home, [key]: invalid }, away, 28_800)).toThrow(key);
      expect(() => deriveTeamAdvanced(home, { ...away, [key]: invalid }, 28_800)).toThrow(key);
    }
  });

  it.each(['possessions', 'teamRebounds', 'foulLimitExceptions'] as const)('validates team-only field %s', (key) => {
    expect(() => deriveTeamAdvanced({ ...home, [key]: -1 }, away, 28_800)).toThrow(key);
  });

  it('rejects numeric overflow rather than returning an infinite rate or pace', () => {
    expect(() => deriveTeamAdvanced({ ...home, pts: Number.MAX_VALUE, possessions: 1 }, away, 28_800)).toThrow(/numeric range/);
    expect(() => deriveTeamAdvanced({ ...home, possessions: Number.MAX_VALUE }, away, 1)).toThrow(/numeric range/);
  });
});

describe('derivePlayerShooting', () => {
  it('derives shooting efficiency from an independently calculated player line', () => {
    const log = player({ pts: 27, fgm: 9, fga: 20, fg3m: 3, fg3a: 8, ftm: 6, fta: 8, plusMinus: -7 });
    expect(derivePlayerShooting(log)).toEqual({ effectiveFgPct: 0.525, trueShootingPct: 27 / 47.04, fieldGoalPct: 0.45, threePointPct: 0.375, freeThrowPct: 0.75 });
  });

  it('returns null for all shooting percentages on an all-zero DNP', () => {
    expect(derivePlayerShooting(player())).toEqual({ effectiveFgPct: null, trueShootingPct: null, fieldGoalPct: null, threePointPct: null, freeThrowPct: null });
  });

  it('keeps shooting fractions unclamped when a perfect three-point game exceeds one eFG', () => {
    expect(derivePlayerShooting(player({ pts: 3, fgm: 1, fga: 1, fg3m: 1, fg3a: 1 }))).toMatchObject({ effectiveFgPct: 1.5, trueShootingPct: 1.5, freeThrowPct: null });
  });

  it('separates free-throw opportunities from absent field-goal and three-point attempts', () => {
    const log = player({ pts: 2, ftm: 2, fta: 2 });
    expect(derivePlayerShooting(log)).toEqual({ effectiveFgPct: null, trueShootingPct: 2 / 1.76, fieldGoalPct: null, threePointPct: null, freeThrowPct: 1 });
    expect(derivePlayerShooting(log)).toEqual(derivePlayerShooting(log));
  });

  it.each(Object.keys(zero) as (keyof BoxStats)[])('rejects nonfinite or negative player field %s', (key) => {
    for (const invalid of [-1, NaN, Infinity]) expect(() => derivePlayerShooting(player({ [key]: invalid }))).toThrow(key);
  });
});
