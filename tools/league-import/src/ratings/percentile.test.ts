// tools/league-import/src/ratings/percentile.test.ts
import { describe, expect, it } from 'vitest';
import { midranks, percentileRanks, probit } from './percentile.js';

describe('midranks', () => {
  it('averages tied ranks and aligns to input order', () => {
    expect(midranks([3, 1, 3, 2, 3])).toEqual([4, 1, 4, 2, 4]);
    expect(midranks([])).toEqual([]);
    expect(midranks([7])).toEqual([1]);
  });
});

describe('percentileRanks', () => {
  it('returns midranks strictly inside 0 and 1', () => {
    const p = percentileRanks([10, 20, 30, 40]);
    expect(p).toEqual([0.125, 0.375, 0.625, 0.875]);
    for (const v of p) { expect(v).toBeGreaterThan(0); expect(v).toBeLessThan(1); }
  });

  it('is order-independent of the input array position', () => {
    expect(percentileRanks([40, 10, 30, 20])).toEqual([0.875, 0.125, 0.625, 0.375]);
  });

  it('averages ties so equal values get equal percentiles', () => {
    // Ranks 1 and 2 are shared, so their mean rank is 1.5; the 30 has rank 3. Formula: (meanRank - 0.5) / n.
    const p = percentileRanks([10, 10, 30]);
    expect(p[0]).toBeCloseTo(1 / 3, 12);
    expect(p[1]).toBeCloseTo(1 / 3, 12);
    expect(p[2]).toBeCloseTo(5 / 6, 12);
  });

  it('puts a single value at the median', () => {
    expect(percentileRanks([5])).toEqual([0.5]);
  });
});

describe('probit', () => {
  it('maps the median to zero', () => {
    expect(probit(0.5)).toBeCloseTo(0, 9);
  });

  it('matches known standard-normal quantiles', () => {
    expect(probit(0.975)).toBeCloseTo(1.959964, 4);
    expect(probit(0.025)).toBeCloseTo(-1.959964, 4);
    expect(probit(0.84134475)).toBeCloseTo(1, 4);
  });

  it('matches published reference quantiles in the lower tail', () => {
    expect(probit(0.01)).toBeCloseTo(-2.326347874, 6);
    expect(probit(0.001)).toBeCloseTo(-3.090232306, 6);
    expect(probit(0.02)).toBeCloseTo(-2.053748911, 6);
  });

  it('matches published reference quantiles in the upper tail', () => {
    expect(probit(0.99)).toBeCloseTo(2.326347874, 6);
    expect(probit(0.999)).toBeCloseTo(3.090232306, 6);
  });

  it('is antisymmetric about the median', () => {
    for (const p of [0.01, 0.2, 0.4, 0.49]) expect(probit(p)).toBeCloseTo(-probit(1 - p), 6);
  });

  it('rejects percentiles outside the open unit interval', () => {
    for (const bad of [0, 1, -0.1, 1.1, Number.NaN]) expect(() => probit(bad)).toThrow(/open interval/i);
  });

  it('round-trips percentileRanks into a centred z distribution', () => {
    const z = percentileRanks(Array.from({ length: 101 }, (_, i) => i)).map(probit);
    const mean = z.reduce((a, b) => a + b, 0) / z.length;
    expect(mean).toBeCloseTo(0, 6);
  });
});
