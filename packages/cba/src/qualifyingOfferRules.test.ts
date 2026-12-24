import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026, deriveLeagueFinancials } from './financials.js';
import { minSalary } from './minimums.js';
import {
  nonRookieRfaQualifyingOffer, rookieScaleYear4QualifyingOffer, secondaryRookieQoIncreasePct, twoWayRfaQualifyingOffer,
} from './qualifyingOfferRules.js';
import SECONDARY_2026_ROWS from './rookieScale2026.secondary.json';

const lf = LEAGUE_FINANCIALS_2026;

describe('rule 1: rookie scale finishing year 4 (secondary-sourced, user-approved)', () => {
  it('uses the stored 2026-27 qoIncreasePct for a known pick, half-up to whole dollars', () => {
    // Pick 8 stores 0.448 (44.8%): 8,478,542 × 1.448 = 12,276,928.816 → 12,276,929.
    expect(secondaryRookieQoIncreasePct(8)).toBe(0.448);
    expect(rookieScaleYear4QualifyingOffer({ pick: 8, year4Salary: 8_478_542 })).toEqual({ amount: 12_276_929, qoIncreasePct: 0.448 });
    // Pick 1 (40%) and pick 30 (60%), exact integers.
    expect(rookieScaleYear4QualifyingOffer({ pick: 1, year4Salary: 10_000_000 })!.amount).toBe(14_000_000);
    expect(rookieScaleYear4QualifyingOffer({ pick: 30, year4Salary: 3_000_000 })!.amount).toBe(4_800_000);
    // A true half rounds up (100 × 1.405 = 140.5 → 141); below half rounds down (1,000,001 × 1.4 = 1,400,001.4).
    expect(rookieScaleYear4QualifyingOffer({ pick: 2, year4Salary: 100 })!.amount).toBe(141);
    expect(rookieScaleYear4QualifyingOffer({ pick: 1, year4Salary: 1_000_001 })!.amount).toBe(1_400_001);
  });

  it('returns unavailable for an unknown pick, a missing Year-4 salary or an invalid table', () => {
    for (const pick of [0, 31, 1.5, NaN]) expect(rookieScaleYear4QualifyingOffer({ pick, year4Salary: 5_000_000 })).toBeNull();
    for (const year4Salary of [0, -1, NaN, 1.5]) expect(rookieScaleYear4QualifyingOffer({ pick: 5, year4Salary })).toBeNull();
    const broken = structuredClone(SECONDARY_2026_ROWS) as number[][];
    broken[4]![5] = 0.5;
    expect(rookieScaleYear4QualifyingOffer({ pick: 5, year4Salary: 5_000_000 }, broken)).toBeNull();
  });
});

describe('rule 2: non-rookie RFA, 125% or minimum + $200K, capped at the maximum', () => {
  it('a typical case: 125% of the prior salary wins', () => {
    const r = nonRookieRfaQualifyingOffer({ priorSalary: 4_000_000, yos: 2 }, lf)!;
    expect(r).toMatchObject({ amount: 5_000_000, priorSalary125: 5_000_000, binding: 'PRIOR_SALARY_125' });
    expect(r.minimumPlus200k).toBe(minSalary(2, lf) + 200_000);
  });

  it('rounds 125% half-up to whole dollars', () => {
    expect(nonRookieRfaQualifyingOffer({ priorSalary: 4_000_002, yos: 1 }, lf)!.amount).toBe(5_000_003); // 5,000,002.5
  });

  it('the minimum + $200K branch wins for a low prior salary, using the YOS minimum helper', () => {
    const r = nonRookieRfaQualifyingOffer({ priorSalary: 1_000_000, yos: 1 }, lf)!;
    expect(r).toMatchObject({ amount: minSalary(1, lf) + 200_000, binding: 'MINIMUM_PLUS_200K', priorSalary125: 1_250_000 });
  });

  it('caps at the applicable maximum salary (25% of the cap)', () => {
    const r = nonRookieRfaQualifyingOffer({ priorSalary: 40_000_000, yos: 3 }, lf)!;
    expect(r).toMatchObject({ amount: Math.round(0.25 * lf.cap), maximum: lf.maxSalary.yos0to6, binding: 'MAXIMUM', priorSalary125: 50_000_000 });
  });

  it('follows the next-season financials passed in, not a hard-coded table', () => {
    const next = deriveLeagueFinancials(2027, 180_000_000);
    expect(nonRookieRfaQualifyingOffer({ priorSalary: 0, yos: 0 }, next)!.amount).toBe(minSalary(0, next) + 200_000);
  });

  it('is unavailable outside 0-3 YOS or with a malformed salary', () => {
    for (const yos of [-1, 4, 1.5, NaN]) expect(nonRookieRfaQualifyingOffer({ priorSalary: 1_000_000, yos }, lf)).toBeNull();
    for (const priorSalary of [-1, NaN, 1.5]) expect(nonRookieRfaQualifyingOffer({ priorSalary, yos: 1 }, lf)).toBeNull();
  });
});

describe('rule 3: Two-Way RFA, one-year standard minimum for the next-season YOS', () => {
  it('returns the YOS minimum', () => {
    for (const yos of [0, 1, 2, 3]) expect(twoWayRfaQualifyingOffer({ yos }, lf)).toEqual({ amount: minSalary(yos, lf), minimum: minSalary(yos, lf) });
    expect(twoWayRfaQualifyingOffer({ yos: -1 }, lf)).toBeNull();
  });
});
