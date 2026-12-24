import { describe, expect, it } from 'vitest';
import { ridge } from './ridge.js';

describe('ridge', () => {
  it('recovers an exact linear relation with λ = 0', () => {
    const X = [
      [0, 1],
      [1, 0],
      [2, 3],
      [3, 1],
      [4, 4],
    ];
    const y = X.map(([a, b]) => 1 + 2 * a! - 3 * b!);
    const fit = ridge(X, y, [1, 1, 1, 1, 1], 0);
    expect(fit.intercept).toBeCloseTo(1, 9);
    expect(fit.coef[0]).toBeCloseTo(2, 9);
    expect(fit.coef[1]).toBeCloseTo(-3, 9);
    expect(fit.r2).toBeCloseTo(1, 9);
  });

  it('a penalty shrinks coefficients toward zero', () => {
    const X = [[0], [1], [2], [3]];
    const y = [0, 1, 2, 3];
    expect(Math.abs(ridge(X, y, [1, 1, 1, 1], 1).coef[0]!)).toBeLessThan(1);
  });
});
