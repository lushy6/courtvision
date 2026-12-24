import { isValidIsoDate, type Dollars } from '@nba/core';
import type { AwardHistory, Evidence, ETDate, UtcInstant } from './awards.js';
import type { LeagueFinancials } from './financials.js';
import type { Contract, ContractYear, Violation } from './types.js';
import { easternDate, exactCalendarMonths, isCanonicalInstant } from './extensionDates.js';

export type BasisPoints = number;
export type ExistingOptionResolution =
  | { kind: 'NO_OPTION' }
  | {
      kind: 'EXERCISED' | 'DECLINED_WITH_EXTENSION';
      season: number;
      decidedAt: UtcInstant;
      ref: string;
    }
  | { kind: 'UNKNOWN'; reason: string };
export interface ContractHistory {
  originalExecutedOn: ETDate;
  originalTermSeasons: readonly number[];
  latestExtension: null | {
    executedOn: ETDate;
    termSeasons: readonly number[];
  };
  latestRenegotiation: null | {
    executedOn: ETDate;
    maxSalaryIncreaseBasisPoints: number;
  };
  etoExercised: boolean;
  optionResolution: ExistingOptionResolution;
  firstContractTeamId: string;
  firstContractSeason: number;
  movements: readonly {
    at: UtcInstant;
    season: number;
    fromTeamId: string;
    toTeamId: string;
    kind: 'TRADE' | 'WAIVER_CLAIM' | 'FREE_AGENT' | 'OTHER';
    /** Required only when the acquisition-year average branch is load-bearing. */
    estimatedAveragePlayerSalary?: Evidence<{ season: number; amount: Dollars }>;
  }[];
  completionBird: 'FULL_BIRD' | 'NOT_FULL_BIRD';
  isCurrentUnterminatedContract: boolean;
  priorSeasonOpeners: readonly { season: number; date: ETDate; ref: string }[];
}
export interface ExtensionPlayerEvidence {
  playerId: string;
  teamId: string;
  yosAtSigning: number;
  yosAtExtensionStart: Evidence<number>;
  contractHistory: Evidence<ContractHistory>;
  awardHistory: Evidence<AwardHistory>;
}
export interface ExtensionContext {
  executedAt: UtcInstant;
  executedOnET: ETDate;
  signingCapYear: number;
  sourceRuleVersion: 'NBA_CBA_2023';
  signingFinancials: Evidence<LeagueFinancials>;
  startYearFinancials?: Evidence<LeagueFinancials>;
  /** Applicable contract-scale cell, supplied by a trusted scale producer; never a later annual table. */
  applicableMinimumSalary?: Evidence<{
    contractFirstSeason: number;
    payableSeason: number;
    contractYear: number;
    yos: number;
    amount: Dollars;
    scaleRef: string;
  }>;
  estimatedAveragePlayerSalary: Evidence<{ season: number; amount: Dollars }>;
  windows: Evidence<{
    offseasonStartAt: UtcInstant;
    regularSeasonStartAt: UtcInstant;
    rookieExtensionOpenAt: UtcInstant;
    rookieExtensionCloseAt: UtcInstant;
    lastCompletedRegularSeason: number;
  }>;
  boundaryOverrides?: readonly {
    kind: 'ANNIVERSARY' | 'TRADE_SIX_MONTHS';
    basedOn: ETDate;
    eligibleOn: ETDate;
    sourceRef: string;
  }[];
  /**
   * Start-year replay only (additive, 1C4): the award window and instant used to resolve a rookie higher-max
   * contingency, e.g. at the rollover into the extension's first season. It never affects execution legality,
   * which keeps the execution windows and instant. Absent: the contingency uses the execution window/instant.
   */
  startYearAwardResolution?: Evidence<{ lastCompletedRegularSeason: number; asOf: UtcInstant }>;
}
export type PercentTerms =
  | { kind: 'DV_PERCENT'; basisPoints: BasisPoints }
  | {
      kind: 'ROOKIE_PERCENT';
      baseBasisPoints: 2500;
      higherBasisPoints: BasisPoints;
      qualification: 'ANY_HIGHER_MAX_CRITERION';
    };
export interface PercentageYear {
  season: number;
  relativeToFirstYearBasisPoints: number;
  option: 'NONE' | 'PLAYER' | 'TEAM';
  guarantee: 'FULL' | 'NONE';
}
export type ExtensionProposal = {
  playerId: string;
  teamId: string;
  currentContractId: string;
  firstSeason: number;
} & (
  | {
      firstYearTerms: { kind: 'FIXED'; amount: Dollars };
      years: readonly ContractYear[];
    }
  | { firstYearTerms: PercentTerms; percentageYears: readonly PercentageYear[] }
);
export type ExtensionViolationCode =
  | 'EXTENSION_IDENTITY'
  | 'EXTENSION_DATE'
  | 'EXTENSION_RULE_VERSION'
  | 'EXTENSION_HISTORY_EVIDENCE_REQUIRED'
  | 'EXTENSION_FINANCIALS_EVIDENCE_REQUIRED'
  | 'EXTENSION_AVERAGE_EVIDENCE_REQUIRED'
  | 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED'
  | 'EXTENSION_WINDOW_EVIDENCE_REQUIRED'
  | 'EXTENSION_CALENDAR_EVIDENCE_REQUIRED'
  | 'EXTENSION_OPENER_EVIDENCE_REQUIRED'
  | 'EXTENSION_BIRD'
  | 'EXTENSION_ETO'
  | 'EXTENSION_OPTION_EVIDENCE_REQUIRED'
  | 'EXTENSION_DECLINED_OPTION_TERM'
  | 'EXTENSION_COMPENSATION_UNSUPPORTED'
  | 'EXTENSION_INCENTIVES_PROHIBITED'
  | 'EXTENSION_INVALID_TERMS'
  | 'EXTENSION_TYPE'
  | 'EXTENSION_ANNIVERSARY'
  | 'EXTENSION_TERM'
  | 'EXTENSION_FIRST_YEAR_LIMIT'
  | 'EXTENSION_ANNUAL_CHANGE'
  | 'EXTENSION_OFFSEASON'
  | 'EXTENSION_RECENT_TRADE'
  | 'EXTENSION_RENEGOTIATION_UNSUPPORTED'
  | 'EXTENSION_DV_SERVICE'
  | 'EXTENSION_DV_TEAM_HISTORY'
  | 'EXTENSION_DV_PERCENTAGE'
  | 'EXTENSION_HIGHER_MAX_AWARDS'
  | 'EXTENSION_AWARD_EVIDENCE_REQUIRED'
  | 'EXTENSION_ROOKIE_WINDOW'
  | 'EXTENSION_ROOKIE_OPTION'
  | 'EXTENSION_ROOKIE_HIGHER_TERM'
  | 'EXTENSION_ROOKIE_PERCENTAGE';
