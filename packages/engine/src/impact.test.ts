import { describe, expect, it } from 'vitest';
import { ATTENUATION, estimateImpact } from './impact.js';
import { IMPACT_COEFFICIENTS } from './impactCoefficients.js';
import { overallRating } from './overall.js';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import type { Attributes } from './archetype.js';

/** Every attribute at `v`; 50 is the league-average player, so z = 0 on every term. */
const flat = (v: number): Attributes =>
  Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])) as unknown as Attributes;

describe('estimateImpact de-attenuation', () => {
  it('leaves the league-average player exactly on the fitted intercepts', () => {
    // The correction pivots on each intercept, so z = 0 must be a fixed point. If it were not, the
    // whole distribution would shift and the OVR anchors would silently mean something else.
    const e = estimateImpact(flat(50));
    expect(e.obpm).toBeCloseTo(IMPACT_COEFFICIENTS.offense.intercept, 9);
    expect(e.dbpm).toBeCloseTo(IMPACT_COEFFICIENTS.defense.intercept, 9);
  });

  it('stretches a deviation from average by exactly 1 / slope', () => {
    const base = estimateImpact(flat(50), {}, IMPACT_COEFFICIENTS, { obpm: 1, dbpm: 1 });
    const rawHigh = estimateImpact(flat(65), {}, IMPACT_COEFFICIENTS, { obpm: 1, dbpm: 1 });
    const fixed = estimateImpact(flat(65));
    const rawDev = rawHigh.obpm - base.obpm;
    expect(fixed.obpm - base.obpm).toBeCloseTo(rawDev / ATTENUATION.obpm, 9);
    const rawDevD = rawHigh.dbpm - base.dbpm;
    expect(fixed.dbpm - base.dbpm).toBeCloseTo(rawDevD / ATTENUATION.dbpm, 9);
  });

  it('corrects the two sides by different amounts, defence more than offence', () => {
    // Measured over the 314-player qualified cohort: OBPM came out at slope 0.8826 and DBPM at 0.7196,
    // so a single combined factor would leave defence under-corrected and offence over-corrected.
    expect(ATTENUATION.obpm).toBeCloseTo(0.8826, 6);
    expect(ATTENUATION.dbpm).toBeCloseTo(0.7196, 6);
    expect(ATTENUATION.dbpm).toBeLessThan(ATTENUATION.obpm);
  });

  it('widens the reported uncertainty rather than keeping the shrunken one', () => {
    // De-attenuating the estimate without widening its sd would claim the correction added precision.
    expect(estimateImpact(flat(50)).sd).toBeGreaterThan(IMPACT_COEFFICIENTS.residualSd);
  });

  it('refuses a non-positive slope instead of returning a plausible number', () => {
    // 0 divides by zero; a negative slope would invert the ranking while still returning a number.
    expect(() => estimateImpact(flat(50), {}, IMPACT_COEFFICIENTS, { obpm: 0, dbpm: 1 })).toThrow(/must be positive/);
    expect(() => estimateImpact(flat(50), {}, IMPACT_COEFFICIENTS, { obpm: 1, dbpm: -0.5 })).toThrow(/must be positive/);
  });

  it('keeps the correction monotone per side, so it rescales and never reorders', () => {
    let prev = -Infinity;
    for (const v of [20, 30, 40, 50, 60, 70, 80, 90]) {
      const o = estimateImpact(flat(v)).obpm;
      expect(o).toBeGreaterThan(prev);
      prev = o;
    }
  });

  it('puts an MVP-level estimate at the top of the OVR scale', () => {
    // The point of the fix: before it, the model's best BPM was 11.43 against a real 14.20, so no
    // player could reach the 99 anchor and every elite rating was compressed downward.
    expect(overallRating(flat(90))).toBeGreaterThan(overallRating(flat(75)));
    expect(overallRating(flat(50))).toBeLessThan(overallRating(flat(60)));
  });
});
