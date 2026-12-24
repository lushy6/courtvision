import type { GameResult, TeamGameLog } from '../../../packages/engine/src/gameTypes.js';

export interface CalibrationMetrics {
  pace: number;
  offensiveRating: number;
  effectiveFgPct: number;
  turnoverPct: number;
  offensiveReboundPct: number;
  threePointAttemptRate: number;
  pointsPerTeam: number;
  freeThrowPct: number;
  fieldGoalPct: number;
  threePointPct: number;
  assistsPerTeam: number;
  foulsPerTeam: number;
}

type CalibrationGame = Pick<GameResult, 'durationDs' | 'teamLogs'>;
const keys = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'tov', 'pf', 'possessions'] as const;
const ratio = (numerator: number, denominator: number) => denominator > 0 ? numerator / denominator : 0;

/** Streams results: a 20k-game run does not retain every shot and stint in memory. */
export function summarizeGames(games: Iterable<CalibrationGame>): CalibrationMetrics {
  const totals = Object.fromEntries(keys.map((k) => [k, 0])) as Record<(typeof keys)[number], number>;
  let count = 0;
  let durationDs = 0;
  for (const game of games) {
    if (!Number.isInteger(game.durationDs) || game.durationDs <= 0 || game.teamLogs.length !== 2) throw new Error('Invalid calibration game');
    if (game.teamLogs[0]?.teamId === game.teamLogs[1]?.teamId) throw new Error('Calibration game needs two distinct teams');
    count++;
    durationDs += game.durationDs;
    for (const team of game.teamLogs) {
      for (const key of keys) {
        const value: TeamGameLog[typeof key] = team[key];
        if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${key} in calibration game`);
        totals[key] += value;
      }
    }
  }
  if (count === 0) throw new Error('Calibration requires at least one game');
  return {
    pace: totals.possessions / 2 / (durationDs / 28_800),
    offensiveRating: 100 * ratio(totals.pts, totals.possessions),
    effectiveFgPct: ratio(totals.fgm + 0.5 * totals.fg3m, totals.fga),
    turnoverPct: 100 * ratio(totals.tov, totals.fga + 0.44 * totals.fta + totals.tov),
    offensiveReboundPct: ratio(totals.orb, totals.orb + totals.drb),
    threePointAttemptRate: ratio(totals.fg3a, totals.fga),
    pointsPerTeam: totals.pts / (count * 2),
    freeThrowPct: ratio(totals.ftm, totals.fta),
    fieldGoalPct: ratio(totals.fgm, totals.fga),
    threePointPct: ratio(totals.fg3m, totals.fg3a),
    assistsPerTeam: totals.ast / (count * 2),
    foulsPerTeam: totals.pf / (count * 2),
  };
}

const targets = [
  ['pace', 98.8, 1], ['offensiveRating', 114.5, 1], ['effectiveFgPct', 0.543, 0.005],
  ['turnoverPct', 12.6, 0.4], ['offensiveReboundPct', 0.252, 0.008], ['threePointAttemptRate', 0.421, 0.01],
] as const;

/** Fixed M2 targets from the research specification; this does not tune the engine. */
export function assessTargets(metrics: CalibrationMetrics) {
  return targets.map(([metric, target, tolerance]) => ({ metric, target, tolerance, actual: metrics[metric], pass: Math.abs(metrics[metric] - target) <= tolerance }));
}
