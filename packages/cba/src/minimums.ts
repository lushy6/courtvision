import { diffDays, type Dollars, type IsoDate } from '@nba/core';
import { phaseAt, type LeagueCalendar } from './calendar.js';
import type { LeagueFinancials } from './financials.js';

/** Minimum salary for a player's years of service (10+ YOS share the top step). */
export function minSalary(yos: number, lf: LeagueFinancials): Dollars {
  const idx = Math.min(Math.max(Math.floor(yos), 0), lf.minSalaryByYOS.length - 1);
  return lf.minSalaryByYOS[idx]!;
}

/**
 * 1-year minimum deal (docs/research/02 §3.6): the player earns his YOS minimum,
 * the team's cap/tax hit is capped at the 2-YOS minimum, and the league
 * reimburses the difference. Multi-year minimums get no reimbursement.
 */
export function oneYearMinimumCapHit(yos: number, lf: LeagueFinancials): { playerSalary: Dollars; capHit: Dollars } {
  const playerSalary = minSalary(yos, lf);
  const capHit = yos >= 2 ? minSalary(2, lf) : playerSalary;
  return { playerSalary, capHit };
}

/** CBA I §1(kk)(ii), IV §6(h), VII §3(f), https://nbpa.com/cba.
 * The signing day counts. CourtVision rounds each dollar amount to the nearest
 * dollar, as in the existing hardship/conversion paths. Reimbursement applies
 * only to a supported one-year minimum, not to a multi-year minimum contract.
 */
export function datedMinimumSalary(yos: number, lf: LeagueFinancials, calendar: LeagueCalendar, date: IsoDate) {
  if (calendar.season !== lf.season || !Number.isInteger(yos) || yos < 0) throw new RangeError('Minimum salary requires matching financial/calendar years and known service');
  phaseAt(calendar, date);
  const { regularSeasonStart: start, regularSeasonEnd: end } = calendar.keyDates;
  const totalDays = diffDays(start, end) + 1;
  const remainingDays = date <= start ? totalDays : date > end ? 0 : diffDays(date, end) + 1;
  const annualSalary = minSalary(yos, lf);
  const salary = Math.round(annualSalary * remainingDays / totalDays);
  const capHit = Math.round(minSalary(Math.min(yos, 2), lf) * remainingDays / totalDays);
  return { annualSalary, salary, capHit, leagueReimbursement: salary - capHit, remainingDays, totalDays };
}
