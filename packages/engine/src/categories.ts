import type { Attributes } from './archetype.js';

/**
 * Category ratings on a 0–99 scale (2K-style presentation; wording is our own).
 *
 * Each category is a weighted blend of 0–100 attributes, then placed on the league curve by its
 * standard score z (see ratingFromZ): a typical League player sits in the high 60s, one standard
 * deviation above average is 80, 90+ is the top few percent, and the tails compress toward 25 / 99.
 * Norms were measured on the 2026-27 import (525 players) — see CATEGORY_NORMS.
 */
export const CATEGORY_KEYS = [
  'insideScoring',
  'outsideScoring',
  'playmaking',
  'perimeterDefense',
  'interiorDefense',
  'rebounding',
  'athleticism',
  'iq',
] as const;
export type CategoryKey = (typeof CATEGORY_KEYS)[number];

export const CATEGORY_WEIGHTS: Readonly<Record<CategoryKey, Readonly<Partial<Record<keyof Attributes, number>>>>> = {
  insideScoring: { rimFinishing: 0.4, postScoring: 0.2, foulDrawing: 0.2, strength: 0.1, vertical: 0.1 },
  outsideScoring: { catchShoot3: 0.35, pullUp3: 0.25, midRange: 0.25, freeThrow: 0.15 },
  playmaking: { playmaking: 0.4, ballHandling: 0.35, ballSecurity: 0.25 },
  perimeterDefense: { perimeterContest: 0.4, lateralQuickness: 0.3, stealDeflection: 0.2, helpIQ: 0.1 },
  interiorDefense: { rimProtection: 0.4, interiorDefense: 0.4, vertical: 0.1, strength: 0.1 },
  rebounding: { defRebounding: 0.55, offRebounding: 0.45 },
  athleticism: { speed: 0.2, acceleration: 0.2, vertical: 0.2, strength: 0.15, lateralQuickness: 0.1, stamina: 0.15 },
  iq: { basketballIQ: 0.25, shotIQ: 0.2, helpIQ: 0.15, offBallMovement: 0.15, composure: 0.1, clutch: 0.1, consistency: 0.05 },
};

/**
 * League mean and standard deviation of each raw blend (2026-27 import, ratings v2).
 *
 * Re-measured on 2026-11-06 over the 525-player import that derives 11 attributes from a BoxScore Lab
 * season CSV, by `npx tsx scripts/fit-ratings-constants.ts`. Every mean moved by at most 0.6 and every
 * sd by at most 0.7, so nothing here is a re-centring; see `docs/experiments.md`.
 *
 * `insideScoring`, `interiorDefense` and `rebounding` moved by exactly 0.0 relative to the same import
 * built WITHOUT the CSV, which is the check that the CSV touched only what it was supposed to: those
 * three blends are built entirely from attributes the CSV does not derive.
 */
export const CATEGORY_NORMS: Readonly<Record<CategoryKey, { mean: number; sd: number }>> = {
  insideScoring: { mean: 47.1, sd: 8.3 },
  outsideScoring: { mean: 47.7, sd: 9.4 },
  playmaking: { mean: 47.5, sd: 9.8 },
  perimeterDefense: { mean: 47.3, sd: 10.0 },
  interiorDefense: { mean: 47.1, sd: 9.8 },
  rebounding: { mean: 47.5, sd: 9.7 },
  athleticism: { mean: 46.8, sd: 5.4 },
  iq: { mean: 47.5, sd: 7.4 },
};

const CENTER = 68;
const SPREAD = 12;

/** Raw weighted blend (0–100) of the category's attributes. */
export function categoryBlend(attrs: Attributes, key: CategoryKey): number {
  let sum = 0;
  let w = 0;
  for (const [k, weight] of Object.entries(CATEGORY_WEIGHTS[key]) as [keyof Attributes, number][]) {
    sum += attrs[k] * weight;
    w += weight;
  }
  return sum / w;
}

/**
 * Standard score → 0–99. Linear within one SD (56–80); beyond that the tails compress so that 90
 * needs about two SDs (top ~2–3% of the league) and 99 is all but unreachable, like 2K's scale.
 */
export function ratingFromZ(z: number): number {
  let r: number;
  if (z > 1) r = CENTER + SPREAD + 19 * Math.tanh((z - 1) / 2.2);
  else if (z < -1) r = CENTER - SPREAD - 31 * Math.tanh((-1 - z) / 2);
  else r = CENTER + SPREAD * z;
  return Math.max(25, Math.min(99, Math.round(r)));
}

export function categoryRating(attrs: Attributes, key: CategoryKey): number {
  const { mean, sd } = CATEGORY_NORMS[key];
  return ratingFromZ((categoryBlend(attrs, key) - mean) / sd);
}

export function categoryRatings(attrs: Attributes): Record<CategoryKey, number> {
  return Object.fromEntries(CATEGORY_KEYS.map((k) => [k, categoryRating(attrs, k)])) as Record<CategoryKey, number>;
}
