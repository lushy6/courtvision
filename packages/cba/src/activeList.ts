import { diffDays, isValidIsoDate, type Dollars, type IsoDate } from '@nba/core';
import type { LeagueCalendar } from './calendar.js';
import type { ContractType, GuaranteeType } from './types.js';

/**
 * Official game Active Lists, two-way allowances, unilateral two-way conversion and the March 1
 * postseason waiver cutoff (Task 4A). Pure: every fact (usage, health, contracts, clock) is loaded by
 * the caller; nothing here reads a wall clock.
 *
 * Sources:
 *  - CBA Art. XXIX §1 (printed 429): game Active List 12–15, temporary 11 for <= 14 consecutive / 28 total days.
 *  - CBA Art. II §11(b) (printed 52–53): two-way Active List ceiling 50, prorated for late signing
 *    (max(1, round(50 × remaining regular-season days inclusive / total days))); while a team has fewer
 *    than 15 Standard League Contracts each active two-way charges one of 90 team games.
 *  - CBA Art. II §11(f) (printed 54–56): unilateral conversion keeps the original remaining term and
 *    protection and pays the applicable minimum from the conversion day inclusive.
 *  - League By-Laws 6.05: a player waived after March 1 (request timestamp) is postseason-ineligible
 *    elsewhere unless the documented injury/illness exception is approved; two-ways never play postseason.
 */

export const ACTIVE_LIST_RULE_VERSION = 'ACTIVE_LIST_V1';
export const ACTIVE_LIST_MAX = 15;
export const ACTIVE_LIST_MIN = 12;
export const ACTIVE_LIST_TEMPORARY_MIN = 11;
export const TEMPORARY_11_MAX_CONSECUTIVE_DAYS = 14;
export const TEMPORARY_11_MAX_TOTAL_DAYS = 28;
export const TWO_WAY_FULL_ALLOWANCE = 50;
export const TEAM_UNDER15_ALLOWANCE = 90;
export const STANDARD_CONTRACTS_FOR_NO_CHARGE = 15;
/** The engine needs five on court. Owner lists below five block; automated lists use the emergency fallback (ruling 2026-11-14). */
export const MIN_PLAYABLE = 5;
/** PROVISIONAL: bench readiness below eight playable members is recorded, not blocking (no hardship adapter yet). */
export const BENCH_READY_PLAYABLE = 8;
/** Staff spend scarce under-15 charges only to reach a ten-man playable rotation or the list minimum. */
export const STAFF_PLAYABLE_TARGET = 10;

export type OfficialPurpose = 'REGULAR_SEASON' | 'PLAY_IN' | 'PLAYOFFS';
export type EvidenceState = 'COMPLETE' | 'LOWER_BOUND' | 'UNKNOWN';
export type Designation = 'ACTIVE' | 'INACTIVE' | 'TWO_WAY_LIST' | 'NOT_WITH_TEAM';
export type GameLifecycle = 'PRE_TIPOFF' | 'IN_PROGRESS' | 'FINAL';
export type ClockSource = 'OFFICIAL' | 'SIMULATED_SCHEDULE';

export type ActiveListBlockerCode =
  | 'ACTIVE_LIMIT' | 'ACTIVE_MINIMUM' | 'ACTIVE_PLAYABLE_MINIMUM' | 'ACTIVE_NOT_ELIGIBLE'
  | 'TWO_WAY_PLAYER_LIMIT' | 'TWO_WAY_UNDER15_LIMIT' | 'USAGE_EVIDENCE_UNAVAILABLE' | 'POSTSEASON_INELIGIBLE' | 'STALE_PLAN';

export interface UsageEvidence {
  season: number;
  subjectId: string;
  openingUsed: number | null;
  state: EvidenceState;
  source: string;
  throughGameId?: string;
}

export interface OfficialGameClock {
  gameId: string;
  season: number;
  date: IsoDate;
  purpose: OfficialPurpose;
  scheduledStartAt: string | null;
  lifecycle: GameLifecycle;
  clockSource: ClockSource;
}

