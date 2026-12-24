import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';

export const TEAM_CAP_STATUSES = [
  'UNDER_CAP',
  'OVER_CAP_BELOW_TAX',
  'TAXPAYER_BELOW_APRON1',
  'BETWEEN_APRONS',
  'ABOVE_APRON2',
] as const;
export type TeamCapStatus = (typeof TEAM_CAP_STATUSES)[number];

/**
 * Classify a team salary (docs/research/02 §1.5). Apron restrictions use
 * strict "above": a team exactly at an apron is not above it.
 * Callers pass the post-transaction salary when checking a transaction.
 */
export function classifyCapStatus(salary: Dollars, lf: LeagueFinancials): TeamCapStatus {
  if (salary < lf.cap) return 'UNDER_CAP';
  if (salary < lf.tax) return 'OVER_CAP_BELOW_TAX';
  if (salary <= lf.apron1) return 'TAXPAYER_BELOW_APRON1';
  if (salary <= lf.apron2) return 'BETWEEN_APRONS';
  return 'ABOVE_APRON2';
}

export interface CapSummary {
  salary: Dollars;
  status: TeamCapStatus;
  /** Cap room available (never negative). */
  capRoom: Dollars;
  /** Distance to each line: positive = below the line, negative = over it. */
  toTax: Dollars;
  toApron1: Dollars;
  toApron2: Dollars;
  /** Amount owed to players if the team finishes below the floor. */
  floorShortfall: Dollars;
}

export function capSummary(salary: Dollars, lf: LeagueFinancials): CapSummary {
  return {
    salary,
    status: classifyCapStatus(salary, lf),
    capRoom: Math.max(0, lf.cap - salary),
    toTax: lf.tax - salary,
    toApron1: lf.apron1 - salary,
    toApron2: lf.apron2 - salary,
    floorShortfall: Math.max(0, lf.floor - salary),
  };
}
