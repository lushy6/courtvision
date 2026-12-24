import { produceNativeSigningInTransaction } from '../contracts/nativeHistoryWriters.js';
import { preparedRead } from '../save/preparedRead.js';
import {
  buildLeagueCalendar, hardCapLine, isActionAllowed, maxSalaryFor, minSalary, OFFER_SHEET_MECHANISMS, offerSheetMatchDeadlineEastern, rosterLimitsOn, teamSalary, validateOfferSheetMatch,
  type Contract, type OfferSheetMatchResult, type OfferSheetMechanism, type SigningPlayer, type SigningTeamState,
} from '@nba/cba';
import { addDays, deriveSeed, diffDays, Rng } from '@nba/core';
import { capHold, contract, contractYear, freeAgent, inboxMessage, offerSheet, player, saveMeta, team, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { offerSheetReservations } from '../save/offerSheetReservations.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { averageSalary, nextSeasonFinancials, type NextSeasonFinancials } from './financials.js';
import { ownerBudgets } from './cpuBudget.js';
import { rosterCounts } from './cpuFreeAgency.js';
import { birdClock, commitSigning, FA_PHASES, scheduleFor, teamSigningState, type FaOffer } from './freeAgency.js';
import { askEase, askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, PUBLIC_DEMAND, type MarketModel, type PlayerProfile } from './market.js';
import { offseasonContext, seasonLabel, type OffseasonContext } from './options.js';
import { isTwoWayQo, qoLedger, savedQoSupportsPrior, type QoLedgerEntry } from './qualifyingOffers.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { OffseasonError, type IncomingOfferSheetDto } from './types.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Restricted free agency offer sheets (Article XI 5(b)-(d),(g),(i),(j)) for supported saved
 * STANDARD tenders. The pure two-team validator is `validateOfferSheetMatch`; this module owns
 * persistence, timing, the CPU offering policy and both teams' decisions.
 *
 * Offering teams: the user's front office and CPU front offices both make bonus-free sheets funded
 * by cap room or the available Non-Taxpayer MLE (user-approved 2026-11-07). Arenas schedules use
 * the 0-6 YOS maximum as the third-year ceiling (secondary-sourced, user-approved). Prior teams: a
 * CPU prior team decides with the user-approved match policy; the user always decides their own
 * restricted free agents (never decided for them). Other exceptions and bonuses fail closed.
 *
 * User-approved game constant (2026-11-07; not a sourced CBA fact): the calendar is day-granular. A sheet signed
 * on day D is delivered to the prior team at 09:00:00 Eastern on D, so the receipt-based
 * deadline is the end of D+1. A CPU prior team exercises (or lets the right lapse) at 09:00:00
 * Eastern on D+1; the user may decide at 09:00:00 Eastern on D or D+1, and the calendar cannot
 * advance past D+1 while the user's decision is open.
 */

export const OFFER_SHEET_DELIVERY_EASTERN = '09:00:00';
/**
 * User-approved game constant (2026-11-07; not a CBA figure): a CPU prior team matches when the sheet's
 * average salary is at most this multiple of its own market estimate, the match is legal, the
 * payroll stays within its seeded owner budget and the regular-season standard roster maximum holds.
 */
export const CPU_MATCH_PREMIUM = 1.25;
/**
 * User-approved game constants (2026-11-07; not CBA figures) for CPU-made offer sheets. Each day in the
 * offer-sheet window a CPU team without an open sheet considers supported held restricted free
 * agents of other teams whose market estimate is at least `minValueMultiple` × their minimum, and
 * is interested with seeded probability `interest` per team, player and day. It offers the public
 * expected ask (market × public demand × easing; never the player's private seeded demand), at
 * most one new sheet per team per day and per player per day, and may re-offer a player only
 * `retryDays` after a refusal, at most `maxAttempts` times.
 */
export const CPU_SHEET_POLICY = { interest: 0.12, minValueMultiple: 1.5, retryDays: 7, maxAttempts: 2 } as const;

/** LAPSED: still unanswered when the rollover transition ran (user ruling 2026-11-07). */
export type OfferSheetProposalStatus = 'PENDING' | 'SIGNED' | 'REJECTED' | 'WITHDRAWN' | 'VOID' | 'LAPSED';
/** An unsigned proposal lives in settings; once the player signs it, the `offer_sheet` row is the authority. */
export interface OfferSheetProposal {
  id: string;
  season: number;
  playerId: string;
  offeringTeamId: string;
  priorTeamId: string;
  salaries: number[];
  raisePct: number;
  status: OfferSheetProposalStatus;
  createdDate: string;
  decidedDate: string | null;
  explanation: string | null;
  sheetId: string | null;
  /** CPU proposals record the public reasoning behind the offer. */
  rationale?: string;
  /** Offering-team funding; absent on older proposals, which are CAP_ROOM. */
  mechanism?: OfferSheetMechanism;
}
/**
 * Either a level schedule (`firstYearSalary` and `raisePct` over `years`) or an explicit
 * `salaries` schedule (needed for an Arenas sheet). `mechanism` defaults to CAP_ROOM.
 */
export interface OfferSheetInput { playerId: string; years: number; firstYearSalary: number; raisePct: number; mechanism: OfferSheetMechanism; salaries?: number[] }
type SheetRow = typeof offerSheet.$inferSelect;
const mechanismOf = (row: SheetRow): OfferSheetMechanism => row.terms.mechanism === 'NT_MLE' ? 'NT_MLE' : 'CAP_ROOM';

const m$ = (n: number) => `$${(n / 1e6).toFixed(2)}M`;
const at = (date: string) => `${date}T${OFFER_SHEET_DELIVERY_EASTERN}`;
const sheetIdFor = (season: number, playerId: string) => `sheet-${season}-${playerId}`;
const MATCHING_TEAM = 'Matching team: ';
const up1000 = (n: number) => Math.ceil(n / 1000) * 1000;

function proposals(save: SaveHandle): Record<string, OfferSheetProposal> {
  return offseasonSettings(save).offerSheetProposals ?? {};
}
function writeProposal(save: SaveHandle, p: OfferSheetProposal): void {
  writeOffseasonSettings(save, off => ({ ...off, offerSheetProposals: { ...off.offerSheetProposals, [p.id]: p } }));
}
export function offerSheetProposals(save: SaveHandle): OfferSheetProposal[] {
  return Object.values(proposals(save));
}
export function pendingOfferSheet(save: SaveHandle, playerId: string) {
  return save.db.select().from(offerSheet).where(and(eq(offerSheet.playerId, playerId), eq(offerSheet.status, 'PENDING'))).get();
}

interface HeldRfa { entry: QoLedgerEntry; bird: ReturnType<typeof birdClock>; priorBase: number }
/** Supported saved restricted rights only: held, tendered with exact terms whose evidence supports the prior deal's type (savedQoSupportsPrior) and a live prior-team cap hold. */
export function heldRfa(save: SaveHandle, next: number, playerId: string): { rfa: HeldRfa | null; reason: string | null } {
  const off = offseasonSettings(save);
  if (!off.qoHeld?.[next]?.includes(playerId)) return { rfa: null, reason: 'This player is not a restricted free agent held under a qualifying offer.' };
  const entry = qoLedger(save)[`${next}:${playerId}`];
  const prior = entry ? preparedRead(save, contract, 'WHERE id=?').get(entry.contractId) : undefined;
  if (!entry?.tendered || entry.acceptedContractId || !entry.offer || entry.offer.version !== 1 || !prior || !savedQoSupportsPrior(entry.offer, prior.type) ||
    prior.playerId !== playerId || prior.teamId !== entry.teamId || !Number.isFinite(entry.offer.evidence?.priorBase)) {
    return { rfa: null, reason: 'Offer sheets need a supported saved tender with exact terms; this restricted right cannot be established.' };
  }
  const hold = preparedRead(save, capHold, 'WHERE player_id=? AND team_id=? AND season=? AND renounced=0').get(playerId, entry.teamId, next);
  if (!hold) return { rfa: null, reason: 'The prior team has no saved cap hold for this restricted right, so matching cannot be accounted.' };
  return { rfa: { entry, bird: birdClock(prior, next - 1), priorBase: entry.offer.evidence.priorBase }, reason: null };
}

type SigningStateOf = (teamId: string, opts?: { excludeOfferSheetId?: string }) => SigningTeamState;
function freezeDeep<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) freezeDeep((v as Record<string, unknown>)[k]); }
  return v;
}

