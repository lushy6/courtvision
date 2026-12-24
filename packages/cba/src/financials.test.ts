import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026, deriveLeagueFinancials, nextSeasonCap } from './financials.js';

// Official League figures for 2026-27 (docs/research/02 §1.1, League PR July 2026).
const OFFICIAL_2026 = {
  cap: 164_961_000,
  floor: 148_465_000,
  tax: 200_428_000,
  apron1: 209_015_000,
  apron2: 221_686_000,
  ntMLE: 15_044_000,
  tpMLE: 6_064_000,
  roomMLE: 9_366_000,
  bae: 5_477_000,
  max: { yos0to6: 41_240_250, yos7to9: 49_488_300, yos10plus: 57_736_350 },
  twoWaySalary: 678_882,
};

describe('deriveLeagueFinancials (one input: the cap)', () => {
  const lf = deriveLeagueFinancials(2026, OFFICIAL_2026.cap);

  it.each([
    ['floor', OFFICIAL_2026.floor],
    ['tax', OFFICIAL_2026.tax],
    ['apron1', OFFICIAL_2026.apron1],
    ['apron2', OFFICIAL_2026.apron2],
    ['ntMLE', OFFICIAL_2026.ntMLE],
    ['tpMLE', OFFICIAL_2026.tpMLE],
    ['roomMLE', OFFICIAL_2026.roomMLE],
    ['bae', OFFICIAL_2026.bae],
  ] as const)('derives the 2026-27 %s within $2,000 of the official figure', (key, expected) => {
    // The league rounds from unpublished inputs, so cap ratios land within ±$2K
    // (e.g. apron2 derives to $221,685,000 vs official $221,686,000). Fine for projections.
    expect(Math.abs(lf[key] - expected)).toBeLessThanOrEqual(2_000);
  });

  it('computes max salary tiers (25/30/35%) without $1,000 rounding', () => {
    expect(lf.maxSalary).toEqual(OFFICIAL_2026.max);
  });

  it('derives the tax bracket size from the cap', () => {
    expect(lf.taxBracketSize).toBe(6_064_000);
  });

  it('uses the 2025-26+ tax rate tables', () => {
    expect(lf.taxRatesStandard).toEqual([1.0, 1.25, 3.5, 4.75]);
    expect(lf.taxRatesRepeater).toEqual([3.0, 3.25, 5.5, 6.75]);
  });

  it('keeps thresholds strictly ordered', () => {
    expect(lf.floor).toBeLessThan(lf.cap);
    expect(lf.cap).toBeLessThan(lf.tax);
    expect(lf.tax).toBeLessThan(lf.apron1);
    expect(lf.apron1).toBeLessThan(lf.apron2);
  });
});

describe('LEAGUE_FINANCIALS_2026 (verified constants)', () => {
  it('is the verified official season, not a projection', () => {
    expect(LEAGUE_FINANCIALS_2026.isProjection).toBe(false);
    expect(LEAGUE_FINANCIALS_2026.cap).toBe(OFFICIAL_2026.cap);
    expect(LEAGUE_FINANCIALS_2026.twoWaySalary).toBe(OFFICIAL_2026.twoWaySalary);
  });

  it.each([
    ['floor', OFFICIAL_2026.floor],
    ['tax', OFFICIAL_2026.tax],
    ['apron1', OFFICIAL_2026.apron1],
    ['apron2', OFFICIAL_2026.apron2],
    ['ntMLE', OFFICIAL_2026.ntMLE],
    ['tpMLE', OFFICIAL_2026.tpMLE],
    ['roomMLE', OFFICIAL_2026.roomMLE],
    ['bae', OFFICIAL_2026.bae],
  ] as const)('matches the official %s exactly', (key, expected) => {
    expect(LEAGUE_FINANCIALS_2026[key]).toBe(expected);
  });

  it('includes max tiers', () => {
    expect(LEAGUE_FINANCIALS_2026.maxSalary).toEqual(OFFICIAL_2026.max);
  });
});

describe('nextSeasonCap (BRI growth with smoothing)', () => {
  it('never grows more than 10% in a year', () => {
    expect(nextSeasonCap(164_961_000, 0.25)).toBe(181_457_000);
  });

  it('never decreases', () => {
    expect(nextSeasonCap(164_961_000, -0.05)).toBe(164_961_000);
  });

  it('applies ordinary growth and rounds to $1,000', () => {
    expect(nextSeasonCap(164_961_000, 0.067)).toBe(176_013_000);
  });
});
