import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { birdLevel, birdMaxFirstYear } from './birdRights.js';

describe('birdLevel (docs/research/02 §3.1)', () => {
  it.each([
    [0, 'NON_BIRD'],
    [1, 'NON_BIRD'],
    [2, 'EARLY_BIRD'],
    [3, 'FULL_BIRD'],
    [7, 'FULL_BIRD'],
  ] as const)('%i seasons → %s', (seasons, level) => {
    expect(birdLevel(seasons)).toBe(level);
  });
});

describe('birdMaxFirstYear', () => {
  const avgSalary = 12_000_000; // explicit input, computed from league payroll at runtime

  it('Full Bird allows up to the player max', () => {
    expect(birdMaxFirstYear('FULL_BIRD', { priorSalary: 5_000_000, yos: 8, avgSalary, lf: LF })).toBe(49_488_300);
  });

  it('Early Bird allows the greater of 175% prior or 105% of average salary', () => {
    expect(birdMaxFirstYear('EARLY_BIRD', { priorSalary: 10_000_000, yos: 4, avgSalary, lf: LF })).toBe(17_500_000);
    expect(birdMaxFirstYear('EARLY_BIRD', { priorSalary: 2_000_000, yos: 2, avgSalary, lf: LF })).toBe(12_600_000);
  });

  it('Non-Bird allows the greater of 120% prior or 120% of the minimum', () => {
    expect(birdMaxFirstYear('NON_BIRD', { priorSalary: 10_000_000, yos: 6, avgSalary, lf: LF })).toBe(12_000_000);
    expect(birdMaxFirstYear('NON_BIRD', { priorSalary: 1_000_000, yos: 0, avgSalary, lf: LF })).toBe(
      Math.round(1.2 * 1_357_763),
    );
  });

  it('never exceeds the max tier (unless 105% of prior salary is higher)', () => {
    expect(birdMaxFirstYear('EARLY_BIRD', { priorSalary: 30_000_000, yos: 5, avgSalary, lf: LF })).toBe(41_240_250);
  });
});
