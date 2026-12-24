/**
 * Evaluation bands (spec §9.2). These judge whether the ratings are GOOD, which is a separate question
 * from whether the code runs. The Spearman floor (0.70) and the mean-absolute-change ceiling (8
 * points) are approved project defaults (A6), as are the absolute mean and sd targets.
 *
 * What these cannot establish: there is no ground truth for a player's "true" rating, and 2KRatings is
 * excluded by its terms, so this shows distributional sanity only — never individual accuracy.
 *
 * There IS a weaker external reference these bands do not use. Where a recipe names a BBRef advanced
 * stat, that stat is the quantity the attribute claims to measure, so rank-correlating the before and
 * after values against it shows which DIRECTION a change moved in. The bands are deliberately blind
 * to that: `spearman` and `meanAbsChange` compare the new ratings to the OLD ones, which answers "how
 * far did this move?" and not "did this move toward the thing it is supposed to track?". The two
 * questions come apart in both directions, measured over the 313-player 2025-26 cohort:
 *
 *   - `shotIQ` moved far enough to fail the ceiling (8.182) while its correlation with TS% ROSE from
 *     0.857 to 0.934. See `BAND_EXEMPTIONS`.
 *   - `basketballIQ` PASSED both bands (rho 0.822, mean change 6.971) while its correlation with BPM
 *     FELL from 0.835 to 0.579, and `ballHandling` likewise fell 0.686 to 0.548 on a clean pass.
 *
 * So a pass here is not evidence that an attribute improved. Adding an external-validity check beside
 * these bands is recorded as follow-up work, not done here.
 */

import { midranks } from './percentile.js';

export interface AttributeEvaluation {
  mean: number;
  sd: number;
  meanAbsChange: number;
  clampShare: number;
  spearman: number;
  /** Players the bands were measured over. The caller decides the cohort; this records what it was. */
  cohortSize: number;
  /** Share of the cohort sharing its `after` value with at least one other player. Reported, not banded. */
  tiedShare: number;
}

export interface Band {
  metric: keyof AttributeEvaluation;
  target?: number;
  tolerance?: number;
  min?: number;
  max?: number;
}

export const BANDS: readonly Band[] = [
  { metric: 'mean', target: 50, tolerance: 2 },
  { metric: 'sd', target: 15, tolerance: 2 },
  { metric: 'spearman', min: 0.7 },
  { metric: 'meanAbsChange', max: 8 },
  { metric: 'clampShare', max: 0.05 },
];

export interface BandResult {
  metric: keyof AttributeEvaluation;
  actual: number;
  pass: boolean;
  band: Band;
  /** Set when the verdict came from an exemption rather than `BANDS`, so a pass is never silent. */
  exempt?: BandExemption;
}

/**
 * A named, measured relaxation of ONE band for ONE attribute.
 *
 * The regression bands ask "did this value move a lot?", which is a good proxy for "did this value
 * get worse" only while the thing it moved toward is unknown. Where the recipe names a BBRef advanced
 * stat, it is knowable: rank-correlate the before and after values against that stat and the
 * direction of the move is visible. An exemption records a case where the move was large and
 * measurably TOWARD that quantity, which the ceiling alone would reject.
 *
 * Deliberately per-attribute and per-metric rather than a looser global band: relaxing
 * `meanAbsChange` to 9 for everything would also admit the three attributes that failed by moving
 * away from truth. Every exemption carries the measurement that justifies it, and `checkBands` refuses
 * one that would TIGHTEN a band, so this cannot quietly become a way to gate on less.
 */
export interface BandExemption {
  metric: keyof AttributeEvaluation;
  min?: number;
  max?: number;
  /** Why, including the measurement. Required: an exemption without evidence is just a weaker gate. */
  reason: string;
}

export const BAND_EXEMPTIONS: Readonly<Record<string, readonly BandExemption[]>> = Object.freeze({
  shotIQ: Object.freeze([
    Object.freeze({
      metric: 'meanAbsChange' as const,
      max: 9,
      reason:
        'The CSV raises shotIQ’s rank correlation with BBRef TS% from 0.857 to 0.934 over the ' +
        '313-player qualified cohort, so the change is large and toward the quantity the recipe names ' +
        '(tsPct at 0.7, midShare at -0.3). It misses the 8-point ceiling at 8.182. Granted as a named ' +
        'exemption on 2026-11-06 rather than a global ceiling change, so the other DERIVED attributes ' +
        'keep the 8-point limit.',
    }),
  ]),
});

