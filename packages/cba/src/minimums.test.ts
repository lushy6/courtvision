import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF, deriveLeagueFinancials } from './financials.js';
import { minSalary, oneYearMinimumCapHit, datedMinimumSalary } from './minimums.js';
import { buildLeagueCalendar } from './calendar.js';
import { diffDays } from '@nba/core';

// 2026-27 minimum scale (docs/research/02 §3.6, verified).
const MIN_2026 = [
  1_357_763, 2_185_116, 2_449_421, 2_537_526, 2_625_627, 2_845_883, 3_066_143, 3_286_399, 3_506_659, 3_524_115,
  3_876_529,
];

describe('minimum salary scale', () => {
  it('matches the verified 2026-27 scale for 0–10+ YOS', () => {
    MIN_2026.forEach((amount, yos) => expect(minSalary(yos, LF)).toBe(amount));
  });

  it('treats 10+ YOS as the top step', () => {
    expect(minSalary(15, LF)).toBe(MIN_2026[10]);
  });

  it('derives the two-way salary as 50% of the 0-YOS minimum', () => {
    expect(LF.twoWaySalary).toBe(678_882);
  });

  it('scales the minimum with the cap for projected seasons', () => {
    const lf27 = deriveLeagueFinancials(2027, 176_000_000);
    expect(minSalary(0, lf27)).toBe(Math.round((MIN_2026[0]! * 176_000_000) / 164_961_000));
  });
});

describe('1-year minimum league reimbursement', () => {
  it('prices remaining regular-season days inclusively and keeps pay/cap/reimbursement separate', () => {
    const cal = buildLeagueCalendar(2026), k = cal.keyDates;
    const totalDays = diffDays(k.regularSeasonStart, k.regularSeasonEnd) + 1;
    expect(datedMinimumSalary(10, LF, cal, k.regularSeasonStart)).toMatchObject({ salary: minSalary(10, LF), capHit: minSalary(2, LF), remainingDays: totalDays, totalDays });
    const last = datedMinimumSalary(10, LF, cal, k.regularSeasonEnd);
    expect(last.salary).toBe(Math.round(minSalary(10, LF) / totalDays));
    expect(last.capHit).toBe(Math.round(minSalary(2, LF) / totalDays));
    expect(last.leagueReimbursement).toBe(last.salary - last.capHit);
    expect(last.remainingDays).toBe(1);
    const rookie = datedMinimumSalary(1, LF, cal, '2027-01-15');
    expect(rookie.leagueReimbursement).toBe(0);
    expect(rookie.salary).toBe(rookie.capHit);
    expect(datedMinimumSalary(10, LF, cal, '2026-08-01').salary).toBe(minSalary(10, LF));
    expect(datedMinimumSalary(10, LF, cal, '2027-06-01').remainingDays).toBe(0);
    expect(() => datedMinimumSalary(10, LF, buildLeagueCalendar(2027), '2027-11-01')).toThrow(RangeError);
  });
  it('charges veterans the 2-YOS minimum on a 1-year minimum deal', () => {
    expect(oneYearMinimumCapHit(10, LF)).toEqual({ playerSalary: MIN_2026[10], capHit: MIN_2026[2] });
  });

  it('gives no reimbursement below 2 YOS', () => {
    expect(oneYearMinimumCapHit(1, LF)).toEqual({ playerSalary: MIN_2026[1], capHit: MIN_2026[1] });
  });
});
