import type { Archetype, AttributeKey, PlayingTimeRole } from '@nba/schema/enums';
import type { Attributes } from './archetype.js';
import { IMPACT_COEFFICIENTS, type ImpactModel } from './impactCoefficients.js';

/**
 * Ratings → impact (MASTER_SPEC §4.3, C16). M1 stub: a linear model in z-space
 * (z = (rating − 50)/15) whose coefficients were fitted to real 2024-26 BPM of imported players
 * (tools/league-import `npm run fit-impact`). M2 replaces them with a fit on sim output
 * (`calibration_profile`). The AI must call this on SCOUTED attributes, never true values.
 */

export interface ImpactContext {
  /** Reserved for M2 archetype-specific models; the M1 stub is global. */
  archetype?: Archetype;
  role?: PlayingTimeRole;
  age?: number;
}

export interface ImpactEstimate {
  obpm: number;
  dbpm: number;
  bpm: number;
  /** Residual standard deviation of the fit (uncertainty of `bpm`). */
  sd: number;
}

function linear(attrs: Attributes, side: ImpactModel['offense']): number {
  let y = side.intercept;
  for (const [k, b] of Object.entries(side.coef) as [AttributeKey, number][]) y += b * ((attrs[k] - 50) / 15);
  return y;
}

/**
 * De-attenuation factors, one per side. Divide the fitted deviation by these to undo the shrinkage.
 *
 * A ridge fit (λ = 0.05) deliberately shrinks its coefficients, and the attributes it reads are
 * themselves noisy estimates, so the prediction's spread comes out narrower than the target's. The
 * cost is NOT spread over the population evenly: it is proportional to how far a player sits from
 * average, which makes it worst exactly for the best and worst players. Regressing the estimate on
 * the real 2025-26 value over the 314-player qualified cohort measures the slope directly:
 *
 *   OBPM 0.8826 · DBPM 0.7196 · combined BPM 0.8404
 *
 * Uncorrected, the model's BPM topped out at 11.43 against a real 14.20, and nine of the ten players
 * with the best real BPM were under-rated — Dax Ashvale by 6 points of OVR, Hollis Belcroft
 * and Ivo Belcroft by 5, Bram Belcroft by 4. Since `overallRating` is a monotone map of this number,
 * every one of those errors lands in the user-visible rating.
 *
 * Each side pivots around its OWN intercept, which is the model's prediction for a league-average
 * (z = 0) player, so the correction stretches the distribution without moving its centre, and the two
 * sides are corrected separately because defence is far more compressed than offence.
 *
 * Re-measure with `npx tsx scripts/fit-ratings-constants.ts` and re-pin these whenever
 * `IMPACT_COEFFICIENTS` is regenerated: they are properties of that fit, not of the game.
 *
 * This does NOT address a second, independent bias. Of the ten players the model most over-estimates,
 * eight are centres, and they are pushed AWAY from the mean rather than toward it, so de-attenuation
 * cannot be what fixes them — Nico Ashvale reads 4.98 against a real 2.60. A single global linear
 * model cannot price a centre's rebounding and a guard's creation on one coefficient; that is what the
 * archetype-specific M2 models (`ImpactContext.archetype`) are for, and it is still open.
 */
export const ATTENUATION = Object.freeze({ obpm: 0.8826, dbpm: 0.7196 });

export function estimateImpact(
  attrs: Attributes,
  _ctx: ImpactContext = {},
  model: ImpactModel = IMPACT_COEFFICIENTS,
  attenuation: { obpm: number; dbpm: number } = ATTENUATION,
): ImpactEstimate {
  const deattenuate = (raw: number, intercept: number, slope: number): number => {
    // A slope of 0 would divide by zero, and a negative one would inverse the ranking rather than
    // rescale it; both mean the fit is unusable, so refuse instead of returning a plausible number.
    if (!(slope > 0)) throw new Error(`Attenuation slope must be positive, got ${String(slope)}`);
    return intercept + (raw - intercept) / slope;
  };
  const obpm = deattenuate(linear(attrs, model.offense), model.offense.intercept, attenuation.obpm);
  const dbpm = deattenuate(linear(attrs, model.defense), model.defense.intercept, attenuation.dbpm);
  // Residual sd is widened by the same factor it was narrowed by, taking the sides as independent.
  const sd = model.residualSd * Math.hypot(1 / attenuation.obpm, 1 / attenuation.dbpm) / Math.SQRT2;
  return { obpm, dbpm, bpm: obpm + dbpm, sd };
}

/** R4 §1.5: VORP = (BPM + 2.0) × minutesShare × teamGames / 82; WAR = VORP × 2.70. */
export function winsAboveReplacement(bpm: number, minutesShare: number, teamGames = 82): number {
  return (bpm + 2.0) * minutesShare * (teamGames / 82) * 2.7;
}
