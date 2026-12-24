import type { Contract } from './types.js';
import type { LeagueFinancials } from './financials.js';
import { capHit } from './contracts.js';

export interface SignAndTradeInputs {
  signedAt: string;
  /** First permitted signing instant after the applicable Moratorium (VII 6(b)).
   * Authority must be gathered server-side; a caller assertion is not evidence. */
  signingOpensAt: string;
  regularSeasonStart: string;
  finishedPriorSeasonOnRoster: boolean;
  priorSalary: number;
  /** Actual Non-Bird first-year ceiling including any applicable QO/minimum rule. */
  nonBirdFirstYearLimit: number;
  signingTeamSalaryAfterSigning: number;
  fifthYearHigherMax: boolean;
}

function validUTC(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.replace('Z', '.000Z');
}

/** Article II 3(q); VII 8(e)(1),6(j)(5). Signing-team legality remains a prerequisite. */
export function signAndTradeOutgoing(c: Contract, input: SignAndTradeInputs, season: number, transactionAt: string | undefined, lf: LeagueFinancials): { outgoing: number } | { unavailable: string } {
  const invalid = (unavailable: string) => ({ unavailable });
  const signed = Date.parse(input.signedAt);
  const opens = Date.parse(input.signingOpensAt);
  const traded = transactionAt ? Date.parse(transactionAt) : NaN;
  const first = c.years[0];
  if (!validUTC(input.signedAt) || !validUTC(input.signingOpensAt) || !transactionAt || !validUTC(transactionAt) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.regularSeasonStart) || !Number.isFinite(Date.parse(input.regularSeasonStart)) ||
    new Date(input.regularSeasonStart).toISOString().slice(0,10) !== input.regularSeasonStart ||
    input.regularSeasonStart >= `${season+1}-07-01` ||
    input.signingOpensAt.slice(0,10) < `${season}-07-01` || input.signingOpensAt.slice(0,10) >= input.regularSeasonStart ||
    signed < opens || traded < signed || traded - signed > 48 * 60 * 60 * 1000 ||
    input.signedAt.slice(0,10) < `${season}-07-01` || input.signedAt.slice(0,10) >= input.regularSeasonStart) return invalid('Sign-and-trade requires execution before opening day and trade within 48 hours');
  if (!input.finishedPriorSeasonOnRoster || c.type !== 'SIGN_AND_TRADE' || c.years.length > 4 || c.years.filter(y => y.option === 'NONE').length < 3 ||
    !first || first.season !== season || first.guarantee.type !== 'FULL' || first.guarantee.amount !== first.baseSalary ||
    !['CAP_ROOM','FULL_BIRD','EARLY_BIRD','NON_BIRD'].includes(c.mechanism) ||
    c.years.some((y,i) => y.season !== season+i || y.likelyBonus !== 0 || y.unlikelyBonus !== 0 || y.reimbursedCapHit !== undefined ||
      !Number.isSafeInteger(y.baseSalary) || y.baseSalary <= 0 ||
      (i > 0 && (BigInt(y.baseSalary) > BigInt(c.years[i-1]!.baseSalary)
        ? BigInt(y.baseSalary) - BigInt(c.years[i-1]!.baseSalary)
        : BigInt(c.years[i-1]!.baseSalary) - BigInt(y.baseSalary)) * 20n > BigInt(first.baseSalary)))) return invalid('Unsupported sign-and-trade roster, term, protection, mechanism or salary terms');
  if (![input.priorSalary,input.nonBirdFirstYearLimit,input.signingTeamSalaryAfterSigning].every(n => Number.isFinite(n) && n >= 0)) return invalid('Missing sign-and-trade prior salary/Non-Bird/signing-team salary evidence');
  if (input.fifthYearHigherMax && first.baseSalary > lf.cap * .25) return invalid('Sign-and-trade fifth-year higher-max salary cannot exceed 25% of cap');
  const salary = capHit(c, season);
  const byc = (c.mechanism === 'FULL_BIRD' || c.mechanism === 'EARLY_BIRD') && input.signingTeamSalaryAfterSigning > lf.cap && salary > input.nonBirdFirstYearLimit;
  return { outgoing: byc ? Math.max(input.priorSalary, salary * .5) : salary };
}