function sheetContract(next: number, playerId: string, teamId: string, salaries: number[], mechanism: Contract['mechanism'] = 'CAP_ROOM'): Contract {
  return { id: sheetIdFor(next, playerId), playerId, teamId, type: 'OFFER_SHEET', mechanism,
    years: salaries.map((baseSalary, i) => ({ season: next + i, baseSalary, guarantee: { type: 'FULL', amount: baseSalary }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 })) };
}

/** Runs the two-team validator. `receivedOn`/`exerciseOn` are calendar days under the labelled delivery convention. */
function validateSheet(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, rfa: HeldRfa,
  s: { playerId: string; offeringTeamId: string; salaries: number[]; mechanism?: OfferSheetMechanism | undefined }, receivedOn: string, exerciseOn: string, excludeOfferSheetId?: string,
  stateOf: SigningStateOf = (teamId, opts) => teamSigningState(save, teamId, ctx.season, opts)): OfferSheetMatchResult {
  const next = ctx.nextSeason;
  const yos = save.db.select().from(player).where(eq(player.personId, s.playerId)).get()!.yos + 1;
  const sp: SigningPlayer = { playerId: s.playerId, yos, birdRights: rfa.bird.level, priorSalary: rfa.priorBase,
    ...waivedSigningEvidence(save, s.playerId, next, exerciseOn) };
  return validateOfferSheetMatch({
    offer: sheetContract(next, s.playerId, s.offeringTeamId, s.salaries, s.mechanism ?? 'CAP_ROOM'), player: sp,
    offeringTeam: stateOf(s.offeringTeamId, excludeOfferSheetId ? { excludeOfferSheetId } : undefined),
    matchingTeam: stateOf(rfa.entry.teamId),
    matchingMechanism: rfa.bird.level, receivedAtEastern: at(receivedOn), exerciseAtEastern: at(exerciseOn),
    // Established by `heldRfa` (saved tender + prior-team hold) and by the shared room reservation.
    rofrAvailable: true, roomReservedThroughout: true, maximumQOTendered: false,
    // Arenas (Art. XI 5(d), secondary-sourced, user-approved 2026-11-07): the 0-6 YOS maximum salary (25% of the cap).
    arenasThirdYearMax: maxSalaryFor(0, nsf.lf),
  }, { date: exerciseOn, season: next, lf: nsf.lf, calendar: buildLeagueCalendar(next), avgSalary: averageSalary(save, ctx.season) });
}

/** Owner permission is required only before a new voluntary sheet becomes binding.
 * The CBA result includes Arenas averaging, incomplete-roster charges and every other
 * signed-sheet reservation. Fulfillment/matching of an already signed sheet uses validateSheet.
 */