export interface ExtensionViolation extends Violation {
  code: ExtensionViolationCode;
  kind: 'INVALID' | 'INELIGIBLE' | 'UNAVAILABLE';
  field?: string;
}
export interface ExtensionValidationResult {
  legal: boolean;
  violations: readonly ExtensionViolation[];
  derived: null | {
    originalLastSeason: number;
    countedExistingSeasons: readonly number[];
    extensionSeasons: readonly number[];
    totalSeasons: number;
    standardFirstYearLimitExact: number | null;
    higherMaxAwardIds: readonly string[];
    earliestExtensionOn: ETDate | null;
    tradeBlockedUntil: ETDate | null;
    startYearResolution: {
      season: number;
      state: 'PENDING_OFFICIAL_START_YEAR' | 'RESOLVED';
      basis: ExtensionProposal['firstYearTerms'];
      applicablePriorFinalSalary: Dollars;
      percentageYears?: readonly PercentageYear[];
      applicableMinimumSalary?: Dollars;
      applicableMaximumSalary?: Dollars;
      firstYearSalary?: Dollars;
    };
    poisonPill: null | {
      originalLastSeason: number;
      signedOn: ETDate;
      requiresStartYearResolution: boolean;
    };
  };
}
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const dollars = (n: number) => integer(n) && n > 0;
const consecutive = (seasons: readonly number[]) =>
  seasons.length > 0 && seasons.every((s, i) => integer(s) && (i === 0 || s === seasons[i - 1]! + 1));
const withinRatio = (amount: number, basis: number, numerator: number, denominator = 100) =>
  BigInt(amount) * BigInt(denominator) <= BigInt(basis) * BigInt(numerator);
const floorRatio = (amount: number, numerator: number, denominator: number) =>
  Number((BigInt(amount) * BigInt(numerator)) / BigInt(denominator));
type ExtensionKind = 'VETERAN' | 'DESIGNATED' | 'ROOKIE';
type AddViolation = (code: ExtensionViolationCode, detail: string, kind?: ExtensionViolation['kind']) => void;

