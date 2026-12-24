import type { Dollars, IsoDate } from '@nba/core';
import { birdMaxFirstYear } from './birdRights.js';
import { isActionAllowed, phaseAt, phaseInfo, type CalendarAction, type LeagueCalendar } from './calendar.js';
import { capHit, validateContractStructure } from './contracts.js';
import { availableSigningExceptions, exceptionRules, type SigningExceptionType } from './exceptions.js';
import { proratedExceptionRemaining } from './exceptionProration.js';
import type { LeagueFinancials } from './financials.js';
import { hardCapLine, stricterHardCap } from './hardCap.js';
import { minSalary, datedMinimumSalary } from './minimums.js';
import { rosterLimitsOn } from './roster.js';
import { qualifyingOfferAcceptanceViolations, type QualifyingOfferEvidence } from './restrictedFreeAgency.js';
import { teamSalary, type TeamBooks } from './teamSalary.js';
import type { BirdRightsLevel, Contract, HardCapLevel, SigningMechanism, Violation } from './types.js';

/**
 * Signing validation v1 (spec §4.4 `validateSigning`; docs/research/02 §1–3, §5).
 * Pure: proposed contract + team/player state in, every violation out. Side effects
 * (exception usage, hard cap, room-team flag) are reported, not applied.
 */

export interface SigningPlayer {
  playerId: string;
  yos: number;
  /** Salary in the final season of the player's previous contract. */
  priorSalary?: Dollars;
  /** Bird rights the signing team holds for this player. */
  birdRights: BirdRightsLevel;
  /** Pre-waiver salary if the player was waived during this regular season (buyout rule). */
  waivedThisSeasonSalary?: Dollars | null;
}

export interface SigningTeamState {
  teamId: string;
  books: TeamBooks;
  hardCap: HardCapLevel;
  usedCapRoom: boolean;
  /** A signed CAP_ROOM offer sheet must remain fundable until the matching decision.
   * Its salary is already included in books.capHolds; exceptions cannot spend that room. */
  capRoomOfferSheetPending?: boolean;
  /** Preserve the selected NT-MLE funding of an outstanding binding sheet. */
  ntMleOfferSheetPending?: boolean;
  baeUsedLastSeason: boolean;
  /** Amount of each splittable exception already used this season. */
  exceptionUsed: Partial<Record<SigningExceptionType, Dollars>>;
  /** Actual unused amounts as of January 10; needed for use after the trade deadline. */
  exceptionUnusedOnJan10?: Partial<Record<SigningExceptionType, Dollars>>;
  secondRound?: SecondRoundSigningInputs;
  dpe?: DisabledPlayerGrant;
  qualifyingOffer?: QualifyingOfferEvidence;
}

/** Article VII 6(k): source values from the signing-year Minimum Annual Scale, not future cap projections. */
export interface SecondRoundSigningInputs {
  playerId: string;
  teamId: string;
  season: number;
  /** Applicable minimum for each contract year in that scale (including the option). */
  minimums: readonly Dollars[];
  firstYearCeiling: Dollars;
  /** Year 2 column for 2 YOS, only used for a four-year contract. */
  secondYearCeiling: Dollars;
}

/** An actual league grant; injury/return/trade eligibility is established by the caller. */
export interface DisabledPlayerGrant {
  id: string;
  teamId: string;
  season: number;
  grantedOn: IsoDate;
  disabledSalary: Dollars;
  used: boolean;
  extinguished: boolean;
}

export interface SigningContext {
  date: IsoDate;
  season: number;
  lf: LeagueFinancials;
  calendar: LeagueCalendar;
  /** League average salary (input, not published ahead of time). */
  avgSalary: Dollars;
  /** Opt-in for actual rest-of-season pay; older annual-priced callers retain their basis. */
  minimumSalaryBasis?: 'REMAINING_SEASON';
  /** Actual final team game (including postseason), for date-aware roster limits. */
  teamSeasonEnd?: IsoDate;
}

