import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';
import type { Contract, ContractType, ContractYear, OptionType, SigningMechanism, Violation } from './types.js';

/**
 * Max first-year salary for a player's YOS tier (25/30/35% of the cap), with the
 * universal floor that a player may always receive 105% of his prior salary.
 */
export function maxSalaryFor(yos: number, lf: LeagueFinancials, priorSalary?: Dollars): Dollars {
  const tier = yos >= 10 ? lf.maxSalary.yos10plus : yos >= 7 ? lf.maxSalary.yos7to9 : lf.maxSalary.yos0to6;
  return priorSalary === undefined ? tier : Math.max(tier, Math.round(priorSalary * 1.05));
}

/** Salaries with non-compounding raises (or declines) expressed as a % of year 1. */
export function buildSalarySchedule(year1: Dollars, years: number, raisePct: number): Dollars[] {
  return Array.from({ length: years }, (_, i) => Math.round(year1 + i * year1 * raisePct));
}

export interface MakeContractInput {
  id: string;
  playerId: string;
  teamId: string;
  mechanism: SigningMechanism;
  type?: ContractType;
  startSeason: number;
  salaries: readonly Dollars[];
  likelyBonuses?: readonly Dollars[];
  unlikelyBonuses?: readonly Dollars[];
  options?: readonly OptionType[];
  reimbursedCapHits?: readonly Dollars[];
}

function defaultType(mechanism: SigningMechanism): ContractType {
  switch (mechanism) {
    case 'MINIMUM':
      return 'MINIMUM';
    case 'TWO_WAY_SLOT':
      return 'TWO_WAY';
    case 'ROOKIE_EXCEPTION':
      return 'ROOKIE_SCALE';
    default:
      return 'STANDARD';
  }
}

/** Convenience constructor for fully guaranteed contracts (used by tests, importers and AI offers). */
export function makeContract(input: MakeContractInput): Contract {
  const years: ContractYear[] = input.salaries.map((baseSalary, i) => {
    const y: ContractYear = {
      season: input.startSeason + i,
      baseSalary,
      guarantee: { type: 'FULL', amount: baseSalary },
      option: input.options?.[i] ?? 'NONE',
      likelyBonus: input.likelyBonuses?.[i] ?? 0,
      unlikelyBonus: input.unlikelyBonuses?.[i] ?? 0,
    };
    const reimbursed = input.reimbursedCapHits?.[i];
    if (reimbursed !== undefined) y.reimbursedCapHit = reimbursed;
    return y;
  });
  return {
    id: input.id,
    playerId: input.playerId,
    teamId: input.teamId,
    type: input.type ?? defaultType(input.mechanism),
    mechanism: input.mechanism,
    years,
  };
}

export function contractYear(contract: Contract, season: number): ContractYear | undefined {
  return contract.years.find((y) => y.season === season);
}

/** Cap hit for a season: base salary + likely bonuses (or the reimbursed minimum hit). */
export function capHit(contract: Contract, season: number): Dollars {
  const y = contractYear(contract, season);
  if (!y) return 0;
  if (y.reimbursedCapHit !== undefined) return y.reimbursedCapHit;
  return y.baseSalary + y.likelyBonus;
}

export function totalValue(contract: Contract): Dollars {
  return contract.years.reduce((sum, y) => sum + y.baseSalary, 0);
}

/** Maximum contract length by signing mechanism (docs/research/02 §3.7). */
const MAX_YEARS: Partial<Record<SigningMechanism, number>> = {
  FULL_BIRD: 5,
  EARLY_BIRD: 4,
  NON_BIRD: 4,
  CAP_ROOM: 4,
  NT_MLE: 4,
  TP_MLE: 2,
  ROOM_MLE: 3,
  BAE: 2,
  MINIMUM: 2,
  ROOKIE_EXCEPTION: 4,
  TWO_WAY_SLOT: 2,
  DPE: 1,
};

/** Mechanisms whose first-year salary is limited by an exception amount. */
function exceptionCeiling(mechanism: SigningMechanism, lf: LeagueFinancials): Dollars | undefined {
  switch (mechanism) {
    case 'NT_MLE':
      return lf.ntMLE;
    case 'TP_MLE':
      return lf.tpMLE;
    case 'ROOM_MLE':
      return lf.roomMLE;
    case 'BAE':
      return lf.bae;
    default:
      return undefined;
  }
}