/** Player two-way usage before this game: used = trusted opening + immutable receipts. */
export interface TwoWayUsage {
  used: number | null;
  limit: number | null;
  state: EvidenceState;
  source: string;
}

export interface ActiveListCandidate {
  playerId: string;
  contractId: string;
  /** Any live non-two-way League contract is a Standard League Contract here. */
  contractKind: 'STANDARD' | 'TWO_WAY';
  /** False for Development League assignment or otherwise away from the team. */
  withTeam: boolean;
  /** Health/suspension playability, distinct from formal list membership. */
  canPlay: boolean;
  /** Staff rotation priority (lower first); ties break on player id. */
  priority: number;
  /** PLAY_IN / PLAYOFFS require explicit `true`. */
  postseasonEligible?: boolean | null;
  /** Required for TWO_WAY candidates. */
  twoWayUsage?: TwoWayUsage;
}

export interface ShortfallEvidence {
  /** Day-by-day list-size evidence covers the whole window being counted. */
  complete: boolean;
  /** Days immediately before this date the team was at 11. */
  consecutiveDaysBefore: number;
  /** Days this season the team was at 11, before this date. */
  totalDaysBefore: number;
}

export interface ActiveListContext {
  gameId: string;
  teamId: string;
  season: number;
  date: IsoDate;
  /** Explicit: there is no default regular-season interpretation. */
  purpose: OfficialPurpose;
  candidates: readonly ActiveListCandidate[];
  /** Live Standard League Contracts at tipoff (injured and away players included). */
  standardContractsAtTipoff: number;
  teamUnder15: { used: number | null; state: EvidenceState; source: string };
  shortfall: ShortfallEvidence;
}

export interface ActiveListBlocker { code: ActiveListBlockerCode; playerId?: string; detail: string }
/** SAVED_LIST_INVALID_FALLBACK is added by the server when a saved owner list no longer commits at tipoff (4A5). */
export type ActiveListWarningCode = 'BENCH_READINESS_SHORT' | 'SAVED_LIST_INVALID_FALLBACK'
  | 'ACTIVE_LIST_EMERGENCY_ELIGIBILITY_WAIVER' | 'ACTIVE_LIST_UNDERMANNED_WARNING';
export interface ActiveListWarning { code: ActiveListWarningCode; detail: string; blockers?: string[]; playerIds?: string[] }

/**
 * Ruling 2026-11-14 (seed-41 soak deadlock): automated (staff) selection never halts the season.
 * Step 1 waives list eligibility for healthy on-roster players (two-ways over their 50/90 limits, unknown usage,
 * assignees) up to five playable, uncharged. Step 2 (GAME_CONVENTION) dresses unhealthy members up to five and
 * downgrades every remaining blocker to ACTIVE_LIST_UNDERMANNED_WARNING. Explicit owner lists stay strict.
 */
export const UNDERMANNED_CONVENTION = 'GAME_CONVENTION:ACTIVE_LIST_UNDERMANNED_V1';
export interface ResolveListOptions { emergency?: boolean }

export interface TwoWayCharge { playerId: string; playerBefore: number; playerLimit: number; under15Charge: 0 | 1 }

export interface ActiveListPlan {
  gameId: string;
  teamId: string;
  purpose: OfficialPurpose;
  ruleVersion: string;
  /** Canonical context + selection string; the server hashes it into `expectedVersion`. */
  fingerprint: string;
  designations: { playerId: string; contractId: string; designation: Designation; canPlay: boolean; reasonCodes: string[] }[];
  activeIds: string[];
  playingEligibleIds: string[];
  standardContractsAtTipoff: number;
  twoWayCharges: TwoWayCharge[];
  teamUnder15Before: number | null;
  teamUnder15After: number | null;
  listReasonCodes: string[];
  committable: boolean;
  blockers: ActiveListBlocker[];
  warnings: ActiveListWarning[];
  /** Resolved by the automated (staff) builder with the emergency fallback enabled. */
  emergency?: true;
}

