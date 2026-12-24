import type { Dollars } from '@nba/core';
import { incompleteRosterCharge } from './capHolds.js';
import { capHit } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import type { Contract } from './types.js';

export interface CapHoldEntry {
  playerId: string;
  amount: Dollars;
  renounced: boolean;
}

export interface DeadMoneyEntry {
  season: number;
  amount: Dollars;
  /** Created by the stretch provision (counts toward the 15%-of-cap stretch limit). */
  stretched?: boolean;
  playerId?: string;
}

/** Everything on a team's books that can count toward Team Salary. */
export interface TeamBooks {
  contracts: readonly Contract[];
  capHolds: readonly CapHoldEntry[];
  deadMoney: readonly DeadMoneyEntry[];
}

/**
 * Team Salary for cap, tax and apron purposes (docs/research/02 §1.3).
 * Two-way contracts never count. Cap holds and the incomplete-roster charge
 * apply only in the offseason (from July 1 until signed or renounced).
 */
export function teamSalary(
  books: TeamBooks,
  season: number,
  lf: LeagueFinancials,
  opts: { offseason: boolean },
): Dollars {
  let total = 0;
  let rosterCount = 0;
  for (const c of books.contracts) {
    if (c.type === 'TWO_WAY') continue;
    const hit = capHit(c, season);
    if (hit > 0) {
      total += hit;
      rosterCount++;
    }
  }
  for (const d of books.deadMoney) if (d.season === season) total += d.amount;

  if (opts.offseason) {
    const activeHolds = books.capHolds.filter((h) => !h.renounced);
    for (const h of activeHolds) total += h.amount;
    total += incompleteRosterCharge(rosterCount + activeHolds.length, lf);
  }
  return total;
}
