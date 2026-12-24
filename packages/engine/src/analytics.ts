import type { BoxStats, PlayerGameLog, TeamGameLog } from './gameTypes.js';

export interface PlayerShooting {
  effectiveFgPct: number | null;
  trueShootingPct: number | null;
  fieldGoalPct: number | null;
  threePointPct: number | null;
  freeThrowPct: number | null;
}

export interface TeamAdvanced {
  offensiveRating: number | null;
  defensiveRating: number | null;
  netRating: number | null;
  pace: number;
  effectiveFgPct: number | null;
  trueShootingPct: number | null;
  turnoverPct: number | null;
  offensiveReboundPct: number | null;
  defensiveReboundPct: number | null;
  assistRate: number | null;
  threePointAttemptRate: number | null;
  freeThrowRate: number | null;
}

const BOX_FIELDS = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'stl', 'blk', 'tov', 'pf'] as const satisfies readonly (keyof BoxStats)[];

function validateCount(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${field} must be finite and nonnegative`);
}

function validateBox(box: BoxStats): void {
  for (const field of BOX_FIELDS) validateCount(box[field], field);
}

function validateTeam(team: TeamGameLog): void {
  if (typeof team.teamId !== 'string' || !team.teamId.trim()) throw new RangeError('teamId must be nonempty');
  validateBox(team);
  for (const field of ['possessions', 'teamRebounds', 'foulLimitExceptions'] as const) validateCount(team[field], field);
}

/** Reject numeric overflow rather than exposing NaN/Infinity as a meaningful statistic. */
function finiteResult(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError('Analytics arithmetic exceeds finite numeric range');
  return value;
}

function ratio(numerator: number, denominator: number): number | null {
  finiteResult(numerator);
  finiteResult(denominator);
  return denominator === 0 ? null : finiteResult(numerator / denominator);
}

const effectiveFg = (box: BoxStats): number | null => ratio(box.fgm + 0.5 * box.fg3m, box.fga);
const trueShooting = (box: BoxStats): number | null => ratio(box.pts, 2 * (box.fga + 0.44 * box.fta));

/**
 * Pure single-game team metrics; inputs must describe the two opponents in the same game.
 * Ratings are points per 100 exact possessions. Pace is mean possessions per 48 minutes,
 * using actual elapsed deciseconds so overtime does not inflate regulation pace.
 * Percentages/rates use fraction scale (0.5 = 50%), except turnoverPct uses 0–100 scale
 * and the calibration denominator FGA + .44*FTA + TOV. Assist rate is AST/FGM;
 * free-throw rate is FTA/FGA. Rebound denominators pair own rebounds with opponent rebounds.
 * Efficiency fractions and FTA/FGA can exceed 1; values are never clamped.
 * Zero opportunities return null. TS uses the .44 free-throw opportunity estimate.
 */
export function deriveTeamAdvanced(team: TeamGameLog, opponent: TeamGameLog, durationDs: number): TeamAdvanced {
  if (!Number.isInteger(durationDs) || durationDs <= 0) throw new RangeError('durationDs must be a positive integer');
  validateTeam(team);
  validateTeam(opponent);
  if (team.teamId.trim() === opponent.teamId.trim()) throw new RangeError('Opposing team IDs must be distinct');
  const offense = ratio(team.pts, team.possessions);
  const defense = ratio(opponent.pts, opponent.possessions);
  const offensiveRating = offense === null ? null : finiteResult(100 * offense);
  const defensiveRating = defense === null ? null : finiteResult(100 * defense);
  const turnoverRate = ratio(team.tov, team.fga + 0.44 * team.fta + team.tov);
  return {
    offensiveRating,
    defensiveRating,
    netRating: offensiveRating === null || defensiveRating === null ? null : finiteResult(offensiveRating - defensiveRating),
    pace: finiteResult((team.possessions / 2 + opponent.possessions / 2) * (28_800 / durationDs)),
    effectiveFgPct: effectiveFg(team),
    trueShootingPct: trueShooting(team),
    turnoverPct: turnoverRate === null ? null : finiteResult(100 * turnoverRate),
    offensiveReboundPct: ratio(team.orb, team.orb + opponent.drb),
    defensiveReboundPct: ratio(team.drb, team.drb + opponent.orb),
    assistRate: ratio(team.ast, team.fgm),
    threePointAttemptRate: ratio(team.fg3a, team.fga),
    freeThrowRate: ratio(team.fta, team.fga),
  };
}

/** Shooting fractions (0.5 = 50%); eFG/TS may exceed 1. Zero opportunities return null. */
export function derivePlayerShooting(log: PlayerGameLog): PlayerShooting {
  validateBox(log);
  return {
    effectiveFgPct: effectiveFg(log),
    trueShootingPct: trueShooting(log),
    fieldGoalPct: ratio(log.fgm, log.fga),
    threePointPct: ratio(log.fg3m, log.fg3a),
    freeThrowPct: ratio(log.ftm, log.fta),
  };
}