function raiseLimit(mechanism: SigningMechanism): number | undefined {
  if (mechanism === 'FULL_BIRD' || mechanism === 'EARLY_BIRD') return 0.08;
  // Rookie scale and minimum contracts follow their own prescribed scales.
  if (mechanism === 'ROOKIE_EXCEPTION' || mechanism === 'MINIMUM' || mechanism === 'TWO_WAY_SLOT') return undefined;
  return 0.05;
}

/** The length and raise limits `validateContractStructure` enforces, for editors that offer only legal steps. */
export function mechanismTermLimits(mechanism: SigningMechanism): { maxYears: number; minYears: number; maxRaise: number | null } {
  return { maxYears: MAX_YEARS[mechanism] ?? 5, minYears: mechanism === 'EARLY_BIRD' ? 2 : 1, maxRaise: raiseLimit(mechanism) ?? null };
}

export interface StructureContext {
  yos: number;
  lf: LeagueFinancials;
  priorSalary?: Dollars;
}

/**
 * Structural legality of a contract: length, raises, max salary, exception
 * ceilings, option placement and incentives. Team-level legality (cap room,
 * apron status, hard caps) is checked separately by signing validation.
 */
export function validateContractStructure(contract: Contract, ctx: StructureContext): Violation[] {
  const v: Violation[] = [];
  const { years, mechanism } = contract;
  const y1 = years[0];
  if (!y1) return [{ code: 'EMPTY_CONTRACT', detail: 'Contract has no years' }];

  const maxYears = MAX_YEARS[mechanism] ?? 5;
  if (years.length > maxYears) {
    v.push({ code: 'TOO_LONG', detail: `${mechanism} allows at most ${maxYears} years (got ${years.length})` });
  }
  if (mechanism === 'EARLY_BIRD' && years.length < 2) {
    v.push({ code: 'TOO_SHORT', detail: 'Early Bird contracts must be at least 2 years' });
  }

  const limit = raiseLimit(mechanism);
  if (limit !== undefined) {
    const maxStep = y1.baseSalary * limit + 1; // +$1 tolerance for whole-dollar rounding
    for (let i = 1; i < years.length; i++) {
      const step = years[i]!.baseSalary - years[i - 1]!.baseSalary;
      if (Math.abs(step) > maxStep) {
        v.push({
          code: 'RAISE_TOO_LARGE',
          detail: `Year ${i + 1} changes by ${step}; limit is ${Math.round(limit * 100)}% of year 1`,
        });
        break;
      }
    }
  }

  const max = maxSalaryFor(ctx.yos, ctx.lf, ctx.priorSalary);
  if (y1.baseSalary > max) {
    v.push({ code: 'ABOVE_MAX', detail: `Year-1 salary ${y1.baseSalary} exceeds the max of ${max}` });
  }

  const ceiling = exceptionCeiling(mechanism, ctx.lf);
  if (ceiling !== undefined && y1.baseSalary > ceiling) {
    v.push({ code: 'EXCEEDS_EXCEPTION', detail: `${mechanism} allows at most ${ceiling} in year 1` });
  }

  const optioned = years.map((y, i) => ({ option: y.option, i })).filter((o) => o.option !== 'NONE');
  const nonRookieOptions = optioned.filter((o) => o.option !== 'ROOKIE_TEAM_OPTION');
  if (nonRookieOptions.length > 1) {
    v.push({ code: 'MULTIPLE_OPTIONS', detail: 'Only one player/team option or ETO per contract' });
  }
  for (const o of nonRookieOptions) {
    if (o.option === 'ETO') {
      if (years.length !== 5 || o.i !== 4) {
        v.push({ code: 'ETO_NOT_ALLOWED', detail: 'An ETO is only allowed in a 5-year contract, after year 4' });
      }
    } else if (o.i !== years.length - 1) {
      v.push({ code: 'OPTION_NOT_FINAL_YEAR', detail: `${o.option} option must be in the final year` });
    }
  }

  for (const y of years) {
    if (y.likelyBonus + y.unlikelyBonus > 0.15 * y.baseSalary) {
      v.push({ code: 'INCENTIVES_TOO_LARGE', detail: `Season ${y.season}: incentives exceed 15% of base salary` });
      break;
    }
  }

  return v;
}
