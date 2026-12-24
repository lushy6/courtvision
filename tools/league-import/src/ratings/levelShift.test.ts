// tools/league-import/src/ratings/levelShift.test.ts
import { describe, expect, it } from 'vitest';
import { levelShift } from './levelShift.js';

describe('levelShift', () => {
  it('moves the pair mean to the derived value', () => {
    const { a, b } = levelShift({ priorA: 60, priorB: 50, derivedMean: 70 });
    expect((a + b) / 2).toBeCloseTo(70, 9);
  });

  it('preserves the pair difference exactly', () => {
    const { a, b } = levelShift({ priorA: 60, priorB: 50, derivedMean: 70 });
    expect(a - b).toBeCloseTo(10, 9);
    expect(a).toBeCloseTo(75, 9);
    expect(b).toBeCloseTo(65, 9);
  });

  it('is a no-op when the derived mean already equals the prior mean', () => {
    const { a, b } = levelShift({ priorA: 62, priorB: 48, derivedMean: 55 });
    expect(a).toBeCloseTo(62, 9);
    expect(b).toBeCloseTo(48, 9);
  });

  it('keeps identical priors identical', () => {
    const { a, b } = levelShift({ priorA: 50, priorB: 50, derivedMean: 80 });
    expect(a).toBeCloseTo(80, 9);
    expect(b).toBeCloseTo(80, 9);
  });

  it('shifts downward as well as upward', () => {
    const { a, b } = levelShift({ priorA: 70, priorB: 60, derivedMean: 40 });
    expect(a).toBeCloseTo(45, 9);
    expect(b).toBeCloseTo(35, 9);
    expect(a - b).toBeCloseTo(10, 9);
  });

  it('does not depend on which member is larger', () => {
    const { a, b } = levelShift({ priorA: 40, priorB: 60, derivedMean: 70 });
    expect(a).toBeCloseTo(60, 9);
    expect(b).toBeCloseTo(80, 9);
    expect(a - b).toBeCloseTo(-20, 9);
  });

  it('works in z-space, where values are negative and fractional', () => {
    const { a, b } = levelShift({ priorA: -0.5, priorB: 0.5, derivedMean: 1 });
    expect(a).toBeCloseTo(0.5, 9);
    expect(b).toBeCloseTo(1.5, 9);
    expect((a + b) / 2).toBeCloseTo(1, 9);
  });
});
