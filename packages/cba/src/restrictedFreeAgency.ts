import { isValidIsoDate } from '@nba/core';
import type { Contract, Violation } from './types.js';

export interface QualifyingOfferTerms { baseSalary: number; likelyBonus: number; unlikelyBonus: number }
export type QualifyingOfferAmountInput = {
  priorBase: number; priorLikely: number; priorUnlikely: number; starterCriteria: boolean;
} & ({ kind: 'STANDARD';
  /** Actual execution date controls the legacy 125% rule. Missing evidence returns null. */
  priorContractSignedOn?: string;
  /** @deprecated First salary season cannot establish when the contract was signed; ignored. */
  priorContractStartSeason?: number;
  minimum: number; yos: number; pick21QOAt100?: number } |
  { kind: 'ROOKIE_SCALE'; pick: number; increasePct: number; pick9QOAt120?: number; pick15QOAt120?: number });

export interface QualifyingOfferEvidence {
  playerId: string; teamId: string; season: number; tenderedOn: string;
  withdrawn: boolean; accepted: boolean; terms: QualifyingOfferTerms;
  knownDisability: boolean; teamConsentsToDisability: boolean;
  extendedOn?: string; acceptThrough?: string;
}

const money = (n: number) => Number.isFinite(n) && n >= 0;
const baseOnly = (baseSalary: number): QualifyingOfferTerms => ({ baseSalary, likelyBonus: 0, unlikelyBonus: 0 });

/** Article XI 1(e)(iv): the tender's prior-salary terms, before the July 1 minimum-plus amendment. */
export function standardQualifyingOfferPriorSalaryTerms(input: {
  priorBase: number; priorLikely: number; priorUnlikely: number; priorContractSignedOn?: string;
}): QualifyingOfferTerms | null {
  if (![input.priorBase, input.priorLikely, input.priorUnlikely].every(money) ||
    !input.priorContractSignedOn || !isValidIsoDate(input.priorContractSignedOn)) return null;
  const percent = input.priorContractSignedOn >= '2023-07-01' ? 135 : 125;
  // Integer-dollar inputs multiplied by a rational percentage preserve cents without decimal-multiplier noise.
  const terms = { baseSalary: input.priorBase * percent / 100, likelyBonus: input.priorLikely * percent / 100,
    unlikelyBonus: input.priorUnlikely * percent / 100 };
  return Object.values(terms).every(money) && Number.isFinite(terms.baseSalary + terms.likelyBonus + terms.unlikelyBonus) ? terms : null;
}

/** Article XI 1(e), especially (iv), printed pp.315-316:
 * https://imgix.cosmicjs.com/25da5eb0-15eb-11ee-b5b3-fbd321202bdf-Final-2023-League-Collective-Bargaining-Agreement-6-28-23.pdf
 * Source benchmarks are mandatory when the applicable branch needs them.
 * STANDARD requires the actual prior signature date; the first salary season is insufficient.
 * The minimum-plus amount is the amended amount applicable from the following July 1.
 * No Two-Way QO or maximum QO is inferred. Fractional arithmetic is retained, not presented as a published rounded table. */
