import SECONDARY_2026_ROWS from './rookieScale2026.secondary.json';
import { maxSalaryFor } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import { minSalary } from './minimums.js';
import { validSecondaryRookieScaleRows } from './rookieScale.js';

/**
 * GAME / user-approved qualifying-offer amount rules (user ruling 2026-11-07).
 *
 * The user cited these as CBA Art. XI §4. That citation was NOT independently verified, so every
 * amount computed here carries `QO_SECONDARY_USER_APPROVED_LABEL` and its rule id. They are game
 * rules, not primary-sourced CBA figures. Where the primary-sourced Article XI 1(e)(iv) STANDARD
 * path (`qualifyingOfferAmount`) yields an exact amount, the caller uses that path instead.
 */
export const QO_SECONDARY_USER_APPROVED_LABEL = 'secondary-sourced, user-approved, Art. XI §4 as given' as const;
export const QO_SECONDARY_RULING = 'User ruling 2026-11-07; citation CBA Art. XI §4 as given by the user, not independently verified' as const;

export const QO_RULE_ROOKIE_SCALE_Y4 = 'QO_ROOKIE_SCALE_Y4_V1' as const;
export const QO_RULE_NON_ROOKIE_RFA = 'QO_NON_ROOKIE_125_OR_MIN_PLUS_200K_V1' as const;
export const QO_RULE_TWO_WAY = 'QO_TWO_WAY_STANDARD_MINIMUM_V1' as const;
export type QoSecondaryRuleId = typeof QO_RULE_ROOKIE_SCALE_Y4 | typeof QO_RULE_NON_ROOKIE_RFA | typeof QO_RULE_TWO_WAY;

/** Whole dollars, half-up (all inputs are non-negative). */
export const QO_SECONDARY_ROUNDING = 'Whole dollars, rounded half-up (Math.round on a non-negative amount).' as const;

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/**
 * The QO increase stored in the secondary-sourced, user-approved 2026-27 rookie-scale table for `pick`
 * (column 5, a fraction such as 0.4 for 40%). Null if the pick or the validated table is unavailable.
 */
export function secondaryRookieQoIncreasePct(pick: number, rows: unknown = SECONDARY_2026_ROWS): number | null {
  if (!Number.isInteger(pick) || pick < 1 || pick > 30 || !validSecondaryRookieScaleRows(rows)) return null;
  const pct = rows[pick - 1]![5];
  return typeof pct === 'number' && Number.isFinite(pct) && pct > 0 ? pct : null;
}

/**
 * Rule 1, first-round rookie scale finishing year 4: Year-4 salary × (1 + qoIncreasePct for the pick).
 * Computed in integer tenths of a percent (the table's percentages are whole tenths), then half-up to whole dollars.
 */
export function rookieScaleYear4QualifyingOffer(input: { pick: number; year4Salary: number }, rows: unknown = SECONDARY_2026_ROWS):
  { amount: number; qoIncreasePct: number } | null {
  if (!whole(input.year4Salary)) return null;
  const qoIncreasePct = secondaryRookieQoIncreasePct(input.pick, rows);
  if (qoIncreasePct === null) return null;
  const tenths = Math.round(qoIncreasePct * 1000);
  if (Math.abs(tenths / 1000 - qoIncreasePct) > 1e-12) return null;
  const amount = Math.round(input.year4Salary * (1000 + tenths) / 1000);
  return whole(amount) ? { amount, qoIncreasePct } : null;
}

export type NonRookieQoBinding = 'PRIOR_SALARY_125' | 'MINIMUM_PLUS_200K' | 'MAXIMUM';

/**
 * Rule 2, non-rookie-scale RFAs (second-round, undrafted, or veterans with 3 or fewer YOS; STANDARD,
 * MINIMUM and REST_OF_SEASON): max(round(prior × 1.25), next-season YOS minimum + $200,000), capped at
 * the player's applicable maximum salary (`maxSalaryFor(yos)`, the 25%-of-cap tier at these YOS).
 * `yos` is the player's next-season years of service; `lf` the next season's financials.
 */
export function nonRookieRfaQualifyingOffer(input: { priorSalary: number; yos: number }, lf: LeagueFinancials):
  { amount: number; priorSalary125: number; minimum: number; minimumPlus200k: number; maximum: number; binding: NonRookieQoBinding } | null {
  if (typeof input.priorSalary !== 'number' || !Number.isSafeInteger(input.priorSalary) || input.priorSalary < 0) return null;
  if (!Number.isInteger(input.yos) || input.yos < 0 || input.yos > 3) return null;
  const minimum = minSalary(input.yos, lf), maximum = maxSalaryFor(input.yos, lf);
  if (!whole(minimum) || !whole(maximum)) return null;
  // Integer × 5 / 4 is exact in doubles at salary scale, so Math.round sees the true half.
  const priorSalary125 = Math.round(input.priorSalary * 5 / 4);
  const minimumPlus200k = minimum + 200_000;
  const floor = Math.max(priorSalary125, minimumPlus200k);
  const amount = Math.min(floor, maximum);
  const binding: NonRookieQoBinding = floor > maximum ? 'MAXIMUM' : priorSalary125 >= minimumPlus200k ? 'PRIOR_SALARY_125' : 'MINIMUM_PLUS_200K';
  return whole(amount) ? { amount, priorSalary125, minimum, minimumPlus200k, maximum, binding } : null;
}

/** Rule 3, Two-Way RFAs: the one-year standard minimum salary for the player's next-season YOS. */
export function twoWayRfaQualifyingOffer(input: { yos: number }, lf: LeagueFinancials): { amount: number; minimum: number } | null {
  if (!Number.isInteger(input.yos) || input.yos < 0) return null;
  const minimum = minSalary(input.yos, lf);
  return whole(minimum) ? { amount: minimum, minimum } : null;
}
