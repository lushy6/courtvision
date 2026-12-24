import {
  minSalary,
  type Contract,
  type ContractType,
  type ContractYear,
  type DeadMoneyEntry,
  type LeagueFinancials,
  type OptionType,
  type SigningMechanism,
} from '@nba/cba';
import type { DataQuality } from '@nba/schema';
import type { BbrefContractRow, BbrefOption, BbrefSalaryYear } from '../parse/contracts.js';
import type { RookieScaleExtensionEvidence } from '../rookieExtensions.js';

/**
 * BBRef contract rows → `@nba/cba` Contracts and dead money (MASTER_SPEC §9.1).
 * Anything inferred rather than read is flagged DERIVED in `quality`.
 */

export interface ImportedContract {
  contract: Contract;
  /** Most recent signing/extension date from the notes, when stated. */
  signedDate?: string;
  quality: Partial<Record<'salary' | 'mechanism' | 'guarantee' | 'years', DataQuality>>;
  /** P10-6: proof that this deal is a Rookie Scale Extension (see rookieExtensions.ts). */
  rookieScaleExtension?: RookieScaleExtensionEvidence;
}

export interface ContractBuildContext {
  teamId: string;
  /** Current season (start year). */
  season: number;
  lf: LeagueFinancials;
  /** Years of service before this season. */
  yos: number;
}

export type ContractBuildResult =
  | { kind: 'CONTRACT'; value: ImportedContract }
  | { kind: 'DEAD_MONEY'; value: DeadMoneyEntry[] };

/** Share of salary assumed guaranteed when BBRef only says "partially guaranteed". */
export const PARTIAL_GUARANTEE_ASSUMED = 0.5;
const TEN_DAY_DAYS = 10;
/** Approximate regular-season length used to pro-rate 10-day deals. */
const REGULAR_SEASON_DAYS = 174;

function contractType(row: BbrefContractRow): ContractType {
  switch (row.kind) {
    case 'TWO_WAY':
      return 'TWO_WAY';
    case 'ROOKIE_SCALE':
      return 'ROOKIE_SCALE';
    case 'MINIMUM':
      return 'MINIMUM';
    case 'TEN_DAY':
      return 'TEN_DAY';
    case 'EXHIBIT_10':
      return 'EXHIBIT_10';
    case 'REST_OF_SEASON':
      return 'REST_OF_SEASON';
    default:
      return row.signed?.extension ? 'VETERAN_EXTENSION' : 'STANDARD';
  }
}

/** Best-effort mechanism: exact exception amounts are recognisable; otherwise Bird for extensions. */
function inferMechanism(row: BbrefContractRow, type: ContractType, y1: number, lf: LeagueFinancials): [SigningMechanism, DataQuality] {
  if (type === 'TWO_WAY') return ['TWO_WAY_SLOT', 'REAL'];
  if (type === 'ROOKIE_SCALE') return ['ROOKIE_EXCEPTION', 'REAL'];
  if (type === 'MINIMUM' || type === 'TEN_DAY' || type === 'EXHIBIT_10') return ['MINIMUM', 'REAL'];
  if (row.signed?.date && row.signed.date >= `${lf.season}-07-01`) {
    if (y1 === lf.ntMLE) return ['NT_MLE', 'DERIVED'];
    if (y1 === lf.tpMLE) return ['TP_MLE', 'DERIVED'];
    if (y1 === lf.roomMLE) return ['ROOM_MLE', 'DERIVED'];
    if (y1 === lf.bae) return ['BAE', 'DERIVED'];
  }
  if (type === 'VETERAN_EXTENSION') return ['FULL_BIRD', 'DERIVED'];
  return ['CAP_ROOM', 'DERIVED'];
}

function optionType(o: BbrefOption, type: ContractType): OptionType {
  switch (o) {
    case 'PLAYER':
      return 'PLAYER';
    case 'TEAM':
    case 'MUTUAL': // mutual options are modelled as team options
      return type === 'ROOKIE_SCALE' ? 'ROOKIE_TEAM_OPTION' : 'TEAM';
    case 'ETO':
      return 'ETO';
    default:
      return 'NONE';
  }
}

export function buildContract(row: BbrefContractRow, ctx: ContractBuildContext): ContractBuildResult {
  const { lf, season } = ctx;
  const years = row.years.filter((y) => y.season >= season);

  if (row.kind === 'WAIVED') {
    return {
      kind: 'DEAD_MONEY',
      value: years.map((y) => ({ season: y.season, amount: y.amount, playerId: row.bbrefId })),
    };
  }

  const type = contractType(row);
  const quality: ImportedContract['quality'] = {};
  let salaryYears: BbrefSalaryYear[] = years;
  if (type === 'TWO_WAY' && salaryYears.length === 0) {
    salaryYears = [{ season, amount: lf.twoWaySalary, option: 'NONE', guarantee: 'FULL' }];
    quality.salary = 'DERIVED';
    quality.years = 'DERIVED';
  } else if (salaryYears.length === 0) {
    // BBRef lists the player without figures (e.g. a new deal not yet reported): assume a minimum,
    // pro-rated for a 10-day contract.
    const min = minSalary(ctx.yos, lf);
    const amount = type === 'TEN_DAY' ? Math.round((min * TEN_DAY_DAYS) / REGULAR_SEASON_DAYS) : min;
    salaryYears = [{ season, amount, option: 'NONE', guarantee: type === 'EXHIBIT_10' ? 'NONE' : 'FULL' }];
    quality.salary = 'DERIVED';
    quality.years = 'DERIVED';
  }

  const [mechanism, mq] = inferMechanism(row, type, salaryYears[0]!.amount, lf);
  quality.mechanism = mq;

  const cy: ContractYear[] = salaryYears.map((y) => {
    // Option decisions for the current season were due by June 29, so they are settled.
    const option = y.season === season ? 'NONE' : optionType(y.option, type);
    let guarantee: ContractYear['guarantee'];
    if (y.guarantee === 'FULL') guarantee = { type: 'FULL', amount: y.amount };
    else if (y.guarantee === 'NONE') guarantee = { type: 'NONE', amount: 0 };
    else {
      guarantee = { type: 'PARTIAL', amount: Math.round(y.amount * PARTIAL_GUARANTEE_ASSUMED) };
      quality.guarantee = 'DERIVED';
    }
    const out: ContractYear = { season: y.season, baseSalary: y.amount, guarantee, option, likelyBonus: 0, unlikelyBonus: 0 };
    return out;
  });

  // 1-year veteran minimum: BBRef reports the reimbursed cap hit (the 2-YOS minimum).
  const first = cy[0]!;
  if (type === 'MINIMUM' && cy.length === 1 && ctx.yos > 2 && first.baseSalary === minSalary(2, lf)) {
    first.reimbursedCapHit = first.baseSalary;
    first.baseSalary = minSalary(ctx.yos, lf);
    first.guarantee = { ...first.guarantee, amount: first.guarantee.type === 'FULL' ? first.baseSalary : first.guarantee.amount };
  }

  const value: ImportedContract = {
    contract: { id: `${row.bbrefId}-${ctx.teamId}-${cy[0]!.season}`, playerId: row.bbrefId, teamId: ctx.teamId, type, mechanism, years: cy },
    quality,
  };
  if (row.signed?.date) value.signedDate = row.signed.date;
  return { kind: 'CONTRACT', value };
}