function validateNewSheet(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, rfa: HeldRfa,
  proposal: { playerId: string; offeringTeamId: string; salaries: number[]; mechanism?: OfferSheetMechanism | undefined }, date: string, stateOf?: SigningStateOf): OfferSheetMatchResult {
  const result = validateSheet(save, ctx, nsf, rfa, proposal, date, date, undefined, stateOf);
  const policy = checkOwnerSpendingConstraint(save, proposal.offeringTeamId, result.offeringTeam.postSalary, ctx.nextSeason);
  if (!policy.allowed) {
    result.violations.push({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED', detail: `Offering team: ${policy.reason!}` });
    result.legal = false;
  }
  return result;
}

/** Violations that concern the offering side and the sheet itself, not the prior team's ability to match. */
function offeringViolations(r: OfferSheetMatchResult, allowClosedWindow: boolean) {
  return r.violations.filter(v => !v.detail.startsWith(MATCHING_TEAM) && !(allowClosedWindow && v.code === 'SIGNING_WINDOW_CLOSED'));
}
function matchingViolations(r: OfferSheetMatchResult) {
  return r.violations.filter(v => v.detail.startsWith(MATCHING_TEAM) || v.code === 'OFFER_SHEET_INVALID');
}

/** Validate actual post-commit books against each binding obligation before a rookie write.
 * This intentionally counts the committed second-round salary even during the pure validator's
 * July deferral: SaveReader and subsequent fulfillment count that salary immediately.
 * Each replay excludes only its own reservation and retains every other sheet and exception use.
 */
export function pendingSheetCommitmentViolations(save: SaveHandle, proposed: Contract): string[] {
  const next = proposed.years[0]!.season;
  const rows = save.db.select().from(offerSheet).where(and(eq(offerSheet.offeringTeamId, proposed.teamId), eq(offerSheet.status, 'PENDING'))).all()
    .filter(row => row.terms.years[0]?.season === next);
  if (!rows.length) return [];
  const ctx = offseasonContext(save);
  const nsf = nextSeasonFinancials(save, next);
  if (!nsf) return ['Cannot establish financials for a binding offer sheet.'];
  const stateOf: SigningStateOf = (teamId, opts) => {
    const state = teamSigningState(save, teamId, next - 1, opts);
    if (teamId !== proposed.teamId) return state;
    return { ...state, books: { ...state.books,
      contracts: [...state.books.contracts, proposed],
      capHolds: state.books.capHolds.filter(h => h.playerId !== proposed.playerId),
    } };
  };
  return rows.flatMap(row => {
    const { rfa, reason } = heldRfa(save, next, row.playerId);
    if (!rfa) return [reason ?? 'Cannot establish binding restricted rights.'];
    return offeringViolations(validateSheet(save, { ...ctx, season: next - 1, nextSeason: next }, nsf, rfa, {
      playerId: row.playerId, offeringTeamId: row.offeringTeamId,
      salaries: row.terms.years.map(y => y.baseSalary), mechanism: mechanismOf(row),
    }, row.signedDate, ctx.date, row.id, stateOf), false).map(v => v.detail);
  });
}

/**
 * PHI soak fix (2026-11-16): the cheapest minimum the rollover fill can actually sign. Every free agent (generated
 * replacements included) enters the next season with yos + 1 ≥ 1, so reserving at the 0-YOS minimum let a hard-capped
 * team commit room it could never fill (seed 41 PHI: NT-MLE sheet left $8.0M for five spots at ≥ $2.19M).
 */
export function rosterFillMinimum(lf: Parameters<typeof minSalary>[1]): number { return minSalary(1, lf); }

/** Regular-season standard maximum: an RFA joining a full roster would block rollover (the CBA's offseason limit is 21). */
function seasonStandardMax(next: number): number {
  const cal = buildLeagueCalendar(next);
  return rosterLimitsOn(cal, cal.keyDates.regularSeasonStart).standardMax;
}
/** Standard contracts plus commitments that may still land (pending standard offers, open sheets as offering team, own held RFAs). */
function standardCommitments(save: SaveHandle, next: number, teamId: string, counts = rosterCounts(save, next)): number {
  const off = offseasonSettings(save);
  const pendingOffers = Object.values(off.offers ?? {}).filter(o => o.season === next && o.teamId === teamId && o.status === 'PENDING' && o.mechanism !== 'TWO_WAY_SLOT').length;
  const openSheets = offerSheetProposals(save).filter(p => p.season === next && p.offeringTeamId === teamId && p.status === 'PENDING').length
    + save.db.select().from(offerSheet).where(and(eq(offerSheet.offeringTeamId, teamId), eq(offerSheet.status, 'PENDING'))).all().length;
  // The team's own held restricted free agents may still return (QO acceptance or a match).
  // A held two-way RFA returns to a two-way slot (user ruling 2026-11-07), not a standard one.
  const heldOwn = (off.qoHeld?.[next] ?? []).filter(pid => off.qualifyingOffers?.[`${next}:${pid}`]?.teamId === teamId && !isTwoWayQo(off.qualifyingOffers[`${next}:${pid}`])).length;
  return (counts.get(teamId)?.standard ?? 0) + pendingOffers + openSheets + heldOwn;
}

/** The offer-sheet window of this cap year; dates before the cap year opens are simply outside it. */
function sheetWindowOpen(cal: ReturnType<typeof buildLeagueCalendar>, date: string): boolean {
  return date >= cal.keyDates.capYearStart && date <= cal.keyDates.capYearEnd && isActionAllowed(cal, 'OFFER_SHEET', date);
}

function immediate<T>(save: SaveHandle, fn: () => T): T {
  try {
    return save.sqlite.transaction(fn).immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
}

function parseInput(raw: unknown): OfferSheetInput {
  const o = raw as Partial<OfferSheetInput> | null;
  const bad = (msg: string) => new OffseasonError(400, 'INVALID_OFFER_SHEET', msg);
  if (!o || typeof o !== 'object') throw bad('An offer sheet body is required.');
  if (typeof o.playerId !== 'string' || !o.playerId || o.playerId.length > 64) throw bad('playerId is required.');
  const mechanism = o.mechanism ?? 'CAP_ROOM';
  if (!(OFFER_SHEET_MECHANISMS as readonly unknown[]).includes(mechanism)) throw bad('mechanism must be CAP_ROOM or NT_MLE.');
  if (o.salaries !== undefined) {
    if (!Array.isArray(o.salaries) || o.salaries.length < 2 || o.salaries.length > 4) throw bad('Offer sheets run two to four seasons.');
    if (!o.salaries.every(n => Number.isSafeInteger(n) && n >= 1 && n <= 200_000_000)) throw bad('salaries must be whole numbers of dollars.');
    return { playerId: o.playerId, years: o.salaries.length, firstYearSalary: o.salaries[0]!, raisePct: 0, mechanism, salaries: [...o.salaries] };
  }
  if (!Number.isInteger(o.years) || o.years! < 2 || o.years! > 4) throw bad('Offer sheets run two to four seasons.');
  if (!Number.isInteger(o.firstYearSalary) || o.firstYearSalary! < 1 || o.firstYearSalary! > 200_000_000) throw bad('firstYearSalary must be a whole number of dollars.');
  if (typeof o.raisePct !== 'number' || !Number.isFinite(o.raisePct) || o.raisePct < 0 || o.raisePct > 0.08) throw bad('raisePct must be between 0 and 0.08.');
  return { playerId: o.playerId, years: o.years!, firstYearSalary: o.firstYearSalary!, raisePct: o.raisePct, mechanism };
}

function userContext(save: SaveHandle) {
  const ctx = offseasonContext(save);
  if (!ctx.userTeamId) throw new OffseasonError(403, 'NO_USER_TEAM', 'This save has no managed team.');
  if (!ctx.seasonComplete || !FA_PHASES.has(ctx.phase)) throw new OffseasonError(409, 'FA_NOT_OPEN', `Free agency for ${seasonLabel(ctx.nextSeason)} opens on July 1.`);
  const nsf = nextSeasonFinancials(save, ctx.nextSeason);
  if (!nsf) throw new OffseasonError(409, 'NEXT_SEASON_FINANCIALS_MISSING', `There are no ${seasonLabel(ctx.nextSeason)} financial figures yet.`);
  return { ctx, nsf, userTeamId: ctx.userTeamId };
}

/** Propose (or idempotently repeat) an offer sheet from the user's team. The player decides on a later day. */
export function createOfferSheet(save: SaveHandle, raw: unknown): { proposal: OfferSheetProposal; applied: boolean } {
  const input = parseInput(raw);
  return immediate(save, () => {
    const { ctx, nsf, userTeamId } = userContext(save);
    const next = ctx.nextSeason;
    const { rfa, reason } = heldRfa(save, next, input.playerId);
    if (!rfa) throw new OffseasonError(409, 'OFFER_SHEET_UNAVAILABLE', reason!);
    if (rfa.entry.teamId === userTeamId) throw new OffseasonError(409, 'OWN_RESTRICTED_FREE_AGENT', 'You hold this player\'s restricted rights; offer sheets come from other teams.');
    if (pendingOfferSheet(save, input.playerId)) throw new OffseasonError(409, 'OFFER_SHEET_SIGNED', 'This player has already signed an offer sheet; the prior team is deciding whether to match.');
    const salaries = input.salaries ?? scheduleFor(input.firstYearSalary, input.years, input.raisePct);
    const mine = offerSheetProposals(save).filter(p => p.season === next && p.offeringTeamId === userTeamId && p.playerId === input.playerId);
    const pending = mine.find(p => p.status === 'PENDING');
    if (pending) {
      if (JSON.stringify(pending.salaries) === JSON.stringify(salaries) && (pending.mechanism ?? 'CAP_ROOM') === input.mechanism) return { proposal: pending, applied: false };
      throw new OffseasonError(409, 'OFFER_SHEET_PENDING', 'You already have a different pending offer sheet for this player. Withdraw it first.');
    }
    const result = validateNewSheet(save, ctx, nsf, rfa, { playerId: input.playerId, offeringTeamId: userTeamId, salaries, mechanism: input.mechanism }, ctx.date);
    // Terms may be agreed during the moratorium; the player can only sign once the offer-sheet window opens.
    const blocking = offeringViolations(result, ctx.phase === 'MORATORIUM');
    if (blocking.length) throw new OffseasonError(422, 'ILLEGAL_OFFER_SHEET', blocking.map(v => v.detail).join(' '));
    const proposal: OfferSheetProposal = { id: `osp-${next}-${userTeamId}-${input.playerId}-${mine.length + 1}`, season: next, playerId: input.playerId,
      offeringTeamId: userTeamId, priorTeamId: rfa.entry.teamId, salaries, raisePct: input.raisePct, status: 'PENDING',
      createdDate: ctx.date, decidedDate: null, explanation: null, sheetId: null, mechanism: input.mechanism };
    writeProposal(save, proposal);
    return { proposal, applied: true };
  });
}

/** Only an unsigned proposal can be withdrawn; a signed offer sheet binds the offering team. */
export function withdrawOfferSheet(save: SaveHandle, id: string): { proposal: OfferSheetProposal; applied: boolean } {
  if (typeof id !== 'string' || !id) throw new OffseasonError(400, 'INVALID_REQUEST', 'id is required.');
  return immediate(save, () => {
    const ctx = offseasonContext(save);
    const p = proposals(save)[id];
    if (!p) throw new OffseasonError(404, 'NOT_FOUND', 'Offer sheet not found.');
    if (p.offeringTeamId !== ctx.userTeamId) throw new OffseasonError(403, 'NOT_YOUR_OFFER_SHEET', 'Only your own offer sheets can be withdrawn.');
    if (p.status === 'WITHDRAWN') return { proposal: p, applied: false };
    if (p.status !== 'PENDING') throw new OffseasonError(409, 'OFFER_SHEET_CLOSED', `This offer sheet is already ${p.status.toLowerCase()}.`);
    const done: OfferSheetProposal = { ...p, status: 'WITHDRAWN', decidedDate: ctx.date, explanation: 'Withdrawn by your front office.' };
    writeProposal(save, done);
    return { proposal: done, applied: true };
  });
}

function teamNames(save: SaveHandle) {
  return new Map(save.db.select().from(team).all().map(t => [t.id, `${t.city} ${t.name}`]));
}
function notifyUser(save: SaveHandle, ctx: OffseasonContext, teamId: string, id: string, date: string, from: string, subject: string, body: string) {
  if (teamId !== ctx.userTeamId) return;
  save.db.insert(inboxMessage).values({ id, date, category: 'AGENT', from, subject, body, actions: [], read: false, resolved: false }).run();
}

/**
 * Players answer unsigned proposals made before `date`. Competing proposals for one player are
 * ranked by value to the player; the best one that meets the existing seeded, easing ask and is
 * still legal is signed and the rest are void. Signing creates the `offer_sheet` row that
 * reserves the offering team's room. Call inside the day's transaction.
 */
export function respondToOfferSheets(save: SaveHandle, model?: MarketModel): OffseasonEvent[] {
  const ctx = offseasonContext(save);
  const { date, nextSeason: next, season: s } = ctx;
  const open = offerSheetProposals(save).filter(p => p.status === 'PENDING' && p.season === next && p.createdDate < date);
  if (!open.length) return [];
  const nsf = nextSeasonFinancials(save, next);
  const cal = buildLeagueCalendar(next);
  if (!nsf || !sheetWindowOpen(cal, date)) return [];
  const market = model ?? buildMarketModel(save, s);
  const seed = savedMetaColumns(save).saveSeed;
  const profiles = playerProfiles(save, open.map(p => p.playerId), date);
  const names = teamNames(save);
  const events: OffseasonEvent[] = [];
  for (const playerId of [...new Set(open.map(p => p.playerId))].sort()) {
    const profile = profiles.get(playerId) as PlayerProfile | undefined;
    const name = profile?.name ?? playerId;
    // A missing birth date is no missing evidence: offerValue treats a null age as no multi-year premium (A3 fix, 2026-11-08).
    const value = (p: OfferSheetProposal) => (!profile ? NaN : offerValue(p.salaries, profile.age));
    const mine = open.filter(p => p.playerId === playerId)
      .sort((a, b) => (value(b) || 0) - (value(a) || 0) || a.createdDate.localeCompare(b.createdDate) || a.id.localeCompare(b.id));
    let signed: OfferSheetProposal | null = null;
    for (const p of mine) {
      const close = (status: OfferSheetProposalStatus, explanation: string, sheetId: string | null = null) => {
        writeProposal(save, { ...p, status, decidedDate: date, explanation, sheetId });
        notifyUser(save, ctx, p.offeringTeamId, `offer-sheet-reply-${p.id}`, date, `${name}'s agent`,
          `${name}: offer sheet ${status === 'SIGNED' ? 'signed' : status === 'REJECTED' ? 'declined' : 'void'}`, explanation);
      };
      if (signed) { close('VOID', `${name} signed a better offer sheet from the ${names.get(signed.offeringTeamId) ?? signed.offeringTeamId}.`); continue; }
      const { rfa, reason } = heldRfa(save, next, p.playerId);
      if (!rfa || rfa.entry.teamId !== p.priorTeamId) { close('VOID', `${name} is no longer an available restricted free agent. ${reason ?? ''}`.trim()); continue; }
      if (pendingOfferSheet(save, p.playerId)) { close('VOID', `${name} has already signed another offer sheet.`); continue; }
      if (!profile || !Number.isFinite(profile.ovr)) { close('VOID', `${name}'s decision evidence is unavailable.`); continue; }
      const salary = marketSalary(market, profile, nsf.lf);
      const ask = askingSalary(seed, next, profile, salary, diffDays(cal.keyDates.moratoriumEnd, date), minSalary(profile.nextYos, nsf.lf));
      const v = value(p);
      if (![ask, v].every(Number.isFinite)) { close('VOID', `${name}'s decision values are unavailable.`); continue; }
      if (v < ask) {
        close('REJECTED', `${name} is looking for about ${m$(ask)} a year; this offer sheet is worth ${m$(v)} a year to the player.`);
        events.push({ id: `${s}:OFFER_SHEET_REJECTED:${p.id}`, season: s, date, kind: 'OFFER_SHEET_REJECTED', entityId: p.playerId, summary: `${name} declined an offer sheet from ${p.offeringTeamId}.` });
        continue;
      }
      const result = validateNewSheet(save, ctx, nsf, rfa, p, date);
      const blocking = offeringViolations(result, false);
      if (blocking.length) { close('VOID', `No longer legal on ${date}: ${blocking.map(x => x.detail).join(' ')}`); continue; }
      // `matchDeadline` keeps the validator's receipt-based day; the delivery instant is the user-approved game constant.
      const deadline = offerSheetMatchDeadlineEastern(at(date), next)?.slice(0, 10);
      if (!deadline) { close('VOID', `No receipt-based matching deadline exists for ${date}.`); continue; }
      const sheetId = sheetIdFor(next, p.playerId);
      save.db.insert(offerSheet).values({ id: sheetId, playerId: p.playerId, offeringTeamId: p.offeringTeamId, priorTeamId: p.priorTeamId,
        terms: { type: 'OFFER_SHEET', mechanism: p.mechanism ?? 'CAP_ROOM', years: p.salaries.map((baseSalary, i) => ({ season: next + i, baseSalary, guaranteeAmount: baseSalary, optionType: 'NONE' })) },
        // The validator averages the offering team's accounting exactly when the schedule is an Arenas one.
        signedDate: date, matchDeadline: deadline, arenasProvision: result.offeringSalaryBySeason.some((x, i) => x !== p.salaries[i]), status: 'PENDING' }).run();
      close('SIGNED', `${name} signed the offer sheet: ${p.salaries.length} seasons, ${m$(p.salaries[0]!)} in year one. The ${names.get(p.priorTeamId) ?? p.priorTeamId} have until the end of ${deadline} to match. The offering team's cap room stays reserved meanwhile.`, sheetId);
      signed = p;
      events.push({ id: `${s}:OFFER_SHEET_SIGNED:${p.playerId}`, season: s, date, kind: 'OFFER_SHEET_SIGNED', entityId: p.playerId,
        summary: `${name} signed an offer sheet from ${p.offeringTeamId}; ${p.priorTeamId} may match through ${deadline}.` });
      // The user's own restricted free agent: the user must decide; nothing decides for them.
      notifyUser(save, ctx, p.priorTeamId, `offer-sheet-match-${sheetId}`, date, 'League office', `${name} signed an offer sheet: match by ${deadline}`,
        `${name} signed an offer sheet from the ${names.get(p.offeringTeamId) ?? p.offeringTeamId}: ${p.salaries.length} seasons (${p.salaries.map(m$).join(', ')}), fully guaranteed, no bonuses. ` +
        `Match or decline in Free agency by the end of ${deadline}. The calendar will not advance past ${deadline} until you decide.`);
    }
  }
  recordEvents(save, events);
  return events;
}

/**
 * Execute the prior team's decision on a signed sheet: the player signs with the matching or the
 * offering team. Every effect is atomic in the caller's transaction.
 */
function executeSheet(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, row: SheetRow, rfa: HeldRfa,
  result: OfferSheetMatchResult, match: boolean, why: string, date: string): OffseasonEvent {
  const { nextSeason: next, season: s } = ctx;
  const salaries = row.terms.years.map(y => y.baseSalary);
  const pid = row.playerId;
  const name = playerProfiles(save, [pid], date).get(pid)?.name ?? pid;
  const names = teamNames(save);
  const signingTeamId = match ? row.priorTeamId : row.offeringTeamId;
  const v = match ? result.matchingTeam : result.offeringTeam;
  const k = sheetContract(next, pid, signingTeamId, salaries, match ? rfa.bird.level : mechanismOf(row));
  if (!save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, pid), eq(freeAgent.season, next))).get()) {
    save.db.insert(freeAgent).values({ id: `fa-${next}-${pid}`, playerId: pid, season: next, type: 'RFA', priorTeamId: row.priorTeamId, birdLevel: rfa.bird.level }).run();
  }
  const signing: FaOffer = { id: row.id, season: next, playerId: pid, teamId: signingTeamId, mechanism: match ? rfa.bird.level : mechanismOf(row),
    salaries, raisePct: 0, status: 'ACCEPTED', createdDate: row.signedDate, decidedDate: date, explanation: null, contractId: k.id };
  commitSigning(save, nsf, signing, v, date, k, { deferNativeHistory: true });
  if (!match && row.arenasProvision) {
    // Art. XI 5(d): the offering team books the average salary each season; the player is paid the actual schedule.
    const total = salaries.reduce((a, b) => a + b, 0);
    const each = Math.floor(total / salaries.length);
    salaries.forEach((_, i) => {
      const hit = each + (i < total - each * salaries.length ? 1 : 0);
      save.db.update(contractYear).set({ capHit: hit, taxHit: hit }).where(eq(contractYear.id, `${k.id}-${next + i}`)).run();
    });
    save.db.update(contract).set({ offerSheetArenasAveraging: true }).where(eq(contract.id, k.id)).run();
  }
  // 1C5b2: after the sheet's last contract/year rewrite (an Arenas sheet is an explicit unsupported diagnostic).
  produceNativeSigningInTransaction(save, k.id, date);
  // The prior team's hold ends either way: replaced by the matched contract or released with the player.
  save.db.update(capHold).set({ renounced: true, renounceDate: date }).where(and(eq(capHold.playerId, pid), eq(capHold.season, next), eq(capHold.renounced, false))).run();
  const changed = save.db.update(offerSheet).set({ status: match ? 'MATCHED' : 'NOT_MATCHED' }).where(and(eq(offerSheet.id, row.id), eq(offerSheet.status, 'PENDING'))).run().changes;
  if (changed !== 1) throw new OffseasonError(409, 'OFFER_SHEET_CLOSED', 'This offer sheet was already decided.');
  if (match) {
    // Article XI 5(j): one year of consent before any trade and no trade to the offering team.
    const p = save.db.select().from(player).where(eq(player.personId, pid)).get()!;
    const year = addDays(date, 365);
    const veto = addDays(year, -1);
    save.db.update(player).set({
      implicitVetoUntil: p.implicitVetoUntil && p.implicitVetoUntil > veto ? p.implicitVetoUntil : veto,
      reacquireBlocks: [...(p.reacquireBlocks ?? []), { teamId: row.offeringTeamId, until: year }],
    }).where(eq(player.personId, pid)).run();
  }
  writeOffseasonSettings(save, off => ({ ...off,
    qoHeld: { ...off.qoHeld, [next]: (off.qoHeld?.[next] ?? []).filter(id => id !== pid) },
    qualifyingOffers: { ...off.qualifyingOffers, [`${next}:${pid}`]: { ...rfa.entry, offerSheetId: row.id, offerSheetOutcome: match ? 'MATCHED' : 'NOT_MATCHED', resolvedContractId: k.id, resolvedDate: date } },
  }));
  const kind = match ? 'OFFER_SHEET_MATCHED' : 'OFFER_SHEET_NOT_MATCHED';
  const prior = names.get(row.priorTeamId) ?? row.priorTeamId;
  const summary = match
    ? `The ${prior} matched ${name}'s offer sheet from ${row.offeringTeamId}. ${why}`
    : `The ${prior} declined to match; ${name} signs with ${row.offeringTeamId}. ${why}`;
  notifyUser(save, ctx, row.offeringTeamId, `offer-sheet-result-${row.id}`, date, 'League office',
    match ? `${name}: offer sheet matched` : `${name} joins your team`,
    match ? `${summary} Your reserved cap room is released.` : `${summary} ${salaries.length} seasons, ${m$(salaries[0]!)} in year one.`);
  const event: OffseasonEvent = { id: `${s}:${kind}:${pid}`, season: s, date, kind, entityId: pid, summary };
  recordEvents(save, [event]);
  return event;
}

