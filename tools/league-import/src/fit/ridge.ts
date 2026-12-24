/** Weighted ridge regression with an unpenalized intercept (normal equations, Gaussian elimination). */

export interface RidgeFit {
  intercept: number;
  coef: number[];
  /** Weighted residual standard deviation. */
  residualSd: number;
  /** Weighted R². */
  r2: number;
}

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!)) piv = r;
    [M[c], M[piv]] = [M[piv]!, M[c]!];
    const p = M[c]![c]!;
    if (Math.abs(p) < 1e-12) throw new Error('Singular system');
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / p;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

export function ridge(X: readonly number[][], y: readonly number[], w: readonly number[], lambda: number): RidgeFit {
  const n = y.length;
  const p = X[0]?.length ?? 0;
  const W = w.reduce((a, b) => a + b, 0);
  // Weighted centering removes the intercept from the penalized system.
  const xm = Array.from({ length: p }, (_, j) => X.reduce((a, row, i) => a + w[i]! * row[j]!, 0) / W);
  const ym = y.reduce((a, v, i) => a + w[i]! * v, 0) / W;
  const A = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const b = new Array<number>(p).fill(0);
  for (let i = 0; i < n; i++) {
    const xi = X[i]!.map((v, j) => v - xm[j]!);
    const yi = y[i]! - ym;
    for (let j = 0; j < p; j++) {
      b[j]! += w[i]! * xi[j]! * yi;
      for (let k = 0; k < p; k++) A[j]![k]! += w[i]! * xi[j]! * xi[k]!;
    }
  }
  for (let j = 0; j < p; j++) A[j]![j]! += lambda * W;
  const coef = solve(A, b);
  const intercept = ym - coef.reduce((a, c, j) => a + c * xm[j]!, 0);
  let sse = 0;
  let sst = 0;
  for (let i = 0; i < n; i++) {
    const pred = intercept + coef.reduce((a, c, j) => a + c * X[i]![j]!, 0);
    sse += w[i]! * (y[i]! - pred) ** 2;
    sst += w[i]! * (y[i]! - ym) ** 2;
  }
  return { intercept, coef, residualSd: Math.sqrt(sse / W), r2: sst > 0 ? 1 - sse / sst : 0 };
}
