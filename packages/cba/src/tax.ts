import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';

/**
 * Luxury tax owed for a team salary (docs/research/02 §1.7).
 * Assessed on Team Salary on the last day of the regular season.
 */
export function luxuryTax(teamSalary: Dollars, lf: LeagueFinancials, isRepeater: boolean): Dollars {
  let over = teamSalary - lf.tax;
  if (over <= 0) return 0;
  const rates = isRepeater ? lf.taxRatesRepeater : lf.taxRatesStandard;
  let tax = 0;
  for (let i = 0; over > 0; i++) {
    const chunk = Math.min(over, lf.taxBracketSize);
    const rate = i < 4 ? rates[i as 0 | 1 | 2 | 3] : rates[3] + 0.5 * (i - 3);
    tax += chunk * rate;
    over -= chunk;
  }
  return Math.round(tax);
}

/** Season (start year) → whether the team paid tax that season. */
export type TaxHistory = Readonly<Record<number, boolean>>;

/**
 * Repeater status: the team paid tax in at least 3 of the previous 4 seasons
 * (the current season is excluded).
 */
export function isRepeaterTaxpayer(history: TaxHistory, season: number): boolean {
  let paid = 0;
  for (let s = season - 4; s < season; s++) if (history[s]) paid++;
  return paid >= 3;
}