export function qualifyingOfferAmount(input: QualifyingOfferAmountInput): QualifyingOfferTerms | null {
  if (![input.priorBase, input.priorLikely, input.priorUnlikely].every(money) || typeof input.starterCriteria !== 'boolean') return null;
  let terms: QualifyingOfferTerms;
  if (input.kind === 'ROOKIE_SCALE') {
    if (!Number.isInteger(input.pick) || input.pick < 1 || input.pick > 30 || !money(input.increasePct)) return null;
    const multiplier = 1 + input.increasePct;
    if (input.pick > 9 && input.starterCriteria) return money(input.pick9QOAt120 ?? NaN) ? baseOnly(input.pick9QOAt120!) : null;
    terms = { baseSalary: input.priorBase * multiplier, likelyBonus: input.priorLikely * multiplier, unlikelyBonus: input.priorUnlikely * multiplier };
  } else if (input.kind === 'STANDARD') {
    if (!Number.isInteger(input.yos) || input.yos < 0 || input.yos > 3 || !money(input.minimum) ||
      !input.priorContractSignedOn || !isValidIsoDate(input.priorContractSignedOn)) return null;
    const priorTerms = standardQualifyingOfferPriorSalaryTerms(input);
    if (!priorTerms) return null;
    terms = priorTerms;
  } else return null;
  if (!Object.values(terms).every(money) || !Number.isFinite(terms.baseSalary + terms.likelyBonus + terms.unlikelyBonus)) return null;
  const total = () => terms.baseSalary + terms.likelyBonus + terms.unlikelyBonus;
  if (input.kind === 'ROOKIE_SCALE' && input.pick <= 14 && !input.starterCriteria) {
    if (!money(input.pick15QOAt120 ?? NaN)) return null;
    if (total() > input.pick15QOAt120!) terms = baseOnly(input.pick15QOAt120!);
  }
  if (input.kind === 'STANDARD') {
    if (input.minimum + 200_000 > total()) terms = baseOnly(input.minimum + 200_000);
    if ((input.yos === 2 || input.yos === 3) && input.starterCriteria) {
      if (!money(input.pick21QOAt100 ?? NaN)) return null;
      if (input.pick21QOAt100! > total()) terms = baseOnly(input.pick21QOAt100!);
    }
  }
  return Object.values(terms).every(money) && Number.isFinite(total()) ? terms : null;
}

/** Article XI 4. Evidence attests timely tender after team season end (June 29 5pm ET),
 * unchanged permitted nonfinancial terms, eligibility and actual written extension delivery.
 * Civil dates are inclusive; intraday delivery/notice is a caller responsibility. */
export function qualifyingOfferAcceptanceViolations(contract: Contract, evidence: QualifyingOfferEvidence, date: string): Violation[] {
  const fail = (detail: string): Violation[] => [{ code: 'QUALIFYING_OFFER_INVALID', detail }];
  const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
  if (![date, evidence.tenderedOn, ...(evidence.extendedOn ? [evidence.extendedOn] : []), ...(evidence.acceptThrough ? [evidence.acceptThrough] : [])].every(validDate)) return fail('Invalid civil date');
  const year = evidence.season;
  const october1 = `${year}-10-01`;
  const march1 = `${year + 1}-03-01`;
  if (evidence.withdrawn || evidence.accepted || evidence.playerId !== contract.playerId || evidence.teamId !== contract.teamId ||
    evidence.tenderedOn > `${year}-06-29` || evidence.tenderedOn < `${year}-01-01` || date < evidence.tenderedOn) return fail('No available timely tender for this player/team');
  const deadline = evidence.acceptThrough ?? october1;
  if (deadline !== october1 && (!evidence.extendedOn || evidence.extendedOn >= october1 || evidence.extendedOn < evidence.tenderedOn || deadline < october1 || deadline > march1)) return fail('Missing timely written extension or acceptance beyond March 1');
  if (date > deadline || date > march1) return fail('Qualifying offer acceptance expired');
  if (evidence.knownDisability && !evidence.teamConsentsToDisability) return fail('Known disability needs disclosure and team consent');
  const y = contract.years[0];
  if (contract.type !== 'QUALIFYING_OFFER_ACCEPTED' || contract.mechanism !== 'NON_BIRD' || contract.years.length !== 1 || !y || y.season !== year || y.option !== 'NONE' ||
    y.guarantee.type !== 'FULL' || y.guarantee.amount !== y.baseSalary || y.reimbursedCapHit !== undefined ||
    !Object.values(evidence.terms).every(money) || y.baseSalary !== evidence.terms.baseSalary || y.likelyBonus !== evidence.terms.likelyBonus || y.unlikelyBonus !== evidence.terms.unlikelyBonus) return fail('Acceptance must preserve the actual one-year fully protected tender terms');
  return [];
}
