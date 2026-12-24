import { describe, expect, it } from 'vitest';
import { detExp, logit, sigmoid, ratingToDisplay, ratingToZ } from './math.js';

describe('detExp (deterministic exp, no Math.exp)', () => {
  it('matches Math.exp to ~1e-12 relative error across the sim range', () => {
    for (let x = -20; x <= 20; x += 0.137) {
      const rel = Math.abs(detExp(x) - Math.exp(x)) / Math.exp(x);
      expect(rel).toBeLessThan(1e-12);
    }
  });

  it('handles exact points', () => {
    expect(detExp(0)).toBe(1);
  });
});

describe('sigmoid', () => {
  it('is 0.5 at 0 and symmetric', () => {
    expect(sigmoid(0)).toBe(0.5);
    for (const x of [0.3, 1.7, 4.2, 9.9]) expect(sigmoid(x) + sigmoid(-x)).toBeCloseTo(1, 12);
  });

  it('agrees with the textbook formula', () => {
    for (let x = -10; x <= 10; x += 0.25) {
      expect(sigmoid(x)).toBeCloseTo(1 / (1 + Math.exp(-x)), 9);
    }
  });

  it('saturates without NaN for extreme inputs', () => {
    expect(sigmoid(1000)).toBe(1);
    expect(sigmoid(-1000)).toBe(0);
  });

  it('is the inverse of logit', () => {
    for (const p of [0.1, 0.36, 0.5, 0.696, 0.95]) expect(sigmoid(logit(p))).toBeCloseTo(p, 9);
  });
});

describe('rating scales (MASTER_SPEC C1)', () => {
  it('maps 0–100 internal to 1–20 display', () => {
    expect(ratingToDisplay(0)).toBe(1);
    expect(ratingToDisplay(100)).toBe(20);
    expect(ratingToDisplay(50)).toBe(10);
    expect(ratingToDisplay(7)).toBe(1);
    expect(ratingToDisplay(53)).toBe(11);
  });

  it('clamps out-of-range ratings for display', () => {
    expect(ratingToDisplay(-5)).toBe(1);
    expect(ratingToDisplay(130)).toBe(20);
  });

  it('converts to a z-score with mean 50 and sd 15', () => {
    expect(ratingToZ(50)).toBe(0);
    expect(ratingToZ(65)).toBe(1);
    expect(ratingToZ(20)).toBe(-2);
  });
});