export type SigningViolationCode =
  | 'SIGNING_WINDOW_CLOSED'
  | 'WRONG_START_SEASON'
  | 'BELOW_MINIMUM'
  | 'NO_CAP_ROOM'
  | 'NO_BIRD_RIGHTS'
  | 'ABOVE_BIRD_LIMIT'
  | 'EXCEPTION_UNAVAILABLE'
  | 'EXCEEDS_EXCEPTION'
  | 'HARD_CAP_EXCEEDED'
  | 'APRON1_BUYOUT_RESTRICTION'
  | 'WAIVED_SALARY_EVIDENCE_MISSING'
  | 'ROSTER_OVER_MAX'
  | 'TWO_WAY_SLOTS_FULL'
  | 'UNSUPPORTED_MECHANISM';

export interface SigningValidationResult {
  legal: boolean;
  /** Signing-level codes plus structural codes from `validateContractStructure`. */
  violations: Violation[];
  preSalary: Dollars;
  postSalary: Dollars;
  hardCapAfter: HardCapLevel;
  exceptionUsed?: { type: SigningExceptionType; amount: Dollars };
  /** The team becomes a room team (Room MLE only) for the rest of the season. */
  usesCapRoom: boolean;
}

const BIRD_RANK: Record<BirdRightsLevel, number> = { NONE: 0, NON_BIRD: 1, EARLY_BIRD: 2, FULL_BIRD: 3 };
const EXCEPTION_MECHANISMS: ReadonlySet<SigningMechanism> = new Set(['NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE', 'MINIMUM']);

function calendarAction(c: Contract): CalendarAction {
  if (c.type === 'TEN_DAY' || c.type === 'HARDSHIP_TEN_DAY') return 'SIGN_TEN_DAY';
  switch (c.mechanism) {
    case 'TWO_WAY_SLOT':
      return 'SIGN_TWO_WAY';
    case 'MINIMUM':
      return 'SIGN_MINIMUM';
    case 'ROOKIE_EXCEPTION':
      return 'SIGN_ROOKIE_SCALE';
    default:
      return 'SIGN_FREE_AGENT';
  }
}

export function validateSigning(
  contract: Contract,
  player: SigningPlayer,
  team: SigningTeamState,
  ctx: SigningContext,
): SigningValidationResult {
  return validateSigningInternal(contract, player, team, ctx);
}