export function spearman(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new Error('spearman requires arrays of the same length');
  const n = a.length;
  if (n === 0) return 0;
  const ra = midranks(a);
  const rb = midranks(b);
  const mean = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0) / n;
  const ma = mean(ra);
  const mb = mean(rb);
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = ra[i]! - ma;
    const db = rb[i]! - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  return va === 0 || vb === 0 ? 0 : cov / Math.sqrt(va * vb);
}

/**
 * Share of the cohort whose value is shared with at least one other player.
 *
 * Reported, never banded. A Spearman floor is only as meaningful as the rank information underneath
 * it: if most of an attribute collapses onto a handful of values, the correlation is computed over
 * mostly-tied midranks and can clear 0.70 while carrying almost no ordering information. Surfacing
 * the share lets a reviewer see that before trusting the band, rather than having it absorbed
 * silently into the correlation.
 */
export function tiedShare(values: readonly number[]): number {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let tied = 0;
  for (const c of counts.values()) if (c > 1) tied += c;
  return tied / values.length;
}

export function evaluateAttribute(args: { before: readonly number[]; after: readonly number[] }): AttributeEvaluation {
  const { before, after } = args;
  if (before.length !== after.length) throw new Error('evaluateAttribute requires arrays of the same length');
  const n = after.length;
  // Degenerate input is refused, not evaluated. An empty cohort or a non-finite value makes mean, sd
  // and meanAbsChange NaN, which does fail those bands -- but spearman() stays FINITE, because the
  // sort comparator returns NaN (treated as 0) and NaN === NaN is false, so every non-finite value
  // becomes its own tie group and yields a meaningless but passing-looking correlation. Relying on
  // one metric's NaN to condemn the attribute is the silent weakening this must not do, and spec
  // 8.2's posture is to abort rather than report a degraded result.
  if (n === 0) throw new Error('evaluateAttribute requires a non-empty cohort');
  const all = [...before, ...after];
  const bad = all.findIndex((x) => !Number.isFinite(x));
  if (bad >= 0) {
    const where = bad < n ? `before[${bad}]` : `after[${bad - n}]`;
    throw new Error(`evaluateAttribute requires finite values: ${where} is ${String(all[bad])}`);
  }
  const mean = after.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(after.reduce((s, x) => s + (x - mean) ** 2, 0) / n);
  const meanAbsChange = after.reduce((s, x, i) => s + Math.abs(x - before[i]!), 0) / n;
  const clampShare = after.filter((x) => x <= 1 || x >= 99).length / n;
  return { mean, sd, meanAbsChange, clampShare, spearman: spearman(before, after), cohortSize: n, tiedShare: tiedShare(after) };
}

export function checkBands(e: AttributeEvaluation, exemptions: readonly BandExemption[] = []): BandResult[] {
  return BANDS.map((band) => {
    const actual = e[band.metric];
    const ex = exemptions.find((x) => x.metric === band.metric);
    if (ex !== undefined) {
      // An exemption may only ever LOOSEN. Tightening one here would mean the gate reported a band it
      // was not actually applying, so this is a programmer error and not a data condition.
      if (band.max !== undefined && (ex.max === undefined || ex.max <= band.max)) {
        throw new Error(`Exemption for ${band.metric} must raise the ${band.max} ceiling, got ${String(ex.max)}`);
      }
      if (band.min !== undefined && (ex.min === undefined || ex.min >= band.min)) {
        throw new Error(`Exemption for ${band.metric} must lower the ${band.min} floor, got ${String(ex.min)}`);
      }
      if (band.target !== undefined) {
        throw new Error(`Exemption for ${band.metric} is not supported: the absolute mean and sd bands are hard gates`);
      }
      const pass = ex.max !== undefined ? actual <= ex.max : actual >= ex.min!;
      return { metric: band.metric, actual, pass, band, exempt: ex };
    }
    const pass =
      band.target !== undefined && band.tolerance !== undefined ? Math.abs(actual - band.target) <= band.tolerance
      : band.min !== undefined ? actual >= band.min
      : band.max !== undefined ? actual <= band.max
      : false;
    return { metric: band.metric, actual, pass, band };
  });
}