function calendarBoundary(
  date: ETDate,
  months: number,
  kind: 'ANNIVERSARY' | 'TRADE_SIX_MONTHS',
  ctx: ExtensionContext,
  add: AddViolation,
): ETDate | null {
  const exact = exactCalendarMonths(date, months);
  if (exact) return exact;
  const overrides = ctx.boundaryOverrides?.filter((o) => o.kind === kind && o.basedOn === date) ?? [];
  if (overrides.length === 1) {
    const o = overrides[0]!;
    // An override may supply the missing target-day convention, not waive an entire waiting period.
    const index = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + months;
    const targetYear = Math.floor(index / 12),
      targetMonth = (index % 12) + 1;
    const nextIndex = index + 1;
    const nextFirst = `${String(Math.floor(nextIndex / 12)).padStart(4, '0')}-${String((nextIndex % 12) + 1).padStart(2, '0')}-01`;
    const targetPrefix = `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
    if (
      o.sourceRef.trim() &&
      isValidIsoDate(o.eligibleOn) &&
      (o.eligibleOn.startsWith(targetPrefix) || o.eligibleOn === nextFirst)
    )
      return o.eligibleOn;
  }
  add(
    'EXTENSION_CALENDAR_EVIDENCE_REQUIRED',
    `Need sourced ${months}-calendar-month boundary for ${date}`,
    'UNAVAILABLE',
  );
  return null;
}

function higherMaxAwards(
  player: ExtensionPlayerEvidence,
  ctx: ExtensionContext,
  add: AddViolation,
  window?: { last: number; asOf: UtcInstant },
): string[] {
  if (
    player.awardHistory.status === 'UNKNOWN' ||
    !player.awardHistory.ref.trim() ||
    ctx.windows.status === 'UNKNOWN'
  ) {
    add(
      'EXTENSION_AWARD_EVIDENCE_REQUIRED',
      'Complete authoritative award history or a proven qualifying award is required',
      'UNAVAILABLE',
    );
    return [];
  }
  const last = window?.last ?? ctx.windows.value.lastCompletedRegularSeason;
  const asOf = window?.asOf ?? ctx.executedAt;
  const history = player.awardHistory.value;
  const seen = new Set<string>();
  const awards = history.awards.filter((a) => {
    if (seen.has(a.id)) return false;
    seen.add(a.id);
    if (
      !a.id ||
      a.playerId !== player.playerId ||
      !a.sourceRef.trim() ||
      !isCanonicalInstant(a.awardedAt) ||
      a.awardedAt > asOf ||
      !integer(a.season) ||
      a.season < last - 2 ||
      a.season > last ||
      !['MVP', 'DPOY', 'ALL_NBA_1', 'ALL_NBA_2', 'ALL_NBA_3'].includes(a.type)
    )
      return false;
    // An authoritative awarded result already includes the official exception process.
    if (a.recognition === 'OFFICIAL_FINAL') return true;
    return (
      a.recognition === 'SIMULATED_FINAL' &&
      a.eligibility.kind === 'EVALUATED' &&
      a.eligibility.result.eligible &&
      a.eligibility.result.status === 'ELIGIBLE'
    );
  });
  const mvp = awards.find((a) => a.type === 'MVP');
  if (mvp) return [mvp.id];
  const other = awards.filter((a) => a.type !== 'MVP');
  const latest = other.find((a) => a.season === last);
  if (latest) return [latest.id];
  const seasons = [...new Set(other.map((a) => a.season))].sort((a, b) => b - a);
  if (seasons.length >= 2) return seasons.slice(0, 2).map((s) => other.find((a) => a.season === s)!.id);
  if ([last, last - 1, last - 2].some((s) => !history.completeSeasons.includes(s))) {
    add(
      'EXTENSION_AWARD_EVIDENCE_REQUIRED',
      'Missing award/no-award coverage in the three completed-season window',
      'UNAVAILABLE',
    );
  } else
    add(
      'EXTENSION_HIGHER_MAX_AWARDS',
      'No actual qualifying MVP, All-League or DPOY award criterion is established',
    );
  return [];
}

/** Pure execution validation. Sources: 2023 CBA II 7, VII 7/8 and IX 1/2;
 * docs/research/2026-11-12-phase8-cba-rulings.md records printed/PDF citations.
 * Does not activate future pay, consume payroll capacity or establish player willingness.
 */
function validateExtension(
  kind: ExtensionKind,
  current: Contract,
  proposal: ExtensionProposal,
  player: ExtensionPlayerEvidence,
  ctx: ExtensionContext,
): ExtensionValidationResult {
  const violations: ExtensionViolation[] = [];
  const add: AddViolation = (code, detail, violationKind = 'INELIGIBLE') => {
    violations.push({ code, detail, kind: violationKind });
  };
  const stop = (): ExtensionValidationResult => ({
    legal: false,
    violations,
    derived: null,
  });
  if (
    !current.id ||
    current.id !== proposal.currentContractId ||
    !player.playerId ||
    player.playerId !== current.playerId ||
    proposal.playerId !== current.playerId ||
    !player.teamId ||
    player.teamId !== current.teamId ||
    proposal.teamId !== current.teamId
  )
    add('EXTENSION_IDENTITY', 'Contract, player and team identities must match', 'INVALID');
  if (ctx.sourceRuleVersion !== 'NBA_CBA_2023')
    add('EXTENSION_RULE_VERSION', 'Unsupported CBA rule version', 'INVALID');
  if (
    !isValidIsoDate(ctx.executedOnET) ||
    easternDate(ctx.executedAt) !== ctx.executedOnET ||
    ctx.executedOnET < '2023-07-01' ||
    !integer(ctx.signingCapYear) ||
    ctx.signingCapYear !==
      Number(ctx.executedOnET.slice(0, 4)) - (ctx.executedOnET.slice(5, 7) < '07' ? 1 : 0)
  ) {
    add(
      'EXTENSION_DATE',
      'Canonical execution instant, Eastern date and July-to-June cap year must agree',
      'INVALID',
    );
    return stop();
  }
  if (!integer(player.yosAtSigning)) {
    add('EXTENSION_INVALID_TERMS', 'Years of service must be a nonnegative safe integer', 'INVALID');
    return stop();
  }
  if (player.contractHistory.status === 'UNKNOWN' || !player.contractHistory.ref.trim()) {
    add(
      'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
      'Complete executed contract/history evidence is required',
      'UNAVAILABLE',
    );
    return stop();
  }
  const h = player.contractHistory.value;
  if (
    !isValidIsoDate(h.originalExecutedOn) ||
    h.originalExecutedOn > ctx.executedOnET ||
    !consecutive(h.originalTermSeasons) ||
    !integer(h.firstContractSeason) ||
    !h.firstContractTeamId ||
    (h.latestExtension !== null &&
      (!isValidIsoDate(h.latestExtension.executedOn) ||
        h.latestExtension.executedOn > ctx.executedOnET ||
        !consecutive(h.latestExtension.termSeasons)))
  ) {
    add(
      'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
      'Contract execution dates and complete historical term are invalid',
      'UNAVAILABLE',
    );
    return stop();
  }
  if (!h.isCurrentUnterminatedContract)
    add(
      'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
      'The contract must be current and unterminated',
      'UNAVAILABLE',
    );
  if (h.completionBird !== 'FULL_BIRD')
    add('EXTENSION_BIRD', 'Qualifying Veteran status at original-term completion must be established');
  if (h.etoExercised) add('EXTENSION_ETO', 'An exercised ETO that shortens the contract bars extension');
  if (h.latestRenegotiation !== null)
    add(
      'EXTENSION_RENEGOTIATION_UNSUPPORTED',
      'Renegotiated contracts require additional sourced salary and anniversary evidence',
      'UNAVAILABLE',
    );
  const originalSeasons = h.latestExtension?.termSeasons ?? h.originalTermSeasons;
  if (
    !consecutive(current.years.map((y) => y.season)) ||
    current.years.some((y) => !originalSeasons.includes(y.season))
  ) {
    add(
      'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
      'Current salary years must be ordered within the complete executed term',
      'UNAVAILABLE',
    );
    return stop();
  }
  if (current.years[current.years.length - 1]!.season !== originalSeasons[originalSeasons.length - 1]) {
    add('EXTENSION_HISTORY_EVIDENCE_REQUIRED', 'Final original salary year is missing', 'UNAVAILABLE');
    return stop();
  }
  const missingBindingSeasons = originalSeasons.filter(
    (season) => season >= ctx.signingCapYear && !current.years.some((year) => year.season === season),
  );
  if (missingBindingSeasons.length > 0) {
    add(
      'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
      `Current salary evidence is missing binding original seasons: ${missingBindingSeasons.join(', ')}`,
      'UNAVAILABLE',
    );
    return stop();
  }
  // Check the executed term before a supported simultaneous final-option decline.
  // That amendment can remove the last counted season, but cannot revive an expired contract.
  if (!originalSeasons.some((season) => season >= ctx.signingCapYear)) {
    add(
      'EXTENSION_TERM',
      'The original contract has expired; no original seasons remain binding at execution. Use new-contract signing validation.',
    );
    return stop();
  }
  if (
    !['STANDARD', 'MINIMUM', 'VETERAN_EXTENSION', 'DVPE', 'ROOKIE_EXTENSION', 'ROOKIE_SCALE'].includes(
      current.type,
    ) ||
    (kind === 'ROOKIE' && current.type !== 'ROOKIE_SCALE') ||
    (kind !== 'ROOKIE' && current.type === 'ROOKIE_SCALE')
  )
    add('EXTENSION_TYPE', 'This validator does not cover the current contract type');
  const fixed = 'years' in proposal;
  const years = fixed ? proposal.years : proposal.percentageYears;
  if (
    !integer(proposal.firstSeason) ||
    !consecutive(years.map((y) => y.season)) ||
    years[0]?.season !== proposal.firstSeason
  ) {
    add('EXTENSION_INVALID_TERMS', 'Extension years must be consecutive and begin in firstSeason', 'INVALID');
    return stop();
  }
  if (
    (current.tradeKickerPct ?? 0) !== 0 ||
    current.years.some(
      (y) =>
        !dollars(y.baseSalary) ||
        !integer(y.guarantee.amount) ||
        y.guarantee.amount > y.baseSalary ||
        y.likelyBonus !== 0 ||
        y.unlikelyBonus !== 0 ||
        y.reimbursedCapHit !== undefined,
    )
  )
    add(
      'EXTENSION_COMPENSATION_UNSUPPORTED',
      'Original Regular Salary must be quantified bonus-free base pay; reimbursement, trade bonus and incentive allocations are unsupported',
      'UNAVAILABLE',
    );
  if (fixed) {
    if (
      !dollars(proposal.firstYearTerms.amount) ||
      proposal.firstYearTerms.amount !== proposal.years[0]!.baseSalary
    )
      add(
        'EXTENSION_INVALID_TERMS',
        'Fixed first salary must match the first contract year in positive integer dollars',
        'INVALID',
      );
    for (const y of proposal.years) {
      if (
        !dollars(y.baseSalary) ||
        !integer(y.guarantee.amount) ||
        y.guarantee.amount > y.baseSalary ||
        !['FULL', 'PARTIAL', 'NONE'].includes(y.guarantee.type) ||
        (y.guarantee.type === 'FULL' && y.guarantee.amount !== y.baseSalary) ||
        (y.guarantee.type === 'NONE' && y.guarantee.amount !== 0)
      )
        add(
          'EXTENSION_INVALID_TERMS',
          'Salary and guaranteed amounts must be coherent safe integer dollars',
          'INVALID',
        );
      if (y.likelyBonus !== 0 || y.unlikelyBonus !== 0 || y.reimbursedCapHit !== undefined)
        add(
          kind === 'DESIGNATED' ? 'EXTENSION_INCENTIVES_PROHIBITED' : 'EXTENSION_COMPENSATION_UNSUPPORTED',
          'Incentives/reimbursement are not supported for these extension terms',
          'UNAVAILABLE',
        );
    }
  } else if (
    proposal.percentageYears[0]!.relativeToFirstYearBasisPoints !== 10000 ||
    proposal.percentageYears.some(
      (y) => !dollars(y.relativeToFirstYearBasisPoints) || !['FULL', 'NONE'].includes(y.guarantee),
    )
  ) {
    add(
      'EXTENSION_INVALID_TERMS',
      'Percentage schedules require a 10000-basis-point first year and supported guarantees',
      'INVALID',
    );
  }
  const optionYears = years.filter((y) => y.option !== 'NONE');
  if (
    optionYears.length > 1 ||
    optionYears.some(
      (y) => !['PLAYER', 'TEAM'].includes(y.option) || y.season !== years[years.length - 1]!.season,
    )
  )
    add('EXTENSION_INVALID_TERMS', 'Only one final-year player/team option is supported', 'INVALID');
  // Stop before exact money arithmetic when malformed dollar values cannot safely become BigInt.
  if (
    violations.some(
      (v) =>
        v.code === 'EXTENSION_INVALID_TERMS' ||
        v.code === 'EXTENSION_COMPENSATION_UNSUPPORTED' ||
        v.code === 'EXTENSION_INCENTIVES_PROHIBITED',
    )
  )
    return stop();
  const final = current.years[current.years.length - 1]!;
  let effective = [...current.years];
  let declined = false;
  const option = h.optionResolution;
  if (final.option !== 'NONE') {
    if (
      option.kind === 'UNKNOWN' ||
      option.kind === 'NO_OPTION' ||
      option.season !== final.season ||
      !option.ref.trim() ||
      !isCanonicalInstant(option.decidedAt) ||
      option.decidedAt > ctx.executedAt
    ) {
      add(
        'EXTENSION_OPTION_EVIDENCE_REQUIRED',
        'Final original option requires a sourced exercise or simultaneous decline',
        'UNAVAILABLE',
      );
    } else if (option.kind === 'DECLINED_WITH_EXTENSION') {
      if (final.option === 'ROOKIE_TEAM_OPTION' || option.decidedAt !== ctx.executedAt)
        add(
          'EXTENSION_OPTION_EVIDENCE_REQUIRED',
          'Only a supported simultaneous nonrookie-option decline can shorten this term',
          'UNAVAILABLE',
        );
      effective = effective.slice(0, -1);
      declined = true;
    }
  } else if (option.kind !== 'NO_OPTION')
    add(
      'EXTENSION_OPTION_EVIDENCE_REQUIRED',
      'Option evidence does not match the original final year',
      'UNAVAILABLE',
    );
  if (effective.length === 0) {
    add('EXTENSION_TERM', 'No effective original salary term remains');
    return stop();
  }
  const last = effective[effective.length - 1]!;
  const existing = effective.filter((y) => y.season >= ctx.signingCapYear).map((y) => y.season);
  const total = existing.length + years.length;
  if (proposal.firstSeason !== last.season + 1 || proposal.firstSeason < ctx.signingCapYear)
    add(
      'EXTENSION_TERM',
      'New years must immediately follow the effective original term without overlap or gap',
    );
  if (declined && years.filter((y) => y.option === 'NONE').length < 2)
    add(
      'EXTENSION_DECLINED_OPTION_TERM',
      'Declining the original option requires at least two new nonoption seasons',
    );
  const firstValue = fixed
    ? proposal.years[0]!.baseSalary
    : proposal.percentageYears[0]!.relativeToFirstYearBasisPoints;
  const values = fixed
    ? proposal.years.map((y) => y.baseSalary)
    : proposal.percentageYears.map((y) => y.relativeToFirstYearBasisPoints);
  const steps = values.slice(1).map((n, i) => Math.abs(n - values[i]!));
  if (steps.some((step) => !withinRatio(step, firstValue, 8)))
    add('EXTENSION_ANNUAL_CHANGE', 'Annual changes cannot exceed 8% of the first extension year');
  let earliest: ETDate | null = null;
  if (kind !== 'ROOKIE') {
    if (originalSeasons.length < 3 || originalSeasons.length > 6)
      add('EXTENSION_TERM', 'Ordinary extendible terms contain three through six seasons including options');
    let basis = h.latestExtension?.executedOn ?? h.originalExecutedOn;
    if (h.latestExtension && basis.slice(5) >= '10-02') {
      const season = Number(basis.slice(0, 4));
      const openers = h.priorSeasonOpeners.filter(
        (o) => o.season === season && o.ref.trim() && isValidIsoDate(o.date),
      );
      if (openers.length !== 1)
        add(
          'EXTENSION_OPENER_EVIDENCE_REQUIRED',
          'A prior October extension needs its actual season opener to establish its anniversary',
          'UNAVAILABLE',
        );
      else if (basis < openers[0]!.date) basis = `${season}-10-01`;
    }
    earliest = calendarBoundary(
      basis,
      kind === 'DESIGNATED' || originalSeasons.length >= 5 ? 36 : 24,
      'ANNIVERSARY',
      ctx,
      add,
    );
    if (earliest && ctx.executedOnET < earliest)
      add('EXTENSION_ANNIVERSARY', `Earliest extension date is ${earliest}`);
  }
  const windows = ctx.windows.status === 'KNOWN' && ctx.windows.ref.trim() ? ctx.windows.value : null;
  if (
    !windows ||
    ![
      windows.offseasonStartAt,
      windows.regularSeasonStartAt,
      windows.rookieExtensionOpenAt,
      windows.rookieExtensionCloseAt,
    ].every(isCanonicalInstant) ||
    windows.offseasonStartAt >= windows.regularSeasonStartAt ||
    windows.rookieExtensionOpenAt > windows.rookieExtensionCloseAt ||
    !integer(windows.lastCompletedRegularSeason)
  ) {
    add(
      'EXTENSION_WINDOW_EVIDENCE_REQUIRED',
      'Official offseason and precise extension-window evidence is required',
      'UNAVAILABLE',
    );
    return stop();
  }
  const offseason =
    ctx.executedOnET.slice(5, 7) >= '07' &&
    ctx.executedAt >= windows.offseasonStartAt &&
    ctx.executedAt < windows.regularSeasonStartAt;
  if (
    (kind === 'DESIGNATED' ||
      (kind === 'VETERAN' && ctx.executedOnET < `${proposal.firstSeason - 1}-07-01`)) &&
    !offseason
  )
    add('EXTENSION_OFFSEASON', 'This extension can only be executed during the offseason');
  let firstLimit: number | null = null;
  if (kind === 'VETERAN') {
    if (!fixed)
      add(
        'EXTENSION_INVALID_TERMS',
        'Ordinary veteran extensions require fixed dollar terms in this supported subset',
        'INVALID',
      );
    if (total > 5)
      add('EXTENSION_TERM', 'Ordinary veteran extensions allow at most five seasons from execution');
    const average = ctx.estimatedAveragePlayerSalary;
    if (
      average.status === 'UNKNOWN' ||
      !average.ref.trim() ||
      average.value.season !== ctx.signingCapYear ||
      !dollars(average.value.amount)
    )
      add(
        'EXTENSION_AVERAGE_EVIDENCE_REQUIRED',
        'The league estimated average for the signing cap year is required',
        'UNAVAILABLE',
      );
    else {
      const basis = Math.max(last.baseSalary, average.value.amount);
      firstLimit = (basis * 140) / 100;
      if (fixed && !withinRatio(firstValue, basis, 140))
        add(
          'EXTENSION_FIRST_YEAR_LIMIT',
          'First-year Regular Salary exceeds the exact 140% extension ceiling',
        );
    }
  }
  let awardIds: string[] = [];
  if (kind === 'DESIGNATED') {
    if (![7, 8].includes(player.yosAtSigning))
      add('EXTENSION_DV_SERVICE', 'Designated veteran signing requires seven or eight years of service');
    if (existing.length < 1 || existing.length > 2 || total !== 6)
      add(
        'EXTENSION_TERM',
        'Designated veteran terms require one or two existing seasons and exactly six total',
      );
    if (
      fixed ||
      proposal.firstYearTerms.kind !== 'DV_PERCENT' ||
      !integer(proposal.firstYearTerms.basisPoints) ||
      proposal.firstYearTerms.basisPoints < 3000 ||
      proposal.firstYearTerms.basisPoints > 3500
    )
      add(
        'EXTENSION_DV_PERCENTAGE',
        'Designated veteran pay must agree to 30 through 35 percent of the extension start cap',
      );
    let team = h.firstContractTeamId;
    let prior = '';
    let valid = true;
    for (const movement of h.movements) {
      if (
        !isCanonicalInstant(movement.at) ||
        movement.at > ctx.executedAt ||
        movement.at < prior ||
        movement.fromTeamId !== team ||
        !movement.toTeamId ||
        movement.season !==
          Number((easternDate(movement.at) ?? '0000-00').slice(0, 4)) -
            ((easternDate(movement.at) ?? '0000-00').slice(5, 7) < '07' ? 1 : 0) ||
        movement.kind !== 'TRADE' ||
        movement.season < h.firstContractSeason ||
        movement.season >= h.firstContractSeason + 4
      )
        valid = false;
      team = movement.toTeamId;
      prior = movement.at;
    }
    if (!valid || team !== player.teamId)
      add(
        'EXTENSION_DV_TEAM_HISTORY',
        'Complete team history must retain the first-contract team or only first-four-contract-cap-year trades',
      );
    awardIds = higherMaxAwards(player, ctx, add);
  }
  if (kind === 'ROOKIE') {
    if (
      h.originalTermSeasons.length !== 4 ||
      h.latestExtension !== null ||
      last.season !== h.originalTermSeasons[3] ||
      ctx.signingCapYear !== last.season ||
      final.option !== 'ROOKIE_TEAM_OPTION' ||
      option.kind !== 'EXERCISED' ||
      option.season !== last.season
    )
      add(
        'EXTENSION_ROOKIE_OPTION',
        'Initial four-season Rookie Scale Contract must enter its exercised fourth option year',
      );
    if (ctx.executedAt < windows.rookieExtensionOpenAt || ctx.executedAt > windows.rookieExtensionCloseAt)
      add(
        'EXTENSION_ROOKIE_WINDOW',
        'Execution must be within the official 12:01pm ET opening and 6pm ET closing instants',
      );
    if (years.length > 5 || total > 6)
      add('EXTENSION_TERM', 'Rookie extensions allow one through five new seasons and at most six total');
    if (!fixed) {
      const terms = proposal.firstYearTerms;
      if (
        terms.kind !== 'ROOKIE_PERCENT' ||
        terms.baseBasisPoints !== 2500 ||
        !integer(terms.higherBasisPoints) ||
        terms.higherBasisPoints < 2500 ||
        terms.higherBasisPoints > 3000 ||
        terms.qualification !== 'ANY_HIGHER_MAX_CRITERION'
      )
        add(
          'EXTENSION_ROOKIE_PERCENTAGE',
          'Supported rookie clause is 25% with one conditional higher-max branch up to 30%',
        );
      else if (terms.higherBasisPoints > 2500 && years.filter((y) => y.option === 'NONE').length < 4)
        add(
          'EXTENSION_ROOKIE_HIGHER_TERM',
          'A higher-than-25% rookie clause requires at least four new nonoption seasons',
        );
    }
  }
  // Extend-and-trade envelope is separately evaluated in both directions; term alone can exceed it.
  const post2024 = ctx.executedOnET >= '2024-07-01';
  const safeTotal = post2024 ? 4 : 3;
  const average = ctx.estimatedAveragePlayerSalary;
  const safeBasis = post2024
    ? average.status === 'KNOWN' &&
      average.ref.trim() &&
      average.value.season === ctx.signingCapYear &&
      dollars(average.value.amount)
      ? Math.max(last.baseSalary, average.value.amount)
      : null
    : last.baseSalary;
  const safe =
    kind === 'VETERAN' &&
    fixed &&
    total <= safeTotal &&
    steps.every((step) => withinRatio(step, firstValue, 5)) &&
    safeBasis !== null &&
    withinRatio(firstValue, safeBasis, post2024 ? 120 : 105);
  let tradeBlocked: ETDate | null = null;
  if (kind !== 'ROOKIE') {
    if (kind === 'DESIGNATED') tradeBlocked = calendarBoundary(ctx.executedOnET, 12, 'ANNIVERSARY', ctx, add);
    else if (!safe) tradeBlocked = calendarBoundary(ctx.executedOnET, 6, 'TRADE_SIX_MONTHS', ctx, add);
    for (const movement of h.movements) {
      if (!isCanonicalInstant(movement.at) || movement.at > ctx.executedAt || !integer(movement.season)) {
        add(
          'EXTENSION_HISTORY_EVIDENCE_REQUIRED',
          'Movement history contains invalid or future events',
          'UNAVAILABLE',
        );
        continue;
      }
      if (movement.kind !== 'TRADE' || movement.toTeamId !== player.teamId) continue;
      const date = easternDate(movement.at);
      if (!date) {
        add('EXTENSION_HISTORY_EVIDENCE_REQUIRED', 'Trade acquisition date is unavailable', 'UNAVAILABLE');
        continue;
      }
      const release = calendarBoundary(date, 6, 'TRADE_SIX_MONTHS', ctx, add);
      if (!release || ctx.executedOnET >= release) continue;
      const acquisitionPost2024 = date >= '2024-07-01';
      const tradeCapYear = Number(date.slice(0, 4)) - (date.slice(5, 7) < '07' ? 1 : 0);
      let tradeBasis = last.baseSalary;
      const suppliedAverage =
        movement.estimatedAveragePlayerSalary ??
        (tradeCapYear === ctx.signingCapYear ? ctx.estimatedAveragePlayerSalary : undefined);
      const withinOtherLimits =
        kind === 'VETERAN' &&
        fixed &&
        total <= (acquisitionPost2024 ? 4 : 3) &&
        steps.every((step) => withinRatio(step, firstValue, 5));
      if (withinOtherLimits && acquisitionPost2024 && !withinRatio(firstValue, last.baseSalary, 120)) {
        if (
          suppliedAverage?.status !== 'KNOWN' ||
          !suppliedAverage.ref.trim() ||
          suppliedAverage.value.season !== tradeCapYear ||
          !dollars(suppliedAverage.value.amount)
        ) {
          add(
            'EXTENSION_AVERAGE_EVIDENCE_REQUIRED',
            `Acquisition-year ${tradeCapYear} estimated average is required for the trade-safe salary branch`,
            'UNAVAILABLE',
          );
          continue;
        }
        tradeBasis = Math.max(last.baseSalary, suppliedAverage.value.amount);
      }
      const acquisitionSafe =
        withinOtherLimits && withinRatio(firstValue, tradeBasis, acquisitionPost2024 ? 120 : 105);
      if (!acquisitionSafe)
        add(
          'EXTENSION_RECENT_TRADE',
          `Beyond-acquisition-envelope extension cannot execute before ${release}`,
        );
    }
  }
  const resolution: NonNullable<ExtensionValidationResult['derived']>['startYearResolution'] = {
    season: proposal.firstSeason,
    state: 'PENDING_OFFICIAL_START_YEAR',
    basis: { ...proposal.firstYearTerms },
    applicablePriorFinalSalary: last.baseSalary,
  };
  if (!fixed)
    resolution.percentageYears = proposal.percentageYears.map((y) => ({
      ...y,
    }));
  const signing = ctx.signingFinancials;
  if (
    signing.status === 'UNKNOWN' ||
    !signing.ref.trim() ||
    signing.value.season !== ctx.signingCapYear ||
    !dollars(signing.value.cap) ||
    signing.value.isProjection
  )
    add(
      'EXTENSION_FINANCIALS_EVIDENCE_REQUIRED',
      'Official signing-year financial evidence is required',
      'UNAVAILABLE',
    );
  const start =
    ctx.startYearFinancials ??
    (proposal.firstSeason === ctx.signingCapYear ? ctx.signingFinancials : undefined);
  if (
    start?.status === 'KNOWN' &&
    (!start.ref.trim() || start.value.season !== proposal.firstSeason || !dollars(start.value.cap))
  )
    add(
      'EXTENSION_START_YEAR_EVIDENCE_REQUIRED',
      'Start-year financial evidence must match the extension first season',
      'UNAVAILABLE',
    );
  else if (start?.status === 'KNOWN' && !start.value.isProjection) {
    if (
      player.yosAtExtensionStart.status === 'UNKNOWN' ||
      !player.yosAtExtensionStart.ref.trim() ||
      !integer(player.yosAtExtensionStart.value)
    )
      add(
        'EXTENSION_START_YEAR_EVIDENCE_REQUIRED',
        'Official start-year salary bounds need sourced start-year service',
        'UNAVAILABLE',
      );
    else {
      const financials = start.value,
        yos = player.yosAtExtensionStart.value;
      const tier =
        yos >= 10
          ? financials.maxSalary.yos10plus
          : yos >= 7
            ? financials.maxSalary.yos7to9
            : financials.maxSalary.yos0to6;
      const minimumEvidence = ctx.applicableMinimumSalary;
      const minimumCell =
        minimumEvidence?.status === 'KNOWN' && minimumEvidence.ref.trim() ? minimumEvidence.value : null;
      // An extension amends the existing Contract (I(z)); II6(a) retains its applicable scale.
      // A later annual financial table cannot establish this original-contract matrix cell.
      const minimum =
        minimumCell &&
        minimumCell.contractFirstSeason === h.originalTermSeasons[0] &&
        minimumCell.payableSeason === proposal.firstSeason &&
        minimumCell.yos === yos &&
        integer(minimumCell.contractYear) &&
        minimumCell.contractYear === proposal.firstSeason - minimumCell.contractFirstSeason + 1 &&
        minimumCell.scaleRef.trim() &&
        dollars(minimumCell.amount)
          ? minimumCell.amount
          : null;
      const contingent =
        !fixed &&
        proposal.firstYearTerms.kind === 'ROOKIE_PERCENT' &&
        proposal.firstYearTerms.higherBasisPoints > proposal.firstYearTerms.baseBasisPoints;
      // The award contingency window: the supplied start-year resolution evidence, else the execution
      // window and instant (unchanged behaviour). Malformed supplied evidence never falls back silently.
      let awardWindow: { last: number; asOf: UtcInstant } | null = {
        last: windows.lastCompletedRegularSeason,
        asOf: ctx.executedAt,
      };
      const resolutionEvidence = ctx.startYearAwardResolution;
      if (contingent && resolutionEvidence !== undefined) {
        if (
          resolutionEvidence.status === 'KNOWN' &&
          resolutionEvidence.ref.trim() &&
          integer(resolutionEvidence.value.lastCompletedRegularSeason) &&
          isCanonicalInstant(resolutionEvidence.value.asOf) &&
          resolutionEvidence.value.asOf >= ctx.executedAt
        )
          awardWindow = {
            last: resolutionEvidence.value.lastCompletedRegularSeason,
            asOf: resolutionEvidence.value.asOf,
          };
        else {
          add(
            'EXTENSION_AWARD_EVIDENCE_REQUIRED',
            'Start-year award resolution needs a sourced completed-season window and a canonical instant at or after execution',
            'UNAVAILABLE',
          );
          awardWindow = null;
        }
      }
      if (!dollars(tier) || minimum === null)
        add(
          'EXTENSION_START_YEAR_EVIDENCE_REQUIRED',
          'Resolution requires an official start-year maximum and authoritative applicable minimum evidence matching original contract first season, payable season, contract year and sourced YOS',
          'UNAVAILABLE',
        );
      else if (contingent && (awardWindow === null || awardWindow.last !== proposal.firstSeason - 1)) {
        // Cap publication alone does not settle a still-future award contingency.
      } else {
        resolution.state = 'RESOLVED';
        let maximum = Math.max(
          kind === 'ROOKIE' ? financials.maxSalary.yos0to6 : tier,
          floorRatio(last.baseSalary, 105, 100),
        );
        if (fixed) {
          // Fixed rookie terms use the ordinary maximum and its automatic reduction.
          // A lower official cap does not turn them into a request for a higher-max clause.
          resolution.firstYearSalary = Math.min(firstValue, maximum);
        } else {
          const terms = proposal.firstYearTerms;
          let bp = terms.kind === 'DV_PERCENT' ? terms.basisPoints : terms.baseBasisPoints;
          if (terms.kind === 'ROOKIE_PERCENT' && terms.higherBasisPoints > terms.baseBasisPoints) {
            const localViolations: ExtensionViolation[] = [];
            const found = higherMaxAwards(
              player,
              ctx,
              (code, detail, violationKind = 'INELIGIBLE') =>
                localViolations.push({ code, detail, kind: violationKind }),
              awardWindow!,
            );
            if (localViolations.some((v) => v.kind === 'UNAVAILABLE')) {
              violations.push(...localViolations);
              resolution.state = 'PENDING_OFFICIAL_START_YEAR';
            } else if (found.length) {
              awardIds = found;
              bp = terms.higherBasisPoints;
            }
          }
          maximum = Math.max(
            floorRatio(
              financials.cap,
              kind === 'DESIGNATED' ? 3500 : awardIds.length > 0 ? 3000 : 2500,
              10000,
            ),
            floorRatio(last.baseSalary, 105, 100),
          );
          if (resolution.state === 'RESOLVED')
            resolution.firstYearSalary = Math.min(floorRatio(financials.cap, bp, 10000), maximum);
        }
        resolution.applicableMaximumSalary = maximum;
        if (minimum > maximum) {
          add(
            'EXTENSION_START_YEAR_EVIDENCE_REQUIRED',
            'Official applicable minimum exceeds the applicable maximum; salary evidence must be reconciled',
            'UNAVAILABLE',
          );
          resolution.state = 'PENDING_OFFICIAL_START_YEAR';
          delete resolution.firstYearSalary;
        } else {
          resolution.applicableMinimumSalary = minimum;
          // Article II 6(d) automatically amends upcoming-season pay to its applicable floor.
          if (resolution.state === 'RESOLVED')
            resolution.firstYearSalary = Math.max(minimum, resolution.firstYearSalary!);
        }
      }
    }
  }
  return {
    legal: violations.length === 0,
    violations,
    derived: {
      originalLastSeason: last.season,
      countedExistingSeasons: existing,
      extensionSeasons: years.map((y) => y.season),
      totalSeasons: total,
      standardFirstYearLimitExact: firstLimit,
      higherMaxAwardIds: awardIds,
      earliestExtensionOn: earliest,
      tradeBlockedUntil: tradeBlocked,
      startYearResolution: resolution,
      poisonPill:
        kind === 'ROOKIE'
          ? {
              originalLastSeason: last.season,
              signedOn: ctx.executedOnET,
              requiresStartYearResolution: !fixed,
            }
          : null,
    },
  };
}

export function validateVeteranExtension(
  current: Contract,
  proposal: ExtensionProposal,
  player: ExtensionPlayerEvidence,
  ctx: ExtensionContext,
): ExtensionValidationResult {
  return validateExtension('VETERAN', current, proposal, player, ctx);
}
export function validateDesignatedVeteranExtension(
  current: Contract,
  proposal: ExtensionProposal,
  player: ExtensionPlayerEvidence,
  ctx: ExtensionContext,
): ExtensionValidationResult {
  return validateExtension('DESIGNATED', current, proposal, player, ctx);
}
export function validateRookieScaleExtension(
  current: Contract,
  proposal: ExtensionProposal,
  player: ExtensionPlayerEvidence,
  ctx: ExtensionContext,
): ExtensionValidationResult {
  return validateExtension('ROOKIE', current, proposal, player, ctx);
}
