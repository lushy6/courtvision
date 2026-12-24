import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';
import { minSalary } from './minimums.js';
import type { HardCapLevel } from './types.js';

export type SigningExceptionType = 'NT_MLE' | 'TP_MLE' | 'ROOM_MLE' | 'BAE' | 'MINIMUM';

export interface ExceptionRule {
  type: SigningExceptionType;
  /** Full first-year amount for the season. */
  amount: Dollars;
  maxYears: number;
  raisePct: number;
  /** Hard cap the team takes on by using this exception. */
  hardCapOnUse: HardCapLevel;
}

/** Signing exceptions catalog (docs/research/02 §3.5). */
export function exceptionRules(type: SigningExceptionType, lf: LeagueFinancials): ExceptionRule {
  switch (type) {
    case 'NT_MLE':
      return { type, amount: lf.ntMLE, maxYears: 4, raisePct: 0.05, hardCapOnUse: 'APRON1' };
    case 'TP_MLE':
      return { type, amount: lf.tpMLE, maxYears: 2, raisePct: 0.05, hardCapOnUse: 'APRON2' };
    case 'ROOM_MLE':
      return { type, amount: lf.roomMLE, maxYears: 3, raisePct: 0.05, hardCapOnUse: 'NONE' };
    case 'BAE':
      return { type, amount: lf.bae, maxYears: 2, raisePct: 0.05, hardCapOnUse: 'APRON1' };
    case 'MINIMUM':
      return { type, amount: minSalary(10, lf), maxYears: 2, raisePct: 0, hardCapOnUse: 'NONE' };
  }
}

export interface ExceptionState {
  /** The team used cap room this season, which leaves it only the Room MLE. */
  usedCapRoom: boolean;
  /** BAE cannot be used in consecutive seasons. */
  baeUsedLastSeason: boolean;
  /** Hard cap already triggered this season. */
  hardCap: HardCapLevel;
}

export interface AvailableException extends ExceptionRule {
  /** Largest first-year salary usable right now without crossing a forbidden line. */
  usableAmount: Dollars;
}

/**
 * Signing exceptions a team can use at its current Team Salary.
 * MLE usage pieces and Jan 10 pro-rating are tracked by the exception ledger
 * and applied by the caller; this answers "which tools, and how much room under the line".
 */
export function availableSigningExceptions(
  salary: Dollars,
  lf: LeagueFinancials,
  state: ExceptionState,
): AvailableException[] {
  const out: AvailableException[] = [];
  const add = (type: SigningExceptionType, usable: Dollars) => {
    const rule = exceptionRules(type, lf);
    const usableAmount = Math.min(rule.amount, usable);
    if (usableAmount > 0) out.push({ ...rule, usableAmount });
  };

  if (state.usedCapRoom) {
    add('ROOM_MLE', Infinity);
  } else {
    // NT-MLE and BAE hard-cap at the 1st apron, so the signing must stay at or below it.
    if (salary < lf.apron1) add('NT_MLE', lf.apron1 - salary);
    if (salary < lf.apron1 && !state.baeUsedLastSeason) add('BAE', lf.apron1 - salary);
    // TP-MLE is the taxpayer's tool: offered when its use could take the team past the 1st apron,
    // never above the 2nd apron, and never for a team already hard-capped at the 1st apron.
    if (salary > lf.apron1 - lf.tpMLE && salary < lf.apron2 && state.hardCap !== 'APRON1') {
      add('TP_MLE', lf.apron2 - salary);
    }
  }
  add('MINIMUM', Infinity);
  return out;
}