/** Two-way Active List allowance for a signing on `signingDate` (II §11(b)). 0 after the regular season. */
export function twoWayAllowance(signingDate: IsoDate, calendar: LeagueCalendar): number {
  if (!isValidIsoDate(signingDate)) throw new RangeError(`Invalid signing date ${signingDate}`);
  const { regularSeasonStart: start, regularSeasonEnd: end } = calendar.keyDates;
  if (signingDate <= start) return TWO_WAY_FULL_ALLOWANCE;
  if (signingDate > end) return 0;
  const total = diffDays(start, end) + 1;
  const remaining = diffDays(signingDate, end) + 1;
  return Math.max(1, Math.round((TWO_WAY_FULL_ALLOWANCE * remaining) / total));
}

const isPostseason = (p: OfficialPurpose) => p === 'PLAY_IN' || p === 'PLAYOFFS';
const byPriority = (a: ActiveListCandidate, b: ActiveListCandidate) => a.priority - b.priority || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0);

/** Why a candidate may not be formally ACTIVE on its own (team aggregate is checked separately). */
function individualBar(c: ActiveListCandidate, purpose: OfficialPurpose): { designation: Designation; code: ActiveListBlockerCode | 'NOT_WITH_TEAM'; detail: string } | null {
  if (!c.withTeam) return { designation: 'NOT_WITH_TEAM', code: 'NOT_WITH_TEAM', detail: `${c.playerId} is not with the team (assignment or absence).` };
  if (isPostseason(purpose)) {
    if (c.contractKind === 'TWO_WAY') return { designation: 'TWO_WAY_LIST', code: 'POSTSEASON_INELIGIBLE', detail: `${c.playerId} is on a two-way contract and cannot play in the postseason.` };
    if (c.postseasonEligible !== true) return { designation: 'INACTIVE', code: 'POSTSEASON_INELIGIBLE', detail: `${c.playerId} has no postseason eligibility evidence.` };
    return null;
  }
  if (c.contractKind === 'TWO_WAY') {
    const u = c.twoWayUsage;
    if (!u || u.state !== 'COMPLETE' || u.used === null || u.limit === null) {
      return { designation: 'TWO_WAY_LIST', code: 'USAGE_EVIDENCE_UNAVAILABLE', detail: `${c.playerId}: two-way Active List history is ${u?.state ?? 'UNKNOWN'}; it cannot prove an unused allowance.` };
    }
    if (u.used >= u.limit) return { designation: 'TWO_WAY_LIST', code: 'TWO_WAY_PLAYER_LIMIT', detail: `${c.playerId} has used ${u.used} of ${u.limit} two-way Active List games.` };
  }
  return null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Resolve one team's official list. Without `requestedIds` the staff selects: playable standards by
 * priority, then (uncharged) playable two-ways, then non-playable standards up to 15; two-ways that cost
 * an under-15 team charge are added only to reach a ten-man playable rotation or the list minimum.
 */
export function resolveOfficialActiveList(ctx: ActiveListContext, requestedIds?: readonly string[], opts: ResolveListOptions = {}): ActiveListPlan {
  const candidates = [...ctx.candidates].sort(byPriority);
  const byId = new Map(candidates.map((c) => [c.playerId, c]));
  const charged = ctx.standardContractsAtTipoff < STANDARD_CONTRACTS_FOR_NO_CHARGE;
  const teamKnown = ctx.teamUnder15.state === 'COMPLETE' && ctx.teamUnder15.used !== null;
  const blockers: ActiveListBlocker[] = [];
  const reasons = new Map<string, string[]>();
  const addReason = (id: string, code: string) => { const r = reasons.get(id) ?? []; if (!r.includes(code)) r.push(code); reasons.set(id, r); };
  const bars = new Map(candidates.map((c) => [c.playerId, individualBar(c, ctx.purpose)]));
  for (const [id, bar] of bars) if (bar) addReason(id, bar.code);

  let selected: ActiveListCandidate[];
  if (requestedIds === undefined) {
    const legal = candidates.filter((c) => !bars.get(c.playerId));
    const standards = legal.filter((c) => c.contractKind === 'STANDARD');
    const twoWays = legal.filter((c) => c.contractKind === 'TWO_WAY');
    const playableStd = standards.filter((c) => c.canPlay);
    const restStd = standards.filter((c) => !c.canPlay);
    selected = playableStd.slice(0, ACTIVE_LIST_MAX);
    let budget = !charged ? Infinity : teamKnown ? TEAM_UNDER15_ALLOWANCE - ctx.teamUnder15.used! : 0;
    const pool = [...twoWays.filter((c) => c.canPlay), ...twoWays.filter((c) => !c.canPlay)];
    const take = (c: ActiveListCandidate) => {
      if (selected.length >= ACTIVE_LIST_MAX || selected.includes(c)) return;
      if (budget <= 0) { addReason(c.playerId, charged && !teamKnown ? 'USAGE_EVIDENCE_UNAVAILABLE' : 'TWO_WAY_UNDER15_LIMIT'); return; }
      selected.push(c);
      budget -= 1;
    };
    const playable = () => selected.filter((c) => c.canPlay).length;
    if (!charged) for (const c of pool.filter((x) => x.canPlay)) take(c);
    else for (const c of pool.filter((x) => x.canPlay)) if (playable() < STAFF_PLAYABLE_TARGET) take(c);
    for (const c of restStd) if (selected.length < ACTIVE_LIST_MAX) selected.push(c);
    for (const c of pool) if (selected.length < ACTIVE_LIST_MIN || !charged) take(c);
  } else {
    selected = [];
    const seen = new Set<string>();
    for (const id of requestedIds) {
      const c = byId.get(id);
      if (!c || seen.has(id)) {
        blockers.push({ code: 'ACTIVE_NOT_ELIGIBLE', playerId: id, detail: c ? `${id} is listed twice.` : `${id} is not on this team's roster for this game.` });
        continue;
      }
      seen.add(id);
      const bar = bars.get(id);
      if (bar) {
        blockers.push({ code: bar.code === 'NOT_WITH_TEAM' ? 'ACTIVE_NOT_ELIGIBLE' : bar.code, playerId: id, detail: bar.detail });
        continue;
      }
      selected.push(c);
    }
    selected.sort(byPriority);
    if (requestedIds.length > ACTIVE_LIST_MAX) blockers.push({ code: 'ACTIVE_LIMIT', detail: `${requestedIds.length} players requested; the game Active List holds at most ${ACTIVE_LIST_MAX}.` });
  }

  // Emergency fallback (automated selection only): never deadlock below five playable.
  const emergency = requestedIds === undefined && opts.emergency === true;
  const waived = new Set<string>();
  const undermanned = new Set<string>();
  const playing = () => selected.filter((c) => c.canPlay || undermanned.has(c.playerId)).length;
  const order = (a: ActiveListCandidate, b: ActiveListCandidate) => Number(!a.withTeam) - Number(!b.withTeam) || byPriority(a, b);
  if (emergency && playing() < MIN_PLAYABLE) {
    for (const c of candidates.filter((x) => x.canPlay && !selected.includes(x)).sort(order)) {
      if (playing() >= MIN_PLAYABLE) break;
      if (selected.length >= ACTIVE_LIST_MAX) {
        const drop = [...selected].reverse().find((x) => !x.canPlay);
        if (!drop) break;
        selected.splice(selected.indexOf(drop), 1);
      }
      selected.push(c);
      waived.add(c.playerId);
    }
    const rest = [...selected.filter((x) => !x.canPlay).sort(order), ...candidates.filter((x) => !x.canPlay && !selected.includes(x)).sort(order)];
    for (const c of rest) {
      if (playing() >= MIN_PLAYABLE) break;
      if (!selected.includes(c)) { if (selected.length >= ACTIVE_LIST_MAX) continue; selected.push(c); }
      undermanned.add(c.playerId);
    }
    selected.sort(byPriority);
  }

  // Two-way charges for the selected list (emergency members are waived: never charged).
  const twoWaysActive = selected.filter((c) => c.contractKind === 'TWO_WAY' && !bars.get(c.playerId) && !waived.has(c.playerId) && !undermanned.has(c.playerId));
  const twoWayCharges: TwoWayCharge[] = twoWaysActive.map((c) => ({
    playerId: c.playerId, playerBefore: c.twoWayUsage!.used!, playerLimit: c.twoWayUsage!.limit!, under15Charge: charged ? 1 : 0,
  }));
  const teamCharges = twoWayCharges.reduce((a, c) => a + c.under15Charge, 0);
  const teamUnder15Before = teamKnown ? ctx.teamUnder15.used! : null;
  const teamUnder15After = teamUnder15Before === null ? null : teamUnder15Before + teamCharges;
  if (teamCharges > 0 && !teamKnown) {
    blockers.push({ code: 'USAGE_EVIDENCE_UNAVAILABLE', detail: `Team under-15 two-way history is ${ctx.teamUnder15.state}; active two-ways need it while the team has ${ctx.standardContractsAtTipoff} standard contracts.` });
  } else if (teamUnder15After !== null && teamUnder15After > TEAM_UNDER15_ALLOWANCE) {
    blockers.push({ code: 'TWO_WAY_UNDER15_LIMIT', detail: `${teamCharges} two-way charge(s) would bring the team to ${teamUnder15After} of ${TEAM_UNDER15_ALLOWANCE} under-15 games.` });
  }

  // List size.
  const listReasonCodes: string[] = [];
  const members = selected.length;
  if (members > ACTIVE_LIST_MAX && requestedIds === undefined) blockers.push({ code: 'ACTIVE_LIMIT', detail: `${members} on the list; maximum ${ACTIVE_LIST_MAX}.` });
  if (!isPostseason(ctx.purpose) && members < ACTIVE_LIST_MIN) {
    const s = ctx.shortfall;
    const temporaryOk = members === ACTIVE_LIST_TEMPORARY_MIN && s.complete
      && s.consecutiveDaysBefore + 1 <= TEMPORARY_11_MAX_CONSECUTIVE_DAYS && s.totalDaysBefore + 1 <= TEMPORARY_11_MAX_TOTAL_DAYS;
    if (temporaryOk) listReasonCodes.push('TEMPORARY_11');
    else {
      blockers.push({ code: 'ACTIVE_MINIMUM', detail: members === ACTIVE_LIST_TEMPORARY_MIN
        ? (s.complete ? `An 11-player list is allowed for at most ${TEMPORARY_11_MAX_CONSECUTIVE_DAYS} consecutive and ${TEMPORARY_11_MAX_TOTAL_DAYS} total days (${s.consecutiveDaysBefore} consecutive, ${s.totalDaysBefore} total already).`
          : 'An 11-player list needs complete day-by-day shortfall evidence for this season.')
        : `${members} on the list; minimum ${ACTIVE_LIST_MIN}.` });
    }
  }
  const playingEligible = selected.filter((c) => c.canPlay || undermanned.has(c.playerId));
  if (playingEligible.length < MIN_PLAYABLE) {
    blockers.push({ code: 'ACTIVE_PLAYABLE_MINIMUM', detail: `Only ${playingEligible.length} listed players can play; ${MIN_PLAYABLE} are required and no one off the list is substituted.` });
  }
  const warnings: ActiveListWarning[] = [];
  if (playingEligible.length >= MIN_PLAYABLE && playingEligible.length < BENCH_READY_PLAYABLE) {
    warnings.push({ code: 'BENCH_READINESS_SHORT', detail: `Only ${playingEligible.length} listed players can play (bench readiness ${BENCH_READY_PLAYABLE}).` });
  }
  if (waived.size) warnings.push({ code: 'ACTIVE_LIST_EMERGENCY_ELIGIBILITY_WAIVER', playerIds: [...waived].sort(),
    detail: `Fewer than ${MIN_PLAYABLE} playable on the automated list; healthy roster players were activated without list eligibility or charges: ${[...waived].sort().join(', ')}.` });
  if (emergency && playingEligible.length >= MIN_PLAYABLE && (undermanned.size || blockers.length)) {
    warnings.push({ code: 'ACTIVE_LIST_UNDERMANNED_WARNING', playerIds: [...undermanned].sort(), blockers: [...new Set(blockers.map((b) => b.code))],
      detail: `${UNDERMANNED_CONVENTION}: the automated list plays anyway${undermanned.size ? `; unhealthy members dressed to reach ${MIN_PLAYABLE}: ${[...undermanned].sort().join(', ')}` : ''}${blockers.length ? `; downgraded: ${blockers.map((b) => b.detail).join(' ')}` : ''}.` });
    blockers.length = 0;
  }

  const activeSet = new Set(selected.map((c) => c.playerId));
  const designations = candidates.map((c) => {
    const bar = bars.get(c.playerId);
    const designation: Designation = activeSet.has(c.playerId) ? 'ACTIVE' : bar ? bar.designation : c.contractKind === 'TWO_WAY' ? 'TWO_WAY_LIST' : 'INACTIVE';
    return { playerId: c.playerId, contractId: c.contractId, designation, canPlay: c.canPlay, reasonCodes: designation === 'ACTIVE' ? [] : (reasons.get(c.playerId) ?? []) };
  });
  const activeIds = selected.map((c) => c.playerId);
  const playingEligibleIds = playingEligible.map((c) => c.playerId);
  const fingerprint = canonical({
    rule: ACTIVE_LIST_RULE_VERSION, gameId: ctx.gameId, teamId: ctx.teamId, season: ctx.season, date: ctx.date, purpose: ctx.purpose,
    standards: ctx.standardContractsAtTipoff, team: ctx.teamUnder15, shortfall: ctx.shortfall,
    candidates: candidates.map((c) => ({ ...c, twoWayUsage: c.twoWayUsage ?? null, postseasonEligible: c.postseasonEligible ?? null })),
    activeIds,
    emergency: waived.size || undermanned.size ? { waived: [...waived].sort(), undermanned: [...undermanned].sort() } : undefined,
  });
  return {
    gameId: ctx.gameId, teamId: ctx.teamId, purpose: ctx.purpose, ruleVersion: ACTIVE_LIST_RULE_VERSION, fingerprint,
    designations, activeIds, playingEligibleIds, standardContractsAtTipoff: ctx.standardContractsAtTipoff,
    twoWayCharges, teamUnder15Before, teamUnder15After, listReasonCodes,
    committable: blockers.length === 0, blockers, warnings,
    ...(emergency ? { emergency: true as const } : {}),
  };
}

/** Re-resolve `plan.activeIds` against the current context; any difference is STALE_PLAN. */
export function validateOfficialActiveList(plan: ActiveListPlan, ctx: ActiveListContext): ActiveListBlocker[] {
  const now = plan.emergency ? resolveOfficialActiveList(ctx, undefined, { emergency: true }) : resolveOfficialActiveList(ctx, plan.activeIds);
  const out = [...now.blockers];
  if (now.fingerprint !== plan.fingerprint || plan.gameId !== ctx.gameId || plan.teamId !== ctx.teamId) {
    out.push({ code: 'STALE_PLAN', detail: 'Roster, health, usage or list evidence changed since this list was prepared.' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// March 1 postseason waiver cutoff (By-Laws 6.05).

/**
 * The first instant AFTER the cutoff: midnight ending March 1, Eastern. March 1 always falls before the
 * second Sunday of March, so Eastern is EST (UTC−5). The whole 11:59 pm minute is in time, and (ruling
 * 4A5) a date-only request dated March 1 is on time.
 */
export function playoffWaiverCutoffUtc(season: number): string {
  return `${season + 1}-03-02T05:00:00.000Z`;
}

export interface WaiverEligibilityInput {
  season: number;
  /** Waiver REQUEST instant with an explicit zone (Z or ±hh:mm). */
  requestAt?: string | null;
  /** Date-only evidence (no time of day). */
  requestDate?: IsoDate | null;
  injuryException?: { approved: boolean; source: string } | null;
}

export type WaiverEligibilityStatus = 'ELIGIBLE' | 'INELIGIBLE' | 'UNKNOWN';

export function postseasonWaiverEligibility(input: WaiverEligibilityInput): { status: WaiverEligibilityStatus; code: string; cutoffUtc: string } {
  const cutoffUtc = playoffWaiverCutoffUtc(input.season);
  const cutoffDate = `${input.season + 1}-03-01`;
  let late: boolean | null = null;
  if (input.requestAt && /(Z|[+-]\d{2}:\d{2})$/.test(input.requestAt) && Number.isFinite(Date.parse(input.requestAt))) {
    late = Date.parse(input.requestAt) >= Date.parse(cutoffUtc);
  } else if (input.requestDate && isValidIsoDate(input.requestDate)) {
    // Ruling (4A5): a date-only request ON March 1 is in time; only March 2 or later is late.
    late = input.requestDate > cutoffDate;
  }
  if (late === false) return { status: 'ELIGIBLE', code: 'REQUEST_BEFORE_CUTOFF', cutoffUtc };
  if (late === true) {
    return input.injuryException?.approved === true
      ? { status: 'ELIGIBLE', code: 'INJURY_EXCEPTION', cutoffUtc }
      : { status: 'INELIGIBLE', code: 'POSTSEASON_INELIGIBLE', cutoffUtc };
  }
  return { status: 'UNKNOWN', code: 'WAIVER_TIMESTAMP_UNKNOWN', cutoffUtc };
}

// ---------------------------------------------------------------------------
// Unilateral two-way → standard conversion (II §11(f)).

export type ConversionBlockerCode = 'CONVERSION_WINDOW_CLOSED' | 'CONTRACT_TERM_UNAVAILABLE' | 'STANDARD_ROSTER_FULL' | 'HARD_CAP_EXCEEDED';

export interface ConversionContractYear { season: number; baseSalary: Dollars; guaranteeType: GuaranteeType; guaranteeAmount: Dollars }

export interface ConversionContext {
  date: IsoDate;
  /** Calendar of the cap year containing `date`. */
  calendar: LeagueCalendar;
  /** Years of service at the start of the cap year containing `date`; null = unknown. */
  yos: number | null;
  contract: { id: string; playerId: string; teamId: string; type: ContractType; years: readonly ConversionContractYear[] };
  /** Canonical minimum scales (annual rates by YOS index) per covered cap year. */
  minimumScales: readonly { season: number; byYos: readonly Dollars[]; source: string }[];
  /** The team's last REGULAR_SEASON game (not league end); null = no schedule evidence. */
  lastRegularSeasonGame: Pick<OfficialGameClock, 'gameId' | 'lifecycle' | 'scheduledStartAt' | 'clockSource'> | null;
  standardContracts: number;
  standardMax: number;
  /** Applicable hard cap line, or null when the team is not hard-capped. */
  hardCapLine: Dollars | null;
  teamSalaryBefore: Dollars;
}

export interface ConversionQuoteYear {
  season: number;
  annualMinimum: Dollars;
  baseSalary: Dollars;
  guaranteeType: GuaranteeType;
  guaranteeAmount: Dollars;
  yos: number;
  scaleSource: string;
}

export interface ConversionQuote {
  ok: boolean;
  blockers: { code: ConversionBlockerCode; detail: string }[];
  years: ConversionQuoteYear[];
  currentSeason: { season: number; standardDays: number; twoWayDays: number; standardPay: Dollars; twoWayPay: Dollars } | null;
  capHitDelta: Dollars;
  roster: { standardBefore: number; standardAfter: number; twoWayBefore: null };
  negotiatedWorkflowAvailable: false;
  ruleVersion: string;
}

export function quoteUnilateralConversion(ctx: ConversionContext): ConversionQuote {
  const blockers: ConversionQuote['blockers'] = [];
  const capYear = ctx.calendar.season;
  const k = ctx.calendar.keyDates;
  if (ctx.date < k.capYearStart || ctx.date > k.capYearEnd) throw new RangeError(`${ctx.date} is outside cap year ${capYear}`);
  if (ctx.contract.type !== 'TWO_WAY') blockers.push({ code: 'CONTRACT_TERM_UNAVAILABLE', detail: `Contract ${ctx.contract.id} is not a two-way contract.` });

  // Window: July 1 of the cap year until just before the team's final regular-season tipoff.
  const last = ctx.lastRegularSeasonGame;
  if (!last) blockers.push({ code: 'CONVERSION_WINDOW_CLOSED', detail: 'No schedule evidence for the team\'s final regular-season game; the window cannot be confirmed open.' });
  else if (last.lifecycle !== 'PRE_TIPOFF') blockers.push({ code: 'CONVERSION_WINDOW_CLOSED', detail: `The team's final regular-season game (${last.gameId}) has tipped off (${last.lifecycle}).` });

  const remaining = [...ctx.contract.years].filter((y) => y.season >= capYear).sort((a, b) => a.season - b.season);
  if (!remaining.length) blockers.push({ code: 'CONTRACT_TERM_UNAVAILABLE', detail: 'The original two-way term has no season left from this cap year.' });
  if (ctx.yos === null || !Number.isInteger(ctx.yos) || ctx.yos < 0) blockers.push({ code: 'CONTRACT_TERM_UNAVAILABLE', detail: 'Years of service are unknown, so the applicable minimum cannot be set.' });

  const years: ConversionQuoteYear[] = [];
  for (const y of remaining) {
    if (ctx.yos === null) break;
    const yos = ctx.yos + (y.season - capYear);
    const scale = ctx.minimumScales.find((s) => s.season === y.season);
    const rate = scale ? scale.byYos[Math.min(yos, scale.byYos.length - 1)] : undefined;
    if (!scale || rate === undefined || !Number.isSafeInteger(rate) || rate <= 0) {
      blockers.push({ code: 'CONTRACT_TERM_UNAVAILABLE', detail: `No canonical minimum scale for ${y.season}; future minimums are not extrapolated.` });
      continue;
    }
    // Protection retained (PROVISIONAL mapping): FULL stays full of the new salary, PARTIAL keeps its amount, NONE stays 0.
    const guaranteeAmount = y.guaranteeType === 'FULL' ? rate : y.guaranteeType === 'PARTIAL' ? Math.min(y.guaranteeAmount, rate) : 0;
    years.push({ season: y.season, annualMinimum: rate, baseSalary: rate, guaranteeType: y.guaranteeType, guaranteeAmount, yos, scaleSource: scale.source });
  }

  // Current cap year pay split: standard pay from the conversion day inclusive; no dual-paid day.
  let currentSeason: ConversionQuote['currentSeason'] = null;
  const cur = years.find((y) => y.season === capYear);
  const original = remaining.find((y) => y.season === capYear);
  if (cur && original) {
    const total = diffDays(k.regularSeasonStart, k.regularSeasonEnd) + 1;
    const standardDays = ctx.date <= k.regularSeasonStart ? total : ctx.date > k.regularSeasonEnd ? 0 : diffDays(ctx.date, k.regularSeasonEnd) + 1;
    const twoWayDays = total - standardDays;
    currentSeason = {
      season: capYear, standardDays, twoWayDays,
      standardPay: Math.round((cur.annualMinimum * standardDays) / total),
      twoWayPay: Math.round((original.baseSalary * twoWayDays) / total),
    };
  }
  // PROVISIONAL: no one-year minimum reimbursement on a converted term; cap hit = prorated standard pay.
  const capHitDelta = currentSeason?.standardPay ?? 0;
  if (ctx.standardContracts + 1 > ctx.standardMax) blockers.push({ code: 'STANDARD_ROSTER_FULL', detail: `The team already has ${ctx.standardContracts} of ${ctx.standardMax} standard contracts.` });
  if (ctx.hardCapLine !== null && ctx.teamSalaryBefore + capHitDelta > ctx.hardCapLine) {
    blockers.push({ code: 'HARD_CAP_EXCEEDED', detail: `Team salary ${ctx.teamSalaryBefore + capHitDelta} would exceed the hard cap ${ctx.hardCapLine}.` });
  }
  return {
    ok: blockers.length === 0, blockers, years, currentSeason, capHitDelta,
    roster: { standardBefore: ctx.standardContracts, standardAfter: ctx.standardContracts + 1, twoWayBefore: null },
    negotiatedWorkflowAvailable: false, ruleVersion: ACTIVE_LIST_RULE_VERSION,
  };
}