/**
 * CPU prior teams exercise or let lapse their right of first refusal for sheets signed before
 * `date`. Sheets against the user's restricted free agents wait for the user's decision. If
 * neither team can legally sign a binding sheet, the day rolls back.
 */
export function resolveOfferSheets(save: SaveHandle, model?: MarketModel): OffseasonEvent[] {
  const ctx = offseasonContext(save);
  const { date, nextSeason: next } = ctx;
  const sheets = save.db.select().from(offerSheet).where(eq(offerSheet.status, 'PENDING')).all()
    .filter(r => r.signedDate < date && r.terms.years[0]?.season === next && r.priorTeamId !== ctx.userTeamId).sort((a, b) => a.id.localeCompare(b.id));
  if (!sheets.length) return [];
  const nsf = nextSeasonFinancials(save, next);
  if (!nsf) throw new OffseasonError(409, 'NEXT_SEASON_FINANCIALS_MISSING', 'A signed offer sheet cannot be resolved without next-season financial figures.');
  const market = model ?? buildMarketModel(save, ctx.season);
  const seed = savedMetaColumns(save).saveSeed;
  // Item 4: the same tiered owner budget as CPU free agency (one lookup, classified once per call).
  const ownerBudget = ownerBudgets(save, seed);
  const events: OffseasonEvent[] = [];
  for (const row of sheets) {
    const salaries = row.terms.years.map(y => y.baseSalary);
    const pid = row.playerId;
    const { rfa, reason } = heldRfa(save, next, pid);
    if (!rfa || rfa.entry.teamId !== row.priorTeamId) throw new OffseasonError(409, 'OFFER_SHEET_RIGHTS_UNAVAILABLE', `Signed offer sheet ${row.id}: ${reason ?? 'prior-team rights changed.'}`);
    const result = validateSheet(save, ctx, nsf, rfa, { playerId: pid, offeringTeamId: row.offeringTeamId, salaries, mechanism: mechanismOf(row) }, row.signedDate, date, row.id);
    const matchViolations = matchingViolations(result);
    const avg = salaries.reduce((a, b) => a + b, 0) / salaries.length;
    const profile = playerProfiles(save, [pid], date).get(pid);
    const estimate = profile ? marketSalary(market, profile, nsf.lf) : NaN;
    const st = teamSigningState(save, row.priorTeamId, ctx.season);
    const payroll = teamSalary({ ...st.books, contracts: [...st.books.contracts, sheetContract(next, pid, row.priorTeamId, salaries, rfa.bird.level)], capHolds: [] }, next, nsf.lf, { offseason: false });
    const budget = ownerBudget(next, row.priorTeamId, nsf.lf.tax);
    const standard = rosterCounts(save, next).get(row.priorTeamId)?.standard ?? 0;
    let match = false;
    let why: string;
    if (matchViolations.length) why = `Matching would be illegal: ${matchViolations.map(v => v.detail).join(' ')}`;
    else if (standard + 1 > seasonStandardMax(next)) why = `Matching would exceed the ${seasonStandardMax(next)}-player regular-season standard roster maximum.`;
    else if (!Number.isFinite(estimate) || avg > estimate * CPU_MATCH_PREMIUM) why = `The sheet's ${m$(avg)} average is above what the front office values the player at.`;
    else if (payroll > budget) why = 'Matching would exceed the owner budget.';
    // GATE-8 soak fix (2026-11-16): under a hard cap, matching must leave room for minimum contracts in every open
    // roster spot, or the rollover fill cannot reach 14 standard players.
    else if (result.matchingTeam.hardCapAfter !== 'NONE' && payroll + Math.max(0, 14 - standard - 1) * rosterFillMinimum(nsf.lf) > hardCapLine(result.matchingTeam.hardCapAfter, nsf.lf))
      why = `Matching would leave no room under the ${result.matchingTeam.hardCapAfter} hard cap to fill the roster to 14 with minimum contracts.`;
    else { match = true; why = `Matched with ${rfa.bird.level} rights.`; }
    if (!match && (!result.offeringTeam.legal || result.violations.some(x => x.code === 'OFFER_SHEET_INVALID'))) {
      throw new OffseasonError(409, 'OFFER_SHEET_UNSIGNABLE', `Neither team can currently sign binding offer sheet ${row.id}: ${result.violations.map(x => x.detail).join(' ')}`);
    }
    events.push(executeSheet(save, ctx, nsf, row, rfa, result, match, why, date));
  }
  return events;
}