function validateSigningInternal(
  contract: Contract, player: SigningPlayer, team: SigningTeamState, ctx: SigningContext,
  matching: { arenasSchedule?: boolean; lowServiceMatch?: boolean } = {},
): SigningValidationResult {
  const { lf, season } = ctx;
  const V: Violation[] = [];
  const push = (code: SigningViolationCode, detail: string) => V.push({ code, detail });

  const info = phaseInfo(phaseAt(ctx.calendar, ctx.date));
  const offseason = info.capHoldsApply;
  const isTwoWay = contract.type === 'TWO_WAY';
  const y1 = contract.years[0]?.baseSalary ?? 0;

  if (!isActionAllowed(ctx.calendar, calendarAction(contract), ctx.date)) {
    push('SIGNING_WINDOW_CLOSED', `${calendarAction(contract)} is not allowed on ${ctx.date}`);
  }
  if (contract.years[0] && contract.years[0].season !== season) {
    push('WRONG_START_SEASON', `Contract starts in ${contract.years[0].season}, signing season is ${season}`);
  }
  const structCtx = player.priorSalary === undefined ? { yos: player.yos, lf } : { yos: player.yos, lf, priorSalary: player.priorSalary };
  V.push(...validateContractStructure(contract, structCtx).filter(v => !((contract.mechanism === 'SECOND_ROUND_EXCEPTION' || matching.arenasSchedule) && v.code === 'RAISE_TOO_LARGE')));
  const datedMinimum = ctx.minimumSalaryBasis === 'REMAINING_SEASON' ? datedMinimumSalary(player.yos, lf, ctx.calendar, ctx.date) : undefined;
  const minimum = datedMinimum?.salary ?? minSalary(player.yos, lf);
  if (!isTwoWay && datedMinimum?.remainingDays === 0) push('SIGNING_WINDOW_CLOSED', 'A rest-of-season agreement requires remaining regular-season days.');
  if (!isTwoWay && y1 < minimum) {
    push('BELOW_MINIMUM', `Year-1 salary ${y1} is below the ${player.yos}-YOS minimum ${minimum}`);
  }

  // Team salary before, and after: the new contract replaces the player's own cap hold.
  const preSalary = teamSalary(team.books, season, lf, { offseason });
  const booksWithoutHold: TeamBooks = {
    ...team.books,
    capHolds: team.books.capHolds.filter((h) => h.playerId !== player.playerId),
  };
  const baseSalary = teamSalary(booksWithoutHold, season, lf, { offseason });
  const deferredSecond = contract.mechanism === 'SECOND_ROUND_EXCEPTION' && ctx.date >= `${season}-07-01` && ctx.date <= `${season}-07-30`;
  const postSalary = teamSalary(
    { ...booksWithoutHold, contracts: deferredSecond ? booksWithoutHold.contracts : [...booksWithoutHold.contracts, contract] },
    season,
    lf,
    { offseason },
  );

  // Article XI 5(b): counting the reservation as a hold is insufficient for exception
  // signings, which can otherwise cross the cap and strand the binding sheet.
  // The caller excludes a sheet's own reservation when validating its fulfillment.
  if (team.capRoomOfferSheetPending && postSalary > lf.cap) {
    push('NO_CAP_ROOM', 'Cap room reserved for a signed offer sheet must remain available until the matching decision.');
  }

  let hardCapAfter = team.hardCap;
  let exceptionUsed: SigningValidationResult['exceptionUsed'];
  const m = contract.mechanism;

  if (contract.type === 'QUALIFYING_OFFER_ACCEPTED') {
    if (!team.qualifyingOffer) push('EXCEPTION_UNAVAILABLE', 'QO acceptance requires the actual available tender');
    else V.push(...qualifyingOfferAcceptanceViolations(contract, team.qualifyingOffer, ctx.date));
  } else if (m === 'CAP_ROOM') {
    if (team.ntMleOfferSheetPending) push('EXCEPTION_UNAVAILABLE', 'Cap room use would invalidate NT-MLE funding reserved for a signed offer sheet.');
    if (postSalary > lf.cap) push('NO_CAP_ROOM', `Team salary would be ${postSalary}, above the cap of ${lf.cap}`);
  } else if (m === 'FULL_BIRD' || m === 'EARLY_BIRD' || m === 'NON_BIRD') {
    if (BIRD_RANK[player.birdRights] < BIRD_RANK[m]) {
      push('NO_BIRD_RIGHTS', `Team holds ${player.birdRights} rights; ${m} required`);
    } else if (player.priorSalary === undefined) {
      push('NO_BIRD_RIGHTS', 'Bird signings need the prior salary');
    } else {
      const limit = birdMaxFirstYear(m, { priorSalary: player.priorSalary, yos: player.yos, avgSalary: ctx.avgSalary, lf });
      // Article XI 5(d) as given by the user (secondary-sourced, user-approved 2026-11-07; no
      // official text verified): a prior team holding any Bird level may match a one/two-YOS
      // sheet above its ordinary Bird limit (the sheet's year one is itself capped at the NT-MLE).
      // Applicable hard caps still apply below. Previously only a two-YOS Early Bird match was exempt.
      if (y1 > limit && !(matching.lowServiceMatch && y1 <= lf.ntMLE)) push('ABOVE_BIRD_LIMIT', `${m} allows at most ${limit} in year 1 (offered ${y1})`);
    }
  } else if (EXCEPTION_MECHANISMS.has(m)) {
    const type = m as SigningExceptionType;
    const available = availableSigningExceptions(baseSalary, lf, {
      usedCapRoom: team.usedCapRoom,
      baeUsedLastSeason: team.baeUsedLastSeason,
      hardCap: team.hardCap,
    }).find((e) => e.type === type);
    if (!available) {
      push('EXCEPTION_UNAVAILABLE', `${type} is not available at team salary ${baseSalary}`);
    } else if (type === 'MINIMUM') {
      const min = minimum;
      if (y1 > min) push('EXCEEDS_EXCEPTION', `The minimum exception pays ${min} (offered ${y1})`);
    } else {
      const unused = team.exceptionUnusedOnJan10?.[type];
      const remaining = proratedExceptionRemaining(type, lf, { calendar: ctx.calendar, date: ctx.date, used: team.exceptionUsed[type] ?? 0,
        ...(unused === undefined ? {} : { unusedOnJan10: unused }) });
      if (remaining === null) push('EXCEPTION_UNAVAILABLE', `${type} needs the actual unused January 10 balance after the trade deadline`);
      else {
        const usable = Math.min(available.usableAmount, remaining);
        if (y1 > usable) push('EXCEEDS_EXCEPTION', `${type} has ${usable} usable now (offered ${y1})`);
      }
      exceptionUsed = { type, amount: y1 };
    }
    hardCapAfter = stricterHardCap(hardCapAfter, exceptionRules(type, lf).hardCapOnUse);
  } else if (m === 'SECOND_ROUND_EXCEPTION') {
    const s = team.secondRound;
    const n = contract.years.length;
    if (!s || s.playerId !== player.playerId || s.teamId !== team.teamId || s.season !== season || player.yos !== 0 ||
      s.minimums.length !== n || !s.minimums.every(x => Number.isSafeInteger(x) && x > 0) ||
      s.minimums[0] !== minSalary(0, lf) || s.firstYearCeiling !== minSalary(n === 3 ? 1 : 2, lf) ||
      !Number.isSafeInteger(s.secondYearCeiling) || s.secondYearCeiling <= 0) {
      push('EXCEPTION_UNAVAILABLE', 'Second-round signing requires held draft rights and the signing-year minimum scale');
    } else if ((n !== 3 && n !== 4) || contract.years.some((y, i) =>
      y.season !== season + i || y.option !== (i === n - 1 ? 'TEAM' : 'NONE') ||
      y.baseSalary < s.minimums[i]! ||
      (i === 0 ? y.baseSalary + y.likelyBonus + y.unlikelyBonus > s.firstYearCeiling :
        n === 4 && i === 1 ? y.baseSalary + y.likelyBonus + y.unlikelyBonus > s.secondYearCeiling ||
          Math.abs(y.baseSalary - y1) > y1 * .05 + 1 ||
          Math.abs(y.likelyBonus - contract.years[0]!.likelyBonus) > contract.years[0]!.likelyBonus * .05 + 1 ||
          Math.abs(y.unlikelyBonus - contract.years[0]!.unlikelyBonus) > contract.years[0]!.unlikelyBonus * .05 + 1 :
          y.baseSalary !== s.minimums[i] || y.likelyBonus !== 0 || y.unlikelyBonus !== 0))) {
      push('EXCEEDS_EXCEPTION', 'Second-round exception requires prescribed minima, ceilings and final team option');
    }
  } else if (m === 'DPE') {
    const g = team.dpe;
    if (!g) push('UNSUPPORTED_MECHANISM', 'DPE requires an actual league grant');
    else if (!g.id || g.teamId !== team.teamId || g.season !== season || g.used || g.extinguished ||
      !validCivil(g.grantedOn) || g.grantedOn < `${season}-07-01` || ctx.date < g.grantedOn || ctx.date > `${season + 1}-03-10` ||
      !Number.isSafeInteger(g.disabledSalary) || g.disabledSalary <= 0) {
      push('EXCEPTION_UNAVAILABLE', 'DPE grant is unavailable, consumed, extinguished or expired');
    } else if (contract.years.length !== 1 || contract.years.some(y => y.option !== 'NONE') ||
      y1 + (contract.years[0]?.likelyBonus ?? 0) + (contract.years[0]?.unlikelyBonus ?? 0) > Math.min(g.disabledSalary * .5, lf.ntMLE)) {
      push('EXCEEDS_EXCEPTION', 'DPE permits one season up to the lesser of half disabled salary and NT-MLE, including bonuses');
    }
  } else if (m === 'TWO_WAY_SLOT' || m === 'ROOKIE_EXCEPTION') {
    // Two-way salary does not count; rookie-scale amounts are checked against the scale on import (M1 backlog).
  } else {
    push('UNSUPPORTED_MECHANISM', `${m} signings are not modelled yet`);
  }

  if (postSalary > hardCapLine(hardCapAfter, lf)) {
    push('HARD_CAP_EXCEEDED', `Team salary ${postSalary} would exceed its ${hardCapAfter} hard cap (${hardCapLine(hardCapAfter, lf)})`);
  }

  if (player.waivedThisSeasonSalary !== undefined && ctx.date >= ctx.calendar.keyDates.regularSeasonStart && postSalary > lf.apron1) {
    if (player.waivedThisSeasonSalary === null || !Number.isSafeInteger(player.waivedThisSeasonSalary) || player.waivedThisSeasonSalary < 0) {
      push('WAIVED_SALARY_EVIDENCE_MISSING', 'GAME_CONVENTION: pre-waiver salary evidence is unavailable; an above-first-apron signing cannot be approved');
    } else if (player.waivedThisSeasonSalary > lf.ntMLE) {
      push('APRON1_BUYOUT_RESTRICTION', 'Teams above the 1st apron (including at/above the 2nd apron) cannot sign in-season waived players who earned more than the NT-MLE');
    }
  }

  // Roster limits after the signing.
  const counted = [...team.books.contracts, contract].filter((c) => capHit(c, season) > 0);
  const limits = rosterLimitsOn(ctx.calendar, ctx.date, ctx.teamSeasonEnd === undefined ? {} : { teamSeasonEnd: ctx.teamSeasonEnd });
  if (counted.length > limits.totalMax) push('ROSTER_OVER_MAX', `${counted.length} total contracts (max ${limits.totalMax}, including two-ways)`);
  if (isTwoWay) {
    const twoWays = counted.filter((c) => c.type === 'TWO_WAY').length;
    if (twoWays > limits.twoWayMax) push('TWO_WAY_SLOTS_FULL', `${twoWays} two-way contracts (max ${limits.twoWayMax})`);
  } else {
    const standard = counted.filter((c) => c.type !== 'TWO_WAY').length;
    if (standard > limits.standardMax) push('ROSTER_OVER_MAX', `${standard} standard players under contract (max ${limits.standardMax})`);
  }

  const result: SigningValidationResult = {
    legal: V.length === 0,
    violations: V,
    preSalary,
    postSalary,
    hardCapAfter,
    usesCapRoom: m === 'CAP_ROOM',
  };
  if (exceptionUsed) result.exceptionUsed = exceptionUsed;
  return result;
}

