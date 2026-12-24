// tools/league-import/src/ratings/sources/boxscorelab.ts
/**
 * Layer A: BoxScore Lab CSV columns -> named signals (spec §6.1).
 *
 * Assignment rule: a signal is count-backed if and only if the CSV carries every column needed for
 * both its numerator and denominator; otherwise it is rate-only. Where a pre-computed percentage
 * column duplicates a count-derived quantity the counts win and the column stays unused, because
 * consuming both would double-count the same evidence on two different denominators.
 */
import type { Pooled } from '../signals.js';

export type Row = ReadonlyMap<string, string>;

/** Expected header, in order, of the BoxScore Lab season totals export. */
export const BSL_HEADER: readonly string[] = [
  'season', 'player_name', 'team', 'position', 'age', 'games_played', 'minutes', 'points',
  'rebounds', 'assists', 'steals', 'blocks', 'turnovers', 'field_goals_made',
  'field_goal_attempts', 'field_goal_pct', 'three_point_makes', 'three_point_attempts',
  'three_point_pct', 'free_throws_made', 'free_throw_attempts', 'free_throw_pct', 'points_pg',
  'rebounds_pg', 'assists_pg', 'ts_pct', 'effective_fg_pct', 'usage_rate', 'ast_pct', 'reb_pct',
  'tov_pct', 'net_rating',
];

/** Columns present for header validation but deliberately not consumed (spec §6.1). */
export const UNUSED_COLUMNS: readonly string[] = [
  // Redundant with a count-derived signal.
  'ts_pct', 'tov_pct', 'effective_fg_pct', 'field_goal_pct', 'three_point_pct', 'free_throw_pct',
  'points_pg', 'rebounds_pg', 'assists_pg',
  // Unusable: the file carries no team or opponent rebound totals, so rebPct cannot be rebuilt from
  // counts and the reb_pct column is used instead; total rebounds alone add nothing. field_goals_made
  // is needed only for eFG, which §6.1 excludes as redundant with tsPct.
  'rebounds', 'field_goals_made',
  // Excluded on substance: team-context metric, not isolated player impact (spec §6.6).
  'net_rating',
  // Used outside the signal map: identity, match cross-check, bio from the roster source.
  'season', 'player_name', 'team', 'position', 'age',
];

const n = (r: Row, k: string): number => {
  const raw = r.get(k);
  if (raw === undefined || raw === '') return 0;
  const v = Number(raw);
  return Number.isFinite(v) ? v : 0;
};

/** A cell as a number, or undefined when missing, blank or non-numeric. A real 0 stays 0. */
const cell = (r: Row, k: string): number | undefined => {
  const raw = r.get(k)?.trim();
  if (raw === undefined || raw === '') return undefined;
  const v = Number(raw);
  return Number.isFinite(v) ? v : undefined;
};
const hasAll = (r: Row, cols: readonly string[]): boolean => cols.every((c) => cell(r, c) !== undefined);

export type CountSignal =
  | 'tsPct' | 'fg3Pct' | 'ftPct' | 'ftRate' | 'threeShare' | 'astTov' | 'tovPct'
  | 'mpg' | 'gamesShare' | 'stl36' | 'blk36';
export type RateSignal = 'usgPct' | 'astPct' | 'rebPct';

interface CountDef { num: (r: Row) => number; den: (r: Row) => number; cols: readonly string[] }
interface RateDef { rate: (r: Row) => number; cols: readonly string[] }

/** True shooting denominator, shared by tsPct and tovPct. */
const scoringPoss = (r: Row) => n(r, 'field_goal_attempts') + 0.44 * n(r, 'free_throw_attempts');

export const COUNT_BACKED: Record<CountSignal, CountDef> = {
  tsPct: { num: (r) => n(r, 'points'), den: (r) => 2 * scoringPoss(r), cols: ['points', 'field_goal_attempts', 'free_throw_attempts'] },
  fg3Pct: { num: (r) => n(r, 'three_point_makes'), den: (r) => n(r, 'three_point_attempts'), cols: ['three_point_makes', 'three_point_attempts'] },
  ftPct: { num: (r) => n(r, 'free_throws_made'), den: (r) => n(r, 'free_throw_attempts'), cols: ['free_throws_made', 'free_throw_attempts'] },
  ftRate: { num: (r) => n(r, 'free_throw_attempts'), den: (r) => n(r, 'field_goal_attempts'), cols: ['free_throw_attempts', 'field_goal_attempts'] },
  threeShare: { num: (r) => n(r, 'three_point_attempts'), den: (r) => n(r, 'field_goal_attempts'), cols: ['three_point_attempts', 'field_goal_attempts'] },
  astTov: { num: (r) => n(r, 'assists'), den: (r) => n(r, 'assists') + n(r, 'turnovers'), cols: ['assists', 'turnovers'] },
  tovPct: { num: (r) => n(r, 'turnovers'), den: (r) => scoringPoss(r) + n(r, 'turnovers'), cols: ['turnovers', 'field_goal_attempts', 'free_throw_attempts'] },
  mpg: { num: (r) => n(r, 'minutes'), den: (r) => n(r, 'games_played'), cols: ['minutes', 'games_played'] },
  gamesShare: { num: (r) => n(r, 'games_played'), den: () => 82, cols: ['games_played'] },
  stl36: { num: (r) => n(r, 'steals') * 36, den: (r) => n(r, 'minutes'), cols: ['steals', 'minutes'] },
  blk36: { num: (r) => n(r, 'blocks') * 36, den: (r) => n(r, 'minutes'), cols: ['blocks', 'minutes'] },
};

/** Need team or opponent context the file does not carry, so they cannot be rebuilt from counts. */
export const RATE_ONLY: Record<RateSignal, RateDef> = {
  usgPct: { rate: (r) => n(r, 'usage_rate'), cols: ['usage_rate'] },
  astPct: { rate: (r) => n(r, 'ast_pct'), cols: ['ast_pct'] },
  rebPct: { rate: (r) => n(r, 'reb_pct'), cols: ['reb_pct'] },
};

// `Pooled` is owned by signals.ts; re-exported here so callers of this adapter need one import.
// Do NOT redeclare it — two structurally identical interfaces compile today and diverge later.
export type { Pooled } from '../signals.js';

/**
 * One row -> numerator/denominator pairs. Rate-only signals use minutes as their denominator, so the
 * downstream shrink is `(rate*min + k*mu) / (min + k)` without the adapter inventing a count.
 *
 * A signal is emitted only if every column in its `cols` holds a number: a blank or non-numeric cell
 * means "no data" and omits the signal, never a fabricated zero carried at full weight. A literal 0
 * is real data and still emits. Because `cols` are all verified finite, num/den/rate are finite here.
 */
export function rowSignals(r: Row): { pooled: Partial<Record<CountSignal | RateSignal, Pooled>>; minutes: number } {
  const minutes = n(r, 'minutes');
  const pooled: Partial<Record<CountSignal | RateSignal, Pooled>> = {};
  for (const [key, def] of Object.entries(COUNT_BACKED) as [CountSignal, CountDef][]) {
    if (!hasAll(r, def.cols)) continue;
    const den = def.den(r);
    if (den > 0) pooled[key] = { num: def.num(r), den };
  }
  if (minutes > 0) {
    for (const [key, def] of Object.entries(RATE_ONLY) as [RateSignal, RateDef][]) {
      if (!hasAll(r, def.cols)) continue;
      pooled[key] = { num: def.rate(r) * minutes, den: minutes };
    }
  }
  return { pooled, minutes };
}