export interface LapsedOfferSheet {
  id: string;
  playerId: string;
  offeringTeamId: string;
  priorTeamId: string;
  /** PROPOSAL: unsigned, answered by no one. SIGNED: a signed sheet whose prior team had not decided. */
  stage: 'PROPOSAL' | 'SIGNED';
  /** Cap room the signed sheet held for the offering team, released by the lapse (0 for a proposal). */
  releasedReservation: number;
  user: boolean;
}

/**
 * Rollover transition (user ruling 2026-11-07): every next-season offer sheet still pending lapses,
 * because no later offseason day exists to answer or decide it.
 *  - An unsigned proposal becomes LAPSED.
 *  - A signed sheet awaiting a CPU prior team's decision ends with no signing (row status WITHDRAWN,
 *    the schema's closed non-signing state; the event says LAPSED). Its `OFFER_SHEET_ROOM_RESERVED`
 *    hold, and an NT-MLE sheet's exception and First Apron reservation, end with it, since every book
 *    builder reads them from PENDING rows only. The player stays a held restricted free agent of the
 *    prior team; on October 1 the QO acceptance convention can then apply to him (see `prepareRollover`).
 *  - A signed sheet against the user's own restricted free agent is never decided for the user: it
 *    stays pending and keeps its readable `OFFER_SHEET_MATCH_DECISION` blocker.
 * Deterministic (ids sorted). Call inside the rollover transaction or its rolled-back preview.
 */
