import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import type { Attributes } from './archetype.js';
import { CATEGORY_KEYS, CATEGORY_WEIGHTS, categoryRating, categoryRatings, ratingFromZ } from './categories.js';

const flat = (v: number) => Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])) as Attributes;

describe('category ratings', () => {
  it('every weight set sums to 1 and names real attributes', () => {
    for (const k of CATEGORY_KEYS) {
      const w = CATEGORY_WEIGHTS[k];
      expect(Object.values(w).reduce((a, b) => a + b, 0), k).toBeCloseTo(1, 6);
      for (const attr of Object.keys(w)) expect(ATTRIBUTE_KEYS as readonly string[], `${k}.${attr}`).toContain(attr);
    }
  });

  it('a league-average player rates in the high 60s everywhere', () => {
    for (const [k, r] of Object.entries(categoryRatings(flat(47.5)))) expect(r, k).toBeGreaterThanOrEqual(65), expect(r, k).toBeLessThanOrEqual(70);
  });

  it('the curve is monotone, linear within one SD, compressed in the tails and clamped to 25–99', () => {
    expect(ratingFromZ(0)).toBe(68);
    expect(ratingFromZ(1)).toBe(80);
    expect(ratingFromZ(-1)).toBe(56);
    expect(ratingFromZ(2)).toBeLessThan(90);
    expect(ratingFromZ(3)).toBeGreaterThanOrEqual(92);
    expect(ratingFromZ(10)).toBeLessThanOrEqual(99);
    expect(ratingFromZ(-10)).toBeGreaterThanOrEqual(25);
    let prev = 0;
    for (let z = -5; z <= 5; z += 0.05) {
      const r = ratingFromZ(z);
      expect(r).toBeGreaterThanOrEqual(prev);
      prev = r;
    }
  });

  it('a shooter profile rates high outside and low inside', () => {
    const a = { ...flat(47.5), catchShoot3: 90, pullUp3: 85, midRange: 80, freeThrow: 90, rimProtection: 25, interiorDefense: 25 };
    expect(categoryRating(a, 'outsideScoring')).toBeGreaterThanOrEqual(90);
    expect(categoryRating(a, 'interiorDefense')).toBeLessThan(50);
  });
});
