/**
 * Cross-engine deterministic math (docs/research/03 §6.3).
 *
 * `Math.exp`/`Math.log` are not guaranteed bit-identical across JS engines, which
 * would break replays and golden-seed tests. Only +, −, ×, ÷ (IEEE-754 exact
 * rounding) are used here, so results are identical everywhere.
 */

const LN2 = 0.6931471805599453;
const INV_LN2 = 1.4426950408889634;

/** Deterministic e^x: range-reduce to r ∈ [−ln2/2, ln2/2], degree-13 Taylor, scale by 2^k. */
export function detExp(x: number): number {
  if (x === 0) return 1;
  if (x > 709) return Infinity;
  if (x < -745) return 0;
  const k = Math.round(x * INV_LN2);
  const r = x - k * LN2;
  // Horner evaluation of Σ r^n / n!, n = 0..13 (error < 1e-16 on the reduced range)
  let p = 1 / 6227020800; // 1/13!
  p = p * r + 1 / 479001600;
  p = p * r + 1 / 39916800;
  p = p * r + 1 / 3628800;
  p = p * r + 1 / 362880;
  p = p * r + 1 / 40320;
  p = p * r + 1 / 5040;
  p = p * r + 1 / 720;
  p = p * r + 1 / 120;
  p = p * r + 1 / 24;
  p = p * r + 1 / 6;
  p = p * r + 0.5;
  p = p * r + 1;
  p = p * r + 1;
  return p * pow2(k);
}

/** Exact 2^k for integer k by repeated squaring (multiplications by 2 are exact). */
function pow2(k: number): number {
  let result = 1;
  let base = k >= 0 ? 2 : 0.5;
  let n = Math.abs(k);
  while (n > 0) {
    if (n & 1) result *= base;
    base *= base;
    n >>= 1;
  }
  return result;
}

/** Deterministic natural log via Newton iterations on detExp (used off the hot path). */
export function detLog(x: number): number {
  if (!(x > 0)) return x === 0 ? -Infinity : NaN;
  // initial guess from the binary exponent
  let k = 0;
  let m = x;
  while (m >= 2) {
    m /= 2;
    k++;
  }
  while (m < 1) {
    m *= 2;
    k--;
  }
  let y = k * LN2 + (m - 1); // rough
  for (let i = 0; i < 6; i++) {
    const e = detExp(y);
    y -= (e - x) / e;
  }
  return y;
}

/** Logistic function. All binary outcomes in the sim use P = σ(α + Σβz). */
export function sigmoid(x: number): number {
  if (x >= 40) return 1;
  if (x <= -40) return 0;
  if (x >= 0) return 1 / (1 + detExp(-x));
  const e = detExp(x);
  return e / (1 + e);
}

/** Inverse logistic: log-odds of p. */
export function logit(p: number): number {
  return detLog(p / (1 - p));
}

/** Internal 0–100 rating → FM-style 1–20 display (MASTER_SPEC C1). */
export function ratingToDisplay(r: number): number {
  return Math.max(1, Math.min(20, Math.round(r / 5)));
}

/** Internal rating → z-score for logistic models: z = (r − 50) / 15. */
export function ratingToZ(r: number): number {
  return (r - 50) / 15;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}