export function lapsePendingOfferSheets(save: SaveHandle, ctx: OffseasonContext): LapsedOfferSheet[] {
  const { nextSeason: next, season: s, date } = ctx;
  const out: LapsedOfferSheet[] = [];
  const events: OffseasonEvent[] = [];
  const why = `Lapsed undecided: ${seasonLabel(next)} training camp opened first (user ruling 2026-11-07).`;
  for (const p of offerSheetProposals(save).filter(p => p.season === next && p.status === 'PENDING').sort((a, b) => a.id.localeCompare(b.id))) {
    writeProposal(save, { ...p, status: 'LAPSED', decidedDate: date, explanation: `${why} The player never answered this proposal.` });
    notifyUser(save, ctx, p.offeringTeamId, `offer-sheet-lapsed-${p.id}`, date, 'League office', `Offer sheet to ${p.playerId} lapsed`, `${why} The player never answered this proposal.`);
    events.push({ id: `${s}:OFFER_SHEET_LAPSED:${p.id}`, season: s, date, kind: 'OFFER_SHEET_LAPSED', entityId: p.playerId,
      summary: `${p.offeringTeamId}'s unsigned offer sheet to ${p.playerId} (${p.id}, made ${p.createdDate}) lapsed unanswered at rollover.` });
    out.push({ id: p.id, playerId: p.playerId, offeringTeamId: p.offeringTeamId, priorTeamId: p.priorTeamId, stage: 'PROPOSAL', releasedReservation: 0, user: p.offeringTeamId === ctx.userTeamId });
  }
  const reservations = new Map(offerSheetReservations(save, next).map(r => [r.sheetId, r.amount]));
  const signed = save.db.select().from(offerSheet).where(eq(offerSheet.status, 'PENDING')).all()
    .filter(r => r.terms.years[0]?.season === next && r.priorTeamId !== ctx.userTeamId).sort((a, b) => a.id.localeCompare(b.id));
  for (const row of signed) {
    const changed = save.db.update(offerSheet).set({ status: 'WITHDRAWN' }).where(and(eq(offerSheet.id, row.id), eq(offerSheet.status, 'PENDING'))).run().changes;
    if (changed !== 1) throw new OffseasonError(409, 'OFFER_SHEET_CLOSED', `Offer sheet ${row.id} was already decided.`);
    const released = reservations.get(row.id) ?? 0;
    const k = `${next}:${row.playerId}`;
    writeOffseasonSettings(save, off => off.qualifyingOffers?.[k]
      ? { ...off, qualifyingOffers: { ...off.qualifyingOffers, [k]: { ...off.qualifyingOffers[k]!, offerSheetId: row.id, offerSheetOutcome: 'LAPSED', resolvedDate: date } } }
      : off);
    notifyUser(save, ctx, row.offeringTeamId, `offer-sheet-lapsed-${row.id}`, date, 'League office', `Offer sheet for ${row.playerId} lapsed`,
      `${why} The ${row.priorTeamId} had not decided whether to match, so no contract was signed. Your reserved cap room (${m$(released)}) is released.`);
    events.push({ id: `${s}:OFFER_SHEET_LAPSED:${row.id}`, season: s, date, kind: 'OFFER_SHEET_LAPSED', entityId: row.playerId,
      summary: `${row.playerId}'s signed offer sheet from ${row.offeringTeamId} (${row.id}, signed ${row.signedDate}) lapsed undecided by ${row.priorTeamId} at rollover; `
        + `no contract was signed and the offering team's reserved ${m$(released)} (${mechanismOf(row)}) is released.` });
    out.push({ id: row.id, playerId: row.playerId, offeringTeamId: row.offeringTeamId, priorTeamId: row.priorTeamId, stage: 'SIGNED', releasedReservation: released, user: row.offeringTeamId === ctx.userTeamId });
  }
  recordEvents(save, events);
  return out;
}

/** The user's restricted free agents with a signed sheet whose matching deadline is today or earlier. Read-only. */
export function userMatchDecisionsDue(save: SaveHandle, ctx: OffseasonContext = offseasonContext(save)): SheetRow[] {
  if (!ctx.userTeamId) return [];
  return save.db.select().from(offerSheet).where(and(eq(offerSheet.priorTeamId, ctx.userTeamId), eq(offerSheet.status, 'PENDING'))).all()
    .filter(r => r.matchDeadline <= ctx.date);
}