export interface OfferSheetMatchInput {
  /** Actual principal terms signed by the player and offering team. Bonus/nonprincipal terms currently unsupported. */
  offer: Contract;
  player: SigningPlayer;
  offeringTeam: SigningTeamState;
  matchingTeam: SigningTeamState;
  matchingMechanism: 'CAP_ROOM' | 'FULL_BIRD' | 'EARLY_BIRD' | 'NON_BIRD' | 'MINIMUM';
  /** Delivered timestamps in Eastern civil time, YYYY-MM-DDTHH:mm:ss, no timezone suffix. */
  receivedAtEastern: string;
  exerciseAtEastern: string;
  rofrAvailable: boolean;
  roomReservedThroughout: boolean;
  maximumQOTendered: boolean;
  /** Independently sourced third-year max for Article XI 5(d)(ii), not guessed from today's cap. */
  arenasThirdYearMax?: Dollars | undefined;
  /** Includes the required same-day written League election. */
  electMatchingAverage?: boolean;
}

/**
 * Offering-team funding (user-approved 2026-11-07): cap room, or the team's available
 * Non-Taxpayer MLE, whose ordinary amount, term, raise and First Apron hard-cap rules apply.
 */
export const OFFER_SHEET_MECHANISMS = ['CAP_ROOM', 'NT_MLE'] as const;
export type OfferSheetMechanism = typeof OFFER_SHEET_MECHANISMS[number];

