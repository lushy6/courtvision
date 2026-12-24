// tools/league-import/src/ratings/percentile.ts
/**
 * Position-bucket percentiles and their probit transform (spec §6.3).
 *
 * The engine's scale is z-based end to end (`toRating` is 50 + 15z, `ratingFromZ` compresses tails by
 * z, `categoryRating` divides by a measured sd). Percentiles must therefore come back through the
 * inverse normal CDF; feeding raw percentiles into a z formula would flatten the distribution.
 */

/**
 * Shared rank primitive: 1-based ranks with ties averaged ("midranks"), aligned to input order.
 * Used by `percentileRanks` here and by rank correlation in `evaluate.ts`.
 */
export function midranks(values: readonly number[]): number[] {
  const n = values.length;
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const out = new Array<number>(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && order[j + 1]!.v === order[i]!.v) j++;
    // Average the 1-based ranks spanned by this tie group.
    const meanRank = (i + 1 + (j + 1)) / 2;
    for (let k = i; k <= j; k++) out[order[k]!.i] = meanRank;
    i = j + 1;
  }
  return out;
}

/**
 * Midrank percentiles: `(rank - 0.5) / n`, ties averaged. The half-rank offset keeps every result
 * strictly inside (0, 1), so no player probits to +/-Infinity and clamps together with the rest of
 * the tail.
 */
export function percentileRanks(values: readonly number[]): number[] {
  const n = values.length;
  if (n === 0) return [];
  return midranks(values).map((r) => (r - 0.5) / n);
}

// Acklam's rational approximation to the inverse standard-normal CDF (|error| < 1.15e-9).
const A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239] as const;
const B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1] as const;
const C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783] as const;
const D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416] as const;
const P_LOW = 0.02425;

export function probit(p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) throw new Error(`probit requires a percentile in the open interval (0, 1); received ${p}`);
  if (p < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  }
  if (p > 1 - P_LOW) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q) / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1);
}