/** The user matches (keeps the player) or declines (the player joins the offering team). Never automatic. */
export function decideOfferSheetMatch(save: SaveHandle, sheetId: string, raw: unknown): { applied: boolean; outcome: 'MATCHED' | 'NOT_MATCHED' } {
  const body = raw as { match?: unknown; expectedSalaries?: unknown } | null;
  if (typeof sheetId !== 'string' || !sheetId || sheetId.length > 200) throw new OffseasonError(400, 'INVALID_REQUEST', 'sheetId is required.');
  if (!body || typeof body.match !== 'boolean') throw new OffseasonError(400, 'INVALID_REQUEST', 'match must be true or false.');
  if (!Array.isArray(body.expectedSalaries) || !body.expectedSalaries.every(n => Number.isSafeInteger(n))) {
    throw new OffseasonError(400, 'INVALID_REQUEST', 'expectedSalaries must restate the sheet\'s salary schedule.');
  }
  const match = body.match;
  const expected = body.expectedSalaries as number[];
  return immediate(save, () => {
    const { ctx, nsf, userTeamId } = userContext(save);
    const row = save.db.select().from(offerSheet).where(eq(offerSheet.id, sheetId)).get();
    if (!row) throw new OffseasonError(404, 'NOT_FOUND', 'Offer sheet not found.');
    if (row.priorTeamId !== userTeamId) throw new OffseasonError(403, 'NOT_YOUR_RIGHTS', 'Only the prior team can match an offer sheet.');
    const outcome = match ? 'MATCHED' : 'NOT_MATCHED';
    if (row.status !== 'PENDING') {
      if (row.status === outcome) return { applied: false, outcome };
      throw new OffseasonError(409, 'OFFER_SHEET_CLOSED', `This offer sheet is already ${row.status.toLowerCase().replace('_', ' ')}.`);
    }
    const salaries = row.terms.years.map(y => y.baseSalary);
    if (JSON.stringify(salaries) !== JSON.stringify(expected)) throw new OffseasonError(409, 'STALE_OFFER_SHEET', 'The sheet terms differ from what you reviewed. Reload and decide again.');
    if (ctx.date < row.signedDate || ctx.date > row.matchDeadline) {
      throw new OffseasonError(409, 'MATCH_WINDOW_CLOSED', `The matching window runs ${row.signedDate} through ${row.matchDeadline}.`);
    }
    const { rfa, reason } = heldRfa(save, ctx.nextSeason, row.playerId);
    if (!rfa || rfa.entry.teamId !== userTeamId) throw new OffseasonError(409, 'OFFER_SHEET_RIGHTS_UNAVAILABLE', reason ?? 'Your restricted rights changed.');
    const result = validateSheet(save, ctx, nsf, rfa, { playerId: row.playerId, offeringTeamId: row.offeringTeamId, salaries, mechanism: mechanismOf(row) }, row.signedDate, ctx.date, row.id);
    if (match) {
      const v = matchingViolations(result);
      if (v.length) throw new OffseasonError(422, 'ILLEGAL_MATCH', `Matching is not legal: ${v.map(x => x.detail).join(' ')} You may decline instead.`);
      executeSheet(save, ctx, nsf, row, rfa, result, true, `Matched with ${rfa.bird.level} rights by your front office.`, ctx.date);
    } else {
      const v = offeringViolations(result, false);
      if (v.length) throw new OffseasonError(409, 'OFFER_SHEET_UNSIGNABLE', `The offering team cannot currently sign this sheet: ${v.map(x => x.detail).join(' ')}`);
      executeSheet(save, ctx, nsf, row, rfa, result, false, 'Your front office declined to match.', ctx.date);
    }
    return { applied: true, outcome };
  });
}

/** Signed sheets against the user's restricted free agents, with exact terms and both outcomes' consequences. GET-safe. */
export function incomingOfferSheets(save: SaveHandle, ctx: OffseasonContext): IncomingOfferSheetDto[] {
  if (!ctx.userTeamId) return [];
  const nsf = nextSeasonFinancials(save, ctx.nextSeason);
  const names = teamNames(save);
  return save.db.select().from(offerSheet).where(and(eq(offerSheet.priorTeamId, ctx.userTeamId), eq(offerSheet.status, 'PENDING'))).all()
    .sort((a, b) => a.matchDeadline.localeCompare(b.matchDeadline) || a.id.localeCompare(b.id)).map(row => {
      const salaries = row.terms.years.map(y => y.baseSalary);
      const { rfa, reason } = heldRfa(save, ctx.nextSeason, row.playerId);
      const hold = save.db.select().from(capHold).where(and(eq(capHold.playerId, row.playerId), eq(capHold.teamId, ctx.userTeamId!),
        eq(capHold.season, ctx.nextSeason), eq(capHold.renounced, false))).get();
      let matchDto: IncomingOfferSheetDto['match'] = { legal: false, violations: [reason ?? 'Financial figures are unavailable.'], mechanism: null, preSalary: null, postSalary: null, capRoomAfter: null, hardCapAfter: null, hardCapLine: null };
      if (rfa && nsf && ctx.date >= row.signedDate) {
        const r = validateSheet(save, ctx, nsf, rfa, { playerId: row.playerId, offeringTeamId: row.offeringTeamId, salaries, mechanism: mechanismOf(row) }, row.signedDate, ctx.date, row.id);
        const v = matchingViolations(r);
        matchDto = { legal: v.length === 0, violations: v.map(x => x.detail), mechanism: rfa.bird.level,
          preSalary: r.matchingTeam.preSalary, postSalary: r.matchingTeam.postSalary, capRoomAfter: Math.max(0, nsf.lf.cap - r.matchingTeam.postSalary),
          hardCapAfter: r.matchingTeam.hardCapAfter, hardCapLine: r.matchingTeam.hardCapAfter === 'NONE' ? null : hardCapLine(r.matchingTeam.hardCapAfter, nsf.lf) };
      }
      return { sheetId: row.id, playerId: row.playerId, playerName: playerProfiles(save, [row.playerId], ctx.date).get(row.playerId)?.name ?? row.playerId,
        offeringTeamId: row.offeringTeamId, offeringTeamName: names.get(row.offeringTeamId) ?? row.offeringTeamId, salaries, signedDate: row.signedDate,
        matchDeadline: row.matchDeadline, dueToday: row.matchDeadline <= ctx.date, projected: nsf?.source === 'PROJECTED',
        match: matchDto, decline: { capHoldReleased: hold?.amount ?? null } };
    });
}

/**
 * CPU front offices make offer sheets (see `CPU_SHEET_POLICY`) inside the day's
 * transaction, after today's answers; players answer them on a later day. Each draw is seeded by
 * save, season, day, team and player, and each day is evaluated at most once, so reloads and
 * replays never reroll.
 */
