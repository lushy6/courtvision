import type { Dollars } from '@nba/core';
import { maxSalaryFor } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import { minSalary } from './minimums.js';
import type { BirdRightsLevel } from './types.js';

/**
 * Bird level from consecutive seasons on the Bird clock (docs/research/02 §3.1).
 * The clock survives trades and waiver claims and resets on free-agent moves or renouncement.
 */
export function birdLevel(seasonsWithTeam: number): Exclude<BirdRightsLevel, 'NONE'> {
  if (seasonsWithTeam >= 3) return 'FULL_BIRD';
  if (seasonsWithTeam === 2) return 'EARLY_BIRD';
  return 'NON_BIRD';
}

export interface BirdContext {
  priorSalary: Dollars;
  yos: number;
  /** League average salary, computed from actual payrolls (not published ahead of time). */
  avgSalary: Dollars;
  lf: LeagueFinancials;
}

/** Highest first-year salary the team can offer its own free agent with these rights. */
export function birdMaxFirstYear(level: Exclude<BirdRightsLevel, 'NONE'>, ctx: BirdContext): Dollars {
  const max = maxSalaryFor(ctx.yos, ctx.lf, ctx.priorSalary);
  switch (level) {
    case 'FULL_BIRD':
      return max;
    case 'EARLY_BIRD':
      return Math.min(max, Math.round(Math.max(1.75 * ctx.priorSalary, 1.05 * ctx.avgSalary)));
    case 'NON_BIRD':
      return Math.min(max, Math.round(Math.max(1.2 * ctx.priorSalary, 1.2 * minSalary(ctx.yos, ctx.lf))));
  }
}
