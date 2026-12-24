import type { Dollars } from '@nba/core';
import { maxSalaryFor } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import { minSalary } from './minimums.js';

export type CapHoldSituation =
  | {
      kind: 'FULL_BIRD' | 'EARLY_BIRD' | 'NON_BIRD' | 'ROOKIE_SCALE_FA';
      priorSalary: Dollars;
      yos: number;
      /** Prior contract was a minimum deal; with 2+ YOS the hold is the YOS minimum. */
      priorWasMinimum?: boolean;
      /** Tendered qualifying offer (RFA): the hold is the greater of the two. */
      qualifyingOffer?: Dollars;
    }
  | { kind: 'FIRST_ROUND_PICK'; scaleAmount: Dollars };

export interface HoldContext {
  lf: LeagueFinancials;
  /** League average salary (computed from payrolls). */
  avgSalary: Dollars;
}

/** Cap hold for a player's rights or an unsigned 1st-round pick (docs/research/02 §1.4). */
export function capHoldAmount(s: CapHoldSituation, ctx: HoldContext): Dollars {
  if (s.kind === 'FIRST_ROUND_PICK') return s.scaleAmount;

  const belowAvg = s.priorSalary < ctx.avgSalary;
  let hold: number;
  if (s.priorWasMinimum && s.yos >= 2) {
    hold = minSalary(s.yos, ctx.lf);
  } else {
    const pct = {
      ROOKIE_SCALE_FA: belowAvg ? 3.0 : 2.5,
      FULL_BIRD: belowAvg ? 1.9 : 1.5,
      EARLY_BIRD: 1.3,
      NON_BIRD: 1.2,
    }[s.kind];
    hold = Math.round(s.priorSalary * pct);
  }

  const floor = minSalary(s.yos, ctx.lf);
  const ceiling = maxSalaryFor(s.yos, ctx.lf);
  hold = Math.min(Math.max(hold, floor), ceiling);
  if (s.qualifyingOffer !== undefined) hold = Math.max(hold, s.qualifyingOffer);
  return hold;
}

/** Offseason charge: the 0-YOS minimum for each slot below 12 (players + holds). */
export function incompleteRosterCharge(playersAndHolds: number, lf: LeagueFinancials): Dollars {
  return Math.max(0, 12 - playersAndHolds) * minSalary(0, lf);
}