export interface OfferSheetMatchResult {
  legal: boolean;
  violations: Violation[];
  offeringTeam: SigningValidationResult;
  matchingTeam: SigningValidationResult;
  offeringSalaryBySeason: Dollars[];
  matchingSalaryBySeason: Dollars[];
}

/** Article XI 5(g),(i). Eastern civil time avoids host timezone/DST conversions. */
function validCivil(value: string, withTime = false): boolean {
  if (!(withTime ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/).test(value)) return false;
  const parsed = new Date(withTime ? value + 'Z' : value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, withTime ? 19 : 10) === value;
}

export function offerSheetMatchDeadlineEastern(received: string, season: number): string | null {
  if (!validCivil(received, true)) return null;
  const date = new Date(received + 'Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== received || received < `${season}-07-01` || received > `${season + 1}-03-01T23:59:59`) return null;
  if (received < `${season}-07-06T12:00:00`) return `${season}-07-07T23:59:59`;
  date.setUTCDate(date.getUTCDate() + (received.slice(11) < '12:00:00' ? 1 : 2));
  return date.toISOString().slice(0, 10) + 'T23:59:59';
}

/** Article XI 5(b)-(d). Validates both teams independently; reports accounting, never consumes rights/room. */
export function validateOfferSheetMatch(input: OfferSheetMatchInput, ctx: SigningContext): OfferSheetMatchResult {
  const { offer, player, offeringTeam, matchingTeam } = input;
  const violations: Violation[] = [];
  const fail = (detail: string) => violations.push({ code: 'OFFER_SHEET_INVALID', detail });
  const years = offer.years;
  const y1 = years[0]?.baseSalary ?? 0;
  const salary = years.map(y => y.baseSalary);
  const lowService = player.yos === 1 || player.yos === 2;
  const arenas = lowService && years.length >= 3 && (years[2]?.baseSalary ?? 0) > y1 * 1.10 + 2;
  const average = salary.reduce((a, b) => a + b, 0) / Math.max(1, salary.length);
  const offeringSalaryBySeason = arenas ? salary.map(() => average) : salary;
  const matchingSalaryBySeason = arenas && input.electMatchingAverage ? salary.map(() => average) : [...salary];
  const deadline = offerSheetMatchDeadlineEastern(input.receivedAtEastern, ctx.season);
  if (!deadline || !validCivil(input.exerciseAtEastern, true) ||
    input.exerciseAtEastern < input.receivedAtEastern || input.exerciseAtEastern > deadline || input.exerciseAtEastern.slice(0, 10) !== ctx.date) fail('Matching notice is outside the receipt-based deadline or context date');
  if (!input.rofrAvailable || !input.roomReservedThroughout) fail('Requires an existing ROFR and continuously reserved offering-team room');
  const funding = offer.mechanism as OfferSheetMechanism;
  // Either fulfillment order must preserve every already-binding sheet's selected mechanism.
  // An ordinary NT-MLE contract commits immediately; another NT-MLE sheet commits later.
  if (funding === 'NT_MLE' && offeringTeam.capRoomOfferSheetPending) {
    fail('An NT-MLE offer sheet cannot remain eligible while a signed CAP_ROOM sheet awaits fulfillment');
  }
  if (offer.type !== 'OFFER_SHEET' || !(OFFER_SHEET_MECHANISMS as readonly string[]).includes(offer.mechanism) || offer.playerId !== player.playerId || offer.teamId !== offeringTeam.teamId || matchingTeam.teamId === offeringTeam.teamId ||
    years.filter(y => y.option === 'NONE').length < (input.maximumQOTendered ? 3 : 2) || years.length > 4) fail('Offer-sheet identity or term invalid');
  if (years.some(y => y.likelyBonus !== 0 || y.unlikelyBonus !== 0 || y.reimbursedCapHit !== undefined || !Number.isSafeInteger(y.baseSalary) || y.baseSalary <= 0 || y.season !== ctx.season + years.indexOf(y))) fail('Bonuses, reimbursement or unsupported salary/season terms');
  if (lowService && y1 > ctx.lf.ntMLE) fail('One/two-YOS offer sheets cannot exceed NT-MLE in year one');
  if (arenas && funding !== 'CAP_ROOM') fail('An Arenas sheet needs offering-team cap room for its average salary');
  if (arenas) {
    if (y1 !== ctx.lf.ntMLE || Math.abs((years[1]?.baseSalary ?? 0) - y1 * 1.05) > 1 ||
      !Number.isFinite(input.arenasThirdYearMax) || (input.arenasThirdYearMax ?? 0) <= 0 || (years[2]?.baseSalary ?? 0) > input.arenasThirdYearMax! ||
      (years[3] && Math.abs(years[3].baseSalary - years[2]!.baseSalary) > years[2]!.baseSalary * .045 + 1) ||
      years.some(y => y.guarantee.type !== 'FULL' || y.guarantee.amount !== y.baseSalary)) fail('Arenas schedule needs maximum first two years, sourced third-year ceiling, 4.5% final change and full protection');
  }
  const accountingContract = (teamId: string, mechanism: Contract['mechanism'], salaries: number[]): Contract => ({
    ...offer, type: 'STANDARD', teamId, mechanism, years: years.map((y, i) => ({ ...y, baseSalary: salaries[i]!, guarantee: { ...y.guarantee, amount: salaries[i]! } })),
  });
  // The offer team's ability to sign stands independently of the prior team's Bird rights.
  const offering = validateSigningInternal(accountingContract(offeringTeam.teamId, funding === 'NT_MLE' ? 'NT_MLE' : 'CAP_ROOM', offeringSalaryBySeason), { ...player, birdRights: 'NONE' }, offeringTeam, ctx);
  const matching = validateSigningInternal(accountingContract(matchingTeam.teamId, input.electMatchingAverage && arenas ? 'CAP_ROOM' : input.matchingMechanism, matchingSalaryBySeason), player, matchingTeam, ctx, { arenasSchedule: arenas, lowServiceMatch: lowService });
  // Validate actual ordinary contract raises too; the averaged Arenas accounting is not a salary schedule.
  if (!arenas) violations.push(...validateContractStructure({ ...offer, mechanism: funding === 'NT_MLE' ? 'NT_MLE' : 'CAP_ROOM' }, { yos: player.yos, lf: ctx.lf }));
  if (arenas && input.electMatchingAverage && matching.preSalary + average > ctx.lf.cap) fail('Matching average election requires pre-signing Team Salary plus average within cap');
  violations.push(...offering.violations.map(v => ({ ...v, detail: `Offering team: ${v.detail}` })), ...matching.violations.map(v => ({ ...v, detail: `Matching team: ${v.detail}` })));
  return { legal: violations.length === 0, violations, offeringTeam: offering, matchingTeam: matching, offeringSalaryBySeason, matchingSalaryBySeason };
}