export function cpuOfferSheets(save: SaveHandle, model?: MarketModel): number {
  const ctx = offseasonContext(save);
  const { date, nextSeason: next, season: s } = ctx;
  const cal = buildLeagueCalendar(next);
  const nsf = nextSeasonFinancials(save, next);
  const off = offseasonSettings(save);
  if (!nsf || !sheetWindowOpen(cal, date)) return 0;
  if (off.cpuOfferSheetLastDate && date <= off.cpuOfferSheetLastDate) return 0;
  const held = [...new Set(off.qoHeld?.[next] ?? [])].sort();
  const all = offerSheetProposals(save).filter(p => p.season === next);
  const candidates = held.filter(pid => heldRfa(save, next, pid).rfa && !pendingOfferSheet(save, pid)
    && !all.some(p => p.playerId === pid && p.status === 'PENDING' && p.offeringTeamId !== ctx.userTeamId));
  const created: OfferSheetProposal[] = [];
  const events: OffseasonEvent[] = [];
  if (!candidates.length) return 0; // Nothing to draw, so nothing can be rerolled.
  {
    const market = model ?? buildMarketModel(save, s);
    const seed = savedMetaColumns(save).saveSeed;
    const ownerBudget = ownerBudgets(save, seed);
    const profiles = playerProfiles(save, candidates, date);
    const daysOpen = diffDays(cal.keyDates.moratoriumEnd, date) + 1;
    const priced = candidates.flatMap(pid => {
      const p = profiles.get(pid);
      if (!p || !Number.isFinite(p.ovr)) return [];
      const est = marketSalary(market, p, nsf.lf);
      const min = minSalary(p.nextYos, nsf.lf);
      if (!Number.isFinite(est) || est < min * CPU_SHEET_POLICY.minValueMultiple) return [];
      return [{ pid, p, est, salary: Math.max(min, up1000(est * PUBLIC_DEMAND * askEase(daysOpen, p.ovr))) }];
    }).sort((a, b) => b.est - a.est || a.pid.localeCompare(b.pid));
    const order = new Rng(deriveSeed(seed, 'cpu-offer-sheet-order', next, date));
    const teams = save.db.select({ id: team.id }).from(team).all().map(t => t.id).filter(id => id !== ctx.userTeamId).sort();
    for (let i = teams.length - 1; i > 0; i--) { const j = order.nextInt(0, i); [teams[i], teams[j]] = [teams[j]!, teams[i]!]; }
    const claimed = new Set<string>();
    // Team signing states memoized for this draw (Item 10 perf), cleared on every write below; the
    // validator never mutates them (deep-frozen, so a future mutation would throw, not diverge).
    const signingStates = new Map<string, SigningTeamState>();
    const stateOf: SigningStateOf = (teamId, opts) => {
      const key = `${teamId}|${opts?.excludeOfferSheetId ?? ''}`;
      return signingStates.get(key) ?? signingStates.set(key, freezeDeep(teamSigningState(save, teamId, s, opts))).get(key)!;
    };
    const max = seasonStandardMax(next);
    // Counts change only through signings, which never happen inside this function.
    const counts = rosterCounts(save, next);
    for (const teamId of teams) {
      // One open sheet per CPU team at a time, and never past the regular-season standard maximum.
      if (all.some(p => p.offeringTeamId === teamId && p.status === 'PENDING') || created.some(p => p.offeringTeamId === teamId)) continue;
      if (save.db.select().from(offerSheet).where(and(eq(offerSheet.offeringTeamId, teamId), eq(offerSheet.status, 'PENDING'))).get()) continue;
      if (standardCommitments(save, next, teamId, counts) + 1 > max) continue;
      for (const c of priced) {
        const { rfa } = heldRfa(save, next, c.pid);
        if (!rfa || rfa.entry.teamId === teamId || claimed.has(c.pid)) continue;
        const tried = all.filter(p => p.offeringTeamId === teamId && p.playerId === c.pid);
        const last = tried.map(p => p.decidedDate ?? p.createdDate).sort().at(-1);
        if (tried.length >= CPU_SHEET_POLICY.maxAttempts || (last && diffDays(last, date) < CPU_SHEET_POLICY.retryDays)) continue;
        if (new Rng(deriveSeed(seed, 'cpu-offer-sheet', next, date, teamId, c.pid)).nextFloat() >= CPU_SHEET_POLICY.interest) continue;
        const lowService = c.p.nextYos === 1 || c.p.nextYos === 2;
        const years = lowService ? 2 : 3;
        const raise = lowService ? 0 : 0.05;
        // Art. XI 5(d): a one/two-YOS sheet's year one may not exceed the NT-MLE.
        const price = lowService ? Math.min(c.salary, nsf.lf.ntMLE) : c.salary;
        // Cap room first; otherwise the team's available Non-Taxpayer MLE (user-approved 2026-11-07),
        // at the same public ask up to the exception's usable amount.
        let mechanism: OfferSheetMechanism = 'CAP_ROOM';
        let salaries = scheduleFor(price, years, raise);
        if (offeringViolations(validateNewSheet(save, ctx, nsf, rfa, { playerId: c.pid, offeringTeamId: teamId, salaries }, date, stateOf), false).length) {
          const usable = Math.floor((nsf.lf.ntMLE - (stateOf(teamId).exceptionUsed.NT_MLE ?? 0)) / 1000) * 1000;
          if (usable < minSalary(c.p.nextYos, nsf.lf)) continue;
          mechanism = 'NT_MLE';
          salaries = scheduleFor(Math.min(price, usable), years, raise);
          if (offeringViolations(validateNewSheet(save, ctx, nsf, rfa, { playerId: c.pid, offeringTeamId: teamId, salaries, mechanism }, date, stateOf), false).length) continue;
        }
        const st = stateOf(teamId);
        const reserved = st.books.capHolds.filter(h => h.playerId.startsWith('offer-sheet:')).reduce((a, h) => a + h.amount, 0);
        const payroll = teamSalary({ ...st.books, capHolds: [] }, next, nsf.lf, { offseason: false }) + reserved + salaries[0]!;
        if (payroll > ownerBudget(next, teamId, nsf.lf.tax)) continue;
        // Same hard-cap roster reserve as matching: an NT-MLE sheet hard-caps the team at the First Apron.
        const capAfter = mechanism === 'NT_MLE' && st.hardCap !== 'APRON2' ? 'APRON1' : st.hardCap;
        if (capAfter && capAfter !== 'NONE' && payroll + Math.max(0, 14 - standardCommitments(save, next, teamId, counts) - 1) * rosterFillMinimum(nsf.lf) > hardCapLine(capAfter, nsf.lf)) continue;
        const funding = mechanism === 'NT_MLE' ? 'its Non-Taxpayer MLE (hard-capped at the First Apron)' : 'cap room';
        const rationale = `Market estimate ${m$(c.est)} (at least ${CPU_SHEET_POLICY.minValueMultiple}× the minimum); offered ${salaries[0] === c.salary ? 'the public expected ask' : `${m$(salaries[0]!)} against a public expected ask of ${m$(c.salary)}`} from ${funding} within the owner budget.`;
        const proposal: OfferSheetProposal = { id: `osp-${next}-${teamId}-${c.pid}-${tried.length + 1}`, season: next, playerId: c.pid, offeringTeamId: teamId,
          priorTeamId: rfa.entry.teamId, salaries, raisePct: lowService ? 0 : 0.05, status: 'PENDING', createdDate: date, decidedDate: null,
          explanation: null, sheetId: null, rationale, mechanism };
        writeProposal(save, proposal);
        signingStates.clear(); // a write: every memoized team state is re-read
        created.push(proposal);
        claimed.add(c.pid);
        events.push({ id: `${s}:CPU_OFFER_SHEET:${proposal.id}`, season: s, date, kind: 'CPU_OFFER_SHEET', entityId: c.pid,
          summary: `${teamId} proposed an offer sheet to ${c.p.name} (${rfa.entry.teamId}): ${salaries.length} seasons, ${m$(salaries[0]!)} in year one. ${rationale}` });
        break;
      }
    }
  }
  writeOffseasonSettings(save, o => ({ ...o, cpuOfferSheetLastDate: date }), events);
  return created.length;
}
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
