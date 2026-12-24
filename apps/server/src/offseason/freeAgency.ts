import { assignArrivalJersey } from '../history/jerseyRetirement.js';
import { PriorityReader } from '../contracts/playerPriorities.js';
import { parsePromiseTerms, promiseDisclosure, recordContractPromise, reputationOf, reputationTiebreak, type PromiseTerms } from '../contracts/contractPromises.js';
import { unsignedFirstRoundHolds } from '../draft/holds.js';
import { produceNativeSigningInTransaction } from '../contracts/nativeHistoryWriters.js';
import {
  birdLevel,
  buildLeagueCalendar,
  capHit,
  capHoldAmount,
  exceptionRules,
  mechanismTermLimits,
  minSalary,
  stricterHardCap,
  teamSalary,
  validateSigning,
  type BirdRightsLevel,
  type Contract,
  type SigningExceptionType,
  type SigningPlayer,
  type SigningTeamState,
  type SigningValidationResult,
} from '@nba/cba';
import { addDays, diffDays } from '@nba/core';
import {
  capException,
  capHold,
  contract,
  contractYear,
  freeAgent,
  inboxMessage,
  offerSheet,
  player,
  playerSeasonStats,
  rosterSlot,
  saveMeta,
  team,
  teamSeasonSnapshot,
  type SaveHandle,
} from '@nba/schema';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { SaveReader } from '../save/readModel.js';
import { ExtensionCommitmentError, readAcceptedCommitments } from '../save/extensionCommitments.js';
import { averageSalary, nextSeasonFinancials, type NextSeasonFinancials } from './financials.js';
import { ownerBudgets } from './cpuBudget.js';
import { ASK_DEMAND, askEase, askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, PROVE_IT, proveItMaxYears, PUBLIC_DEMAND, type MarketModel, type PlayerProfile } from './market.js';
import { offerSheetReservations } from '../save/offerSheetReservations.js';
import { heldRfa, incomingOfferSheets, offerSheetProposals, pendingOfferSheet } from './offerSheets.js';
import { checkOwnerSpendingConstraint, ownerSpendingConstraintCheckerWithFinancials } from '../franchise/ownerService.js';
import { tenDayEndedBefore } from '../roster/tenDayExpiry.js';
import { personNames } from '../roster/hardshipAlerts.js';
import { getCoachProfile } from '../coaching/coachService.js';
import { loadTactics } from '../save/gamePlan.js';
import { marketSchemeFits } from './marketScouting.js';
import { offseasonContext, seasonLabel, type OffseasonContext } from './options.js';
import { expiringContracts, isTendered, qoLedger, savedQoSupportsPrior } from './qualifyingOffers.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { OffseasonError, type FreeAgencyDto, type RivalFreeAgencyOffer, type RivalFreeAgencyOfferHistory } from './types.js';
import { AGENCIES, agencyLeverage } from '../agencies/service.js';
import { erf, interestBandOf, type InterestBand } from '../contracts/extensionDecisions.js';
import { savedMetaRow, savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Free agency, part 1. Runs inside the current season row during the offseason phases; every
 * contract it writes starts next season. Expirations happen once on July 1 (stable event ids),
 * offers persist in `settings.offseason.offers`, players answer on later calendar days (never on
 * a GET), and an accepted offer is revalidated with @nba/cba `validateSigning` and committed with
 * its contract, roster slot, exception usage, hard cap and inbox effects in one transaction.
 */

export const SUPPORTED_MECHANISMS = ['CAP_ROOM', 'FULL_BIRD', 'EARLY_BIRD', 'NON_BIRD', 'NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE', 'MINIMUM', 'TWO_WAY_SLOT'] as const;
/** CBA: two-way contracts are for players with fewer than four years of service. Not checked by validateSigning. */
export const TWO_WAY_MAX_YOS = 3;
export type SupportedMechanism = (typeof SUPPORTED_MECHANISMS)[number];
const EXCEPTION_TYPES: ReadonlySet<string> = new Set<SigningExceptionType>(['NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE', 'MINIMUM']);
export const FA_PHASES: ReadonlySet<string> = new Set(['MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE']);

/** LAPSED: still pending when the offseason ended; the player could no longer answer (rollover). */
export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'WITHDRAWN' | 'VOID' | 'LAPSED';
export interface FaOffer {
  id: string;
  season: number;
  playerId: string;
  teamId: string;
  mechanism: SupportedMechanism;
  salaries: number[];
  raisePct: number;
  status: OfferStatus;
  createdDate: string;
  decidedDate: string | null;
  explanation: string | null;
  contractId: string | null;
  /** Plan 2 step 2: optional minutes promise, written with the contract on acceptance. */
  promise?: PromiseTerms | null;
}
export interface OfferInput {
  playerId: string;
  mechanism: SupportedMechanism;
  years: number;
  firstYearSalary: number;
  raisePct: number;
  promise?: PromiseTerms | null;
}

const m$ = (n: number) => `$${(n / 1e6).toFixed(2)}M`;

/** Lower bound of the Bird clock from this save's contract history (DERIVED: the import has no earlier tenure). */
export function birdClock(c: { startSeason: number; type: string }, season: number): { seasons: number; level: Exclude<BirdRightsLevel, 'NONE'> } {
  const seasons = Math.max(1, season - c.startSeason + 1 + (c.type === 'VETERAN_EXTENSION' || c.type === 'ROOKIE_EXTENSION' ? 1 : 0));
  return { seasons, level: birdLevel(seasons) };
}

/** Salary schedule: raises are a percentage of the first-year salary, as the CBA computes them. */
export function scheduleFor(first: number, years: number, raisePct: number): number[] {
  return Array.from({ length: years }, (_, i) => Math.round(first * (1 + raisePct * i)));
}

// ── Expirations (July 1) ────────────────────────────────────────────────────

/** Contracts with a current-season year and no live next-season year expire. Call inside the day's transaction. */
export function expireContracts(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials | null): OffseasonEvent[] {
  const { season: s, nextSeason: next, date } = ctx;
  const id = `${s}:EXPIRATIONS`;
  if (offseasonSettings(save).events?.[id]) return [];
  const expiring = expiringContracts(save, s);
  const avg = averageSalary(save, s);
  const events: OffseasonEvent[] = [];
  const held: string[] = [];
  const userLines: string[] = [];
  // Older saves can retain a listing lock after the temporary roster slot has already gone.
  const endedTenDayListings = new Map(save.db.select({ listing: freeAgent, c: contract }).from(freeAgent)
    .innerJoin(contract, eq(freeAgent.signedContractId, contract.id)).where(eq(freeAgent.season, next)).all()
    .filter(({ listing, c }) => c.playerId === listing.playerId && tenDayEndedBefore(c, date))
    .map(({ listing, c }) => [listing.id, c.id]));
  for (const { y, c, nextYos, qoEligible, rookieScaleExpiration: rookie } of expiring) {
    const tendered = qoEligible && isTendered(save, next, c.playerId);
    const bird = birdClock(c, s);
    // Reuse a listing closed by this contract or by a now-ended 10-day for the same player.
    const existingFa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, c.playerId), eq(freeAgent.season, next))).get();
    if (existingFa && existingFa.signedContractId !== c.id && !endedTenDayListings.has(existingFa.id)) {
      const name = personNames(save, [c.playerId]).get(c.playerId) ?? 'the affected player';
      throw new OffseasonError(409, 'EXPIRATION_FA_CONFLICT', `The upcoming free-agent listing for ${name} does not belong to the expiring contract.`);
    }
    save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, c.playerId)).run();
    if (tendered) {
      // Restricted rights hold no listing until the QO/offer-sheet writers create it; drop the stale closed one.
      if (existingFa) save.db.delete(freeAgent).where(eq(freeAgent.id, existingFa.id)).run();
      const saved = qoLedger(save)[`${next}:${c.playerId}`]?.offer;
      // Supported restricted rights carry a cap hold while the player considers the tender.
      // GAME-rule tenders (user ruling 2026-11-07) are supported for the contract type they were computed for.
      if (nsf && savedQoSupportsPrior(saved, c.type) && saved?.july1Terms &&
        [saved.july1Terms.baseSalary, saved.july1Terms.likelyBonus].every(n => Number.isFinite(n) && n >= 0)) {
        const amount = capHoldAmount({ kind: rookie ? 'ROOKIE_SCALE_FA' : bird.level, priorSalary: y.baseSalary, yos: nextYos,
          qualifyingOffer: saved.july1Terms.baseSalary + saved.july1Terms.likelyBonus }, { lf: nsf.lf, avgSalary: avg });
        save.db.insert(capHold).values({ id: `hold-${next}-${c.playerId}`, teamId: c.teamId, playerId: c.playerId,
          kind: rookie ? 'ROOKIE_SCALE_FA' : bird.level, amount, season: next, renounced: false }).run();
      }
      held.push(c.playerId);
      events.push({ id: `${s}:QO_HELD:${c.playerId}`, season: s, date, kind: 'QO_HELD', entityId: c.playerId,
        summary: `${c.playerId}: restricted free agent (qualifying offer tendered by ${c.teamId}). The player may accept a supported saved STANDARD tender or sign an offer sheet through the calendar. Restricted rights remain held until one resolves.` });
    } else {
      let holdId: string | null = null;
      // Two-way contracts carry no cap hold (their salary never counts against the cap).
      if (nsf && c.type !== 'TWO_WAY') {
        holdId = `hold-${next}-${c.playerId}`;
        const amount = capHoldAmount({ kind: rookie ? 'ROOKIE_SCALE_FA' : bird.level, priorSalary: y.baseSalary, yos: nextYos, priorWasMinimum: c.type === 'MINIMUM' }, { lf: nsf.lf, avgSalary: avg });
        save.db.insert(capHold).values({ id: holdId, teamId: c.teamId, playerId: c.playerId, kind: rookie ? 'ROOKIE_SCALE_FA' : bird.level, amount, season: next, renounced: false }).run();
      }
      const rights = { type: 'UFA' as const, priorTeamId: c.teamId, birdLevel: bird.level, capHoldId: holdId, signedContractId: null };
      // An in-season waived signing closes an already-created upcoming listing. Its expiration reopens that identity.
      if (existingFa) save.db.update(freeAgent).set(rights).where(eq(freeAgent.id, existingFa.id)).run();
      else save.db.insert(freeAgent).values({ id: `fa-${next}-${c.playerId}`, playerId: c.playerId, season: next, ...rights }).run();
      events.push({ id: `${s}:EXPIRE:${c.playerId}`, season: s, date, kind: 'EXPIRE', entityId: c.playerId,
        summary: `${c.playerId}: contract with ${c.teamId} expired; unrestricted free agent with ${bird.level} rights (DERIVED clock: ${bird.seasons} season(s)).` });
    }
    if (c.teamId === ctx.userTeamId) userLines.push(`${c.playerId}${tendered ? ' (restricted: qualifying offer tendered, rights held)' : ''}`);
  }
  for (const [listingId, contractId] of endedTenDayListings) {
    save.db.update(freeAgent).set({ signedContractId: null })
      .where(and(eq(freeAgent.id, listingId), eq(freeAgent.signedContractId, contractId))).run();
  }
  if (held.length) writeOffseasonSettings(save, (off) => ({ ...off, qoHeld: { ...off.qoHeld, [next]: held } }));
  events.push({ id, season: s, date, kind: 'EXPIRATIONS', summary: `${expiring.length} contract(s) expired; ${held.length} held for qualifying offers.` });
  if (ctx.userTeamId) {
    const names = playerProfiles(save, userLines.map((l) => l.split(' ')[0]!), date);
    save.db.insert(inboxMessage).values({
      id: `expirations-${s}`, date, category: 'LEAGUE', from: 'League office',
      subject: `${seasonLabel(next)} cap year opens: ${userLines.length} of your contracts expired`,
      body: userLines.length
        ? `${userLines.map((l) => { const [pid, ...rest] = l.split(' '); return `${names.get(pid!)?.name ?? pid}${rest.length ? ` ${rest.join(' ')}` : ''}`; }).join('\n')}\n\nYour own free agents carry cap holds until you sign or renounce them. Bird rights are derived from this save's contract history. Restricted free agents (qualifying offer tendered) stay off the open market: they may accept the qualifying offer or sign an offer sheet, which their prior team may match.`
        : 'None of your contracts expired.',
      actions: [], read: false, resolved: false,
    }).run();
  }
  return events;
}

// ── Signing inputs ──────────────────────────────────────────────────────────

function priorSalary(save: SaveHandle, playerId: string, s: number): number | undefined {
  return save.db.select({ y: contractYear }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contract.playerId, playerId), eq(contractYear.season, s))).get()?.y.baseSalary;
}

export function teamSigningState(save: SaveHandle, teamId: string, s: number, opts: { excludeOfferSheetId?: string; rookieScale?: readonly (readonly number[])[] } = {}): SigningTeamState {
  const next = s + 1;
  const reader = new SaveReader(save);
  const accepted = readAcceptedCommitments(save, { teamId });
  if (accepted.blockers.length) throw new ExtensionCommitmentError(accepted.blockers);
  const committedPlayers = new Set(accepted.commitments.filter(c => !c.terminated && c.schedule.some(y => y.season === next)).map(c => c.playerId));
  const draftHolds = unsignedFirstRoundHolds(save, teamId, next, opts.rookieScale);
  if (draftHolds.some(h => h.amount === null)) throw new OffseasonError(409, 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE', 'Unsigned first-round rights require the applicable rookie-scale cap hold. Salary authority is unavailable.');
  const holds = save.db.select({ h: capHold, fa: freeAgent }).from(capHold).leftJoin(freeAgent, eq(freeAgent.capHoldId, capHold.id))
    .where(and(eq(capHold.teamId, teamId), eq(capHold.season, next), eq(capHold.renounced, false))).all()
    .filter(({ h, fa }) => !fa?.signedContractId && !draftHolds.some(d => d.playerId === h.playerId))
    .filter(({ h, fa }) => !(fa && fa.season === next && fa.priorTeamId === teamId && fa.playerId === h.playerId && committedPlayers.has(fa.playerId)
      && ['FULL_BIRD', 'EARLY_BIRD', 'NON_BIRD', 'ROOKIE_SCALE_FA'].includes(h.kind)))
    .map(({ h }) => ({ playerId: h.playerId ?? h.id, amount: h.amount, renounced: false }));
  for (const hold of draftHolds) if (hold.amount! > 0) holds.push({ playerId: hold.playerId, amount: hold.amount!, renounced: false });
  // Signed, unresolved offer sheets keep the offering team's room reserved (shared with trades).
  const reserved = offerSheetReservations(save, next, { teamId, ...opts });
  for (const r of reserved) holds.push({ playerId: r.playerId, amount: r.amount, renounced: false });
  const snap = save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, teamId), eq(teamSeasonSnapshot.season, next))).get();
  const used: SigningTeamState['exceptionUsed'] = {};
  for (const e of save.db.select().from(capException).where(and(eq(capException.teamId, teamId), eq(capException.season, next))).all()) {
    if (EXCEPTION_TYPES.has(e.type)) used[e.type as SigningExceptionType] = e.originalAmount - e.remainingAmount;
  }
  // A pending NT-MLE offer sheet holds that exception amount and the First Apron hard cap it triggers.
  const ntMleReserved = reserved.filter(r => r.mechanism === 'NT_MLE').reduce((a, r) => a + r.amount, 0);
  if (ntMleReserved) used.NT_MLE = (used.NT_MLE ?? 0) + ntMleReserved;
  const t = save.db.select().from(team).where(eq(team.id, teamId)).get()!;
  const unusedOnJan10 = exceptionProrationEvidence(save, teamId, next);
  return {
    teamId,
    books: { contracts: reader.teamContracts(teamId), capHolds: holds, deadMoney: reader.teamDeadMoney(teamId) },
    hardCap: ntMleReserved ? stricterHardCap(snap?.hardCapLevel ?? 'NONE', 'APRON1') : snap?.hardCapLevel ?? 'NONE',
    usedCapRoom: snap?.usedRoomThisSeason ?? false,
    capRoomOfferSheetPending: reserved.some(r => r.mechanism === 'CAP_ROOM'),
    ntMleOfferSheetPending: reserved.some(r => r.mechanism === 'NT_MLE'),
    baeUsedLastSeason: t.baeUsedSeasons.includes(s),
    exceptionUsed: used,
    ...(unusedOnJan10 ? { exceptionUnusedOnJan10: unusedOnJan10 } : {}),
  };
}

type OfferContractTerms = Pick<FaOffer, 'playerId' | 'teamId' | 'mechanism' | 'salaries' | 'season'>;

export function offerContract(save: SaveHandle, o: OfferContractTerms): Contract {
  let id = `${o.playerId}-${o.teamId}-${o.season}`;
  for (let k = 2; save.db.select({ id: contract.id }).from(contract).where(eq(contract.id, id)).get(); k++) id = `${o.playerId}-${o.teamId}-${o.season}-${k}`;
  return contractFromOfferTerms(id, o);
}

function contractFromOfferTerms(id: string, o: OfferContractTerms): Contract {
  return {
    id, playerId: o.playerId, teamId: o.teamId, type: o.mechanism === 'MINIMUM' ? 'MINIMUM' : o.mechanism === 'TWO_WAY_SLOT' ? 'TWO_WAY' : 'STANDARD', mechanism: o.mechanism,
    years: o.salaries.map((salary, i) => ({ season: o.season + i, baseSalary: salary, guarantee: o.mechanism === 'TWO_WAY_SLOT' ? { type: 'NONE', amount: 0 } : { type: 'FULL', amount: salary }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 })),
  };
}

/** The signing-player input for `validateSigning`, as seen by `teamId`. */
export function signingPlayer(save: SaveHandle, s: number, playerId: string, teamId: string): SigningPlayer {
  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, playerId), eq(freeAgent.season, s + 1))).get()!;
  const hold = fa.capHoldId ? save.db.select().from(capHold).where(eq(capHold.id, fa.capHoldId)).get() : undefined;
  const yos = save.db.select().from(player).where(eq(player.personId, playerId)).get()!.yos + 1;
  const prior = priorSalary(save, playerId, s);
  const sp: SigningPlayer = { playerId, yos, birdRights: fa.priorTeamId === teamId && !hold?.renounced ? fa.birdLevel : 'NONE',
    ...waivedSigningEvidence(save, playerId, s + 1, offseasonContext(save).date) };
  if (prior !== undefined) sp.priorSalary = prior;
  return sp;
}

/** `validateSigning` plus the rules it does not cover (two-way eligibility). Pure. */
export function checkSigning(k: Contract, sp: SigningPlayer, st: SigningTeamState, nsf: NextSeasonFinancials, avgSalary: number, date: string, priorTwoWaySeasons = 0): SigningValidationResult {
  const v = validateSigning(k, sp, st, { date, season: k.years[0]!.season, lf: nsf.lf, calendar: buildLeagueCalendar(k.years[0]!.season), avgSalary });
  if (k.type === 'TWO_WAY' && sp.yos + k.years.length - 1 > TWO_WAY_MAX_YOS) {
    v.violations.push({ code: 'TWO_WAY_INELIGIBLE', detail: `Two-way contracts require fewer than ${TWO_WAY_MAX_YOS + 1} years of service throughout their term (starts at ${sp.yos}, ${k.years.length} year(s)). The four-year zero-game-season exception requires history this save does not provide.` });
    v.legal = false;
  }
  if (k.type === 'TWO_WAY' && priorTwoWaySeasons + k.years.length > 3) {
    v.violations.push({ code: 'TWO_WAY_TEAM_LIMIT', detail: 'A player may not spend parts of more than three cap years on two-way contracts with the same team.' });
    v.legal = false;
  }
  return v;
}

/** Known same-team history only; imported saves do not contain pre-import two-way stints. */
export function priorTwoWaySeasons(save: SaveHandle, playerId: string, teamId: string, beforeSeason: number): number {
  const rows = save.db.select({ season: contractYear.season }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contract.playerId, playerId), eq(contract.teamId, teamId), eq(contract.type, 'TWO_WAY'))).all();
  return new Set(rows.filter(r => r.season < beforeSeason).map(r => r.season)).size;
}

/** `rosterFloorFill`: ruling 2026-11-14 (a), a forced one-year minimum to reach 14 standard is exempt from the owner spending limit. */
export function validateOffer(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, o: FaOffer, date: string, opts: { rosterFloorFill?: boolean } = {}): SigningValidationResult {
  const v = checkSigning(offerContract(save, o), signingPlayer(save, ctx.season, o.playerId, o.teamId), teamSigningState(save, o.teamId, ctx.season), nsf, averageSalary(save, ctx.season), date,
    o.mechanism === 'TWO_WAY_SLOT' ? priorTwoWaySeasons(save, o.playerId, o.teamId, o.season) : 0);
  if (save.db.select().from(player).where(eq(player.personId, o.playerId)).get()?.retiredSeason !== null) {
    v.violations.push({ code: 'PLAYER_RETIRED', detail: 'Retired players cannot sign a new contract.' });
    v.legal = false;
  }
  if (!opts.rosterFloorFill) {
    // The CBA validator already replaces only this FA's hold, adjusts incomplete-roster
    // charges, preserves sheet reservations and excludes two-way salary from the books.
    const ownerCheck = checkOwnerSpendingConstraint(save, o.teamId, v.postSalary, o.season);
    if (!ownerCheck.allowed) {
      v.violations.push({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED', detail: ownerCheck.reason! });
      v.legal = false;
    }
  }
  return v;
}

// ── Offers ─────────────────────────────────────────────────────────────────

export function parseOffer(input: unknown): OfferInput {
  const o = input as Partial<OfferInput> | null;
  const bad = (msg: string) => new OffseasonError(400, 'INVALID_OFFER', msg);
  if (!o || typeof o !== 'object') throw bad('An offer body is required.');
  if (typeof o.playerId !== 'string' || !o.playerId || o.playerId.length > 64) throw bad('playerId is required.');
  if (!SUPPORTED_MECHANISMS.includes(o.mechanism as SupportedMechanism)) throw bad(`mechanism must be one of ${SUPPORTED_MECHANISMS.join(', ')}. Other mechanisms are not available yet.`);
  if (!Number.isInteger(o.years) || o.years! < 1 || o.years! > 5) throw bad('years must be a whole number from 1 to 5.');
  if (o.mechanism === 'TWO_WAY_SLOT' && o.years !== 1) throw bad('Only one-year two-way offers are supported; future-season two-way salary inputs are not available.');
  if (!Number.isInteger(o.firstYearSalary) || o.firstYearSalary! < 1 || o.firstYearSalary! > 200_000_000) throw bad('firstYearSalary must be a whole number of dollars.');
  if (typeof o.raisePct !== 'number' || !Number.isFinite(o.raisePct) || o.raisePct < 0 || o.raisePct > 0.08) throw bad('raisePct must be between 0 and 0.08.');
  let promise: PromiseTerms | null = null;
  try { promise = parsePromiseTerms((o as { promise?: unknown }).promise); } catch (e) { throw bad((e as Error).message); }
  if (promise && o.mechanism === 'TWO_WAY_SLOT') throw bad('A minutes promise is available only with a standard contract.');
  return { playerId: o.playerId, mechanism: o.mechanism!, years: o.years!, firstYearSalary: o.firstYearSalary!, raisePct: o.raisePct, ...(promise ? { promise } : {}) };
}

function immediate<T>(save: SaveHandle, fn: () => T): T {
  try {
    return save.sqlite.transaction(fn).immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
}

export function faContext(save: SaveHandle) {
  const ctx = offseasonContext(save);
  if (!ctx.userTeamId) throw new OffseasonError(403, 'NO_USER_TEAM', 'This save has no managed team.');
  if (!ctx.seasonComplete || !FA_PHASES.has(ctx.phase)) throw new OffseasonError(409, 'FA_NOT_OPEN', `Free agency for ${seasonLabel(ctx.nextSeason)} opens on July 1.`);
  const nsf = nextSeasonFinancials(save, ctx.nextSeason);
  if (!nsf) throw new OffseasonError(409, 'NEXT_SEASON_FINANCIALS_MISSING', `There are no ${seasonLabel(ctx.nextSeason)} financial figures yet.`);
  return { ctx, nsf, userTeamId: ctx.userTeamId };
}

/**
 * Shared offer preparation for submission AND the read-only editor preview: the same managed actor, phase,
 * restricted-rights, availability and schedule rules. `gate` is the first refusal (thrown by createOffer,
 * reported as a blocker by the preview). Reads only.
 */
export function prepareOffer(save: SaveHandle, input: OfferInput) {
  const { ctx, nsf, userTeamId } = faContext(save);
  const next = ctx.nextSeason;
  let gate: { status: 404 | 409; code: string; detail: string } | null = null;
  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, input.playerId), eq(freeAgent.season, next))).get();
  if (offseasonSettings(save).qoHeld?.[next]?.includes(input.playerId)) gate = { status: 409, code: 'QO_PENDING', detail: 'This player is a restricted free agent. Make an offer sheet instead; the prior team may match it.' };
  else if (!fa) gate = { status: 404, code: 'NOT_A_FREE_AGENT', detail: `${input.playerId} is not a ${seasonLabel(next)} free agent.` };
  else if (fa.signedContractId) gate = { status: 409, code: 'ALREADY_SIGNED', detail: 'This player has already signed.' };
  // Two-way contracts pay the fixed two-way salary; the requested amount and raise do not apply.
  const salaries = input.mechanism === 'TWO_WAY_SLOT' ? Array<number>(input.years).fill(nsf.lf.twoWaySalary)
    : scheduleFor(input.firstYearSalary, input.years, input.raisePct);
  const offers = Object.values(offseasonSettings(save).offers ?? {}).filter((o) => o.season === next && o.teamId === userTeamId && o.playerId === input.playerId);
  const pending = offers.find((o) => o.status === 'PENDING');
  const draft: FaOffer = {
    id: `offer-${next}-${userTeamId}-${input.playerId}-${offers.length + 1}`, season: next, playerId: input.playerId, teamId: userTeamId,
    mechanism: input.mechanism, salaries, raisePct: input.raisePct, status: 'PENDING', createdDate: ctx.date, decidedDate: null, explanation: null, contractId: null,
    ...(input.promise ? { promise: input.promise } : {}),
  };
  return { ctx, nsf, userTeamId, draft, pending, gate };
}

/** During the moratorium teams may agree terms; the signing itself waits for the window to open. */
export function offerBlockingViolations(ctx: OffseasonContext, validation: SigningValidationResult) {
  return validation.violations.filter((v) => !(v.code === 'SIGNING_WINDOW_CLOSED' && ctx.phase === 'MORATORIUM'));
}

/** Closest legal year-one salary to the draft amount, with current funding preferred on ties. Reads only. */
export function fitAffordableOffer(save: SaveHandle, raw: unknown): OfferInput {
  const input = parseOffer(raw);
  const { ctx, nsf, userTeamId, draft, pending, gate } = prepareOffer(save, input);
  if (gate) throw new OffseasonError(gate.status, gate.code, gate.detail);
  if (pending) throw new OffseasonError(409, 'OFFER_PENDING', 'Withdraw the pending offer before preparing a new one.');
  const playerRow = save.db.select({ retiredSeason: player.retiredSeason }).from(player).where(eq(player.personId, input.playerId)).get();
  if (!playerRow || playerRow.retiredSeason !== null) throw new OffseasonError(422, 'PLAYER_RETIRED', 'This player is unavailable for a new contract.');

  const st = teamSigningState(save, userTeamId, ctx.season);
  const sp = signingPlayer(save, ctx.season, input.playerId, userTeamId);
  const avg = averageSalary(save, ctx.season);
  const ownerAllows = ownerSpendingConstraintCheckerWithFinancials(save, userTeamId, draft.season, nsf.lf);
  const minimum = minSalary(sp.yos, nsf.lf);
  const mechanisms: SupportedMechanism[] = input.mechanism === 'TWO_WAY_SLOT' ? ['TWO_WAY_SLOT'] : [
    input.mechanism, ...SUPPORTED_MECHANISMS.filter(m => m !== input.mechanism && m !== 'TWO_WAY_SLOT'),
  ];
  let best: OfferInput | null = null;
  const distance = (salary: number) => Math.abs(salary - input.firstYearSalary);
  for (const mechanism of mechanisms) {
    const limits = mechanismTermLimits(mechanism);
    let years = Math.min(limits.maxYears, Math.max(limits.minYears, input.years));
    const raisePct = Math.min(input.raisePct, limits.maxRaise ?? 0);
    const legalAt = (salary: number) => {
      const contract = contractFromOfferTerms(draft.id, { ...draft, mechanism, salaries: scheduleFor(salary, years, raisePct) });
      const result = checkSigning(contract, sp, st, nsf, avg, ctx.date,
        mechanism === 'TWO_WAY_SLOT' ? priorTwoWaySeasons(save, input.playerId, userTeamId, draft.season) : 0);
      return offerBlockingViolations(ctx, result).length === 0 && ownerAllows(result.postSalary).allowed;
    };

    let low = mechanism === 'TWO_WAY_SLOT' ? nsf.lf.twoWaySalary : minimum;
    if (!legalAt(low)) {
      // The one-year minimum can have a lower cap charge than a multi-year minimum.
      if (mechanism !== 'MINIMUM' || years === 1) continue;
      years = 1;
      if (!legalAt(low)) continue;
    }
    if (mechanism !== 'MINIMUM' && mechanism !== 'TWO_WAY_SLOT') {
      // Once the minimum fits this funding and term, higher salaries only tighten the limits.
      let high = Math.max(low, input.firstYearSalary);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (legalAt(mid)) low = mid;
        else high = mid - 1;
      }
    }
    if (!best || distance(low) < distance(best.firstYearSalary)) best = { ...input, mechanism, years, raisePct, firstYearSalary: low };
    if (best && distance(best.firstYearSalary) === 0) break;
  }
  if (!best) throw new OffseasonError(422, 'NO_AFFORDABLE_OFFER', 'No legal offer fits your current roster and budget for this player.');
  return best;
}

type PreviewBlocker = { code: string; detail: string };
const normalCdf = (z: number) => 0.5 * (1 + erf(z / Math.SQRT2));
/** P(clamped public demand ≤ r): the private draw is never computed. */
const demandAtMost = (r: number) => r < ASK_DEMAND.min ? 0 : r >= ASK_DEMAND.max ? 1 : normalCdf((r - ASK_DEMAND.mean) / ASK_DEMAND.sd);

/**
 * Read-only negotiation-editor preview for a free-agent offer. Uses the exact submission path (prepareOffer,
 * validateOffer, offerBlockingViolations): `submittable` is true exactly when createOffer would save it. The
 * interest band integrates the PUBLIC ask distribution with the same acceptance rules as respondToOffers
 * (value, agency premium, prove-it, two-way); it never draws or reveals the player's seeded ask. Writes nothing.
 */
export function previewOffer(save: SaveHandle, raw: unknown) {
  const input = parseOffer(raw);
  const { ctx, nsf, userTeamId, draft, pending, gate } = prepareOffer(save, input);
  const next = ctx.nextSeason;
  // Every term the editor may step to, per mechanism (parseOffer + validateContractStructure limits), so it never offers an unsupported term.
  const termsFor = (m: SupportedMechanism) => {
    const l = mechanismTermLimits(m);
    return { minYears: l.minYears, maxYears: m === 'TWO_WAY_SLOT' ? 1 : Math.min(5, l.maxYears), maxRaisePct: Math.min(0.08, l.maxRaise ?? 0), salaryEditable: m !== 'MINIMUM' && m !== 'TWO_WAY_SLOT' };
  };
  const byMechanism = Object.fromEntries(SUPPORTED_MECHANISMS.map((m) => [m, termsFor(m)])) as Record<SupportedMechanism, ReturnType<typeof termsFor>>;
  const capabilities = { mechanisms: [...SUPPORTED_MECHANISMS], byMechanism, ...byMechanism[input.mechanism], options: ['NONE'] as const };
  const terms = { playerId: input.playerId, mechanism: input.mechanism, years: input.years, raisePct: input.raisePct, salaries: draft.salaries, promise: input.promise ?? null };
  if (gate) return { season: next, terms, capabilities, submittable: false, blockers: [{ code: gate.code, detail: gate.detail }] as PreviewBlocker[], finance: null, interest: { available: false as const, reason: gate.detail } };

  const blockers: PreviewBlocker[] = [];
  if (pending) blockers.push(pending.mechanism === draft.mechanism && JSON.stringify(pending.salaries) === JSON.stringify(draft.salaries) && JSON.stringify(pending.promise ?? null) === JSON.stringify(draft.promise ?? null)
    ? { code: 'OFFER_ALREADY_PENDING', detail: 'This exact offer is already pending.' }
    : { code: 'OFFER_PENDING', detail: 'You already have a different pending offer to this player. Withdraw it first.' });
  const v = validateOffer(save, ctx, nsf, draft, ctx.date);
  for (const x of offerBlockingViolations(ctx, v)) blockers.push({ code: x.code, detail: x.detail });

  // Finance panel: committed payroll vs cap holds (offseason accounting, as the validator counts them).
  const st = teamSigningState(save, userTeamId, ctx.season);
  const committedBefore = teamSalary(st.books, next, nsf.lf, { offseason: false });
  const committedAfter = teamSalary({ ...st.books, contracts: [...st.books.contracts, offerContract(save, draft)] }, next, nsf.lf, { offseason: false });
  const owner = checkOwnerSpendingConstraint(save, userTeamId, v.postSalary, next);
  const otherPending = Object.values(offseasonSettings(save).offers ?? {})
    .filter((o) => o.season === next && o.teamId === userTeamId && o.status === 'PENDING' && o.playerId !== input.playerId).reduce((a, o) => a + (o.salaries[0] ?? 0), 0);
  const finance = {
    projected: nsf.source === 'PROJECTED', before: v.preSalary, after: v.postSalary, delta: v.postSalary - v.preSalary, pendingOther: otherPending,
    committedBefore, holdsBefore: v.preSalary - committedBefore, committedAfter, holdsAfter: v.postSalary - committedAfter, hardCapAfter: v.hardCapAfter,
    lines: { cap: nsf.lf.cap, tax: nsf.lf.tax, apron1: nsf.lf.apron1, apron2: nsf.lf.apron2, ownerLimit: Number.isFinite(owner.limit) ? owner.limit : null },
  };
  // Plan 2: the promise's terms, window and counting rules are shown before it can be offered (comparison only, never the ask).
  const promise = draft.promise ? { terms: draft.promise, ...promiseDisclosure(draft.promise, ctx.date, next), effect: 'A promise only matters when he compares offers that meet his asking price.' } : null;
  return { season: next, terms, capabilities, submittable: blockers.length === 0, blockers, finance, interest: offerInterest(save, ctx, nsf, draft), promise };
}

/** Plan 2 ruling (msg_4a5b9385954c): priorities only compare offers that already meet his ask. */
export const COMPARISON_NOTE = 'If more than one offer meets his asking price, he compares them on these factors. They do not make him accept an offer below his ask.';

function offerInterest(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, o: FaOffer): { available: true; band: InterestBand; reasons: string[]; comparison: { factors: string[]; note: string }; answerOn: string; timing: string | null } | { available: false; reason: string } {
  const p = playerProfiles(save, [o.playerId], ctx.date).get(o.playerId);
  if (!p) return { available: false, reason: 'His interest cannot be estimated: the player profile is unavailable.' };
  const value = marketSalary(buildMarketModel(save, ctx.season), p, nsf.lf);
  if (!(value > 0)) return { available: false, reason: 'His interest cannot be estimated: the market model has no value for him.' };
  // He answers on the first day after this one that the moratorium has ended.
  const morEnd = buildLeagueCalendar(ctx.nextSeason).keyDates.moratoriumEnd;
  const answerOn = addDays(ctx.date, 1) > morEnd ? addDays(ctx.date, 1) : morEnd;
  const daysOpen = diffDays(morEnd, answerOn);
  const ease = askEase(daysOpen, p.ovr), min = minSalary(p.nextYos, nsf.lf), cap = daysOpen >= 18 ? nsf.lf.ntMLE : undefined;
  const opening = value * ease;
  const reasons: string[] = [];
  let prob: number;
  let factors: string[] = [];
  if (o.mechanism === 'TWO_WAY_SLOT') {
    prob = cap !== undefined && cap <= min ? 1 : demandAtMost(min / opening);
    reasons.push('He takes a two-way deal only when no standard contract is realistic for him.');
  } else {
    const lev = agencyLeverage(save, o.playerId, o.teamId);
    const premium = lev.retaliating ? 1 + lev.salaryPremium : 1;
    // Plan 2: the same priority appeal the response uses to choose among offers he would accept (shown as reasons).
    const appeal = new PriorityReader(save, ctx.season).appeal(p, o.teamId, o.salaries.length, o.promise);
    const val = offerValue(o.salaries, p.age), thr = val / premium;
    const maxYears = proveItMaxYears(o.salaries, value, daysOpen, nsf.lf.ntMLE);
    if (maxYears !== null && o.salaries.length > maxYears) {
      prob = 0;
      reasons.push(`At this salary, this late in free agency, he signs only a ${maxYears}-year prove-it deal.`);
    } else {
      prob = thr < min ? 0 : cap !== undefined && thr >= Math.max(min, cap) ? 1 : demandAtMost(thr / opening);
    }
    const ratio = thr / (opening * ASK_DEMAND.mean);
    reasons.push(ratio >= 1.05 ? 'The offer is above what he is publicly asking for.' : ratio >= 0.95 ? 'The offer is close to what he is publicly asking for.' : 'The offer is below what he is publicly asking for.');
    factors = appeal?.considerations ?? [];
    if (lev.retaliating) reasons.push(`${AGENCIES.find((a) => a.id === lev.agencyId)?.name ?? 'His agency'} demands a premium from your franchise after the relationship soured.`);
    if (p.age !== null && p.age >= 30 && o.salaries.length > 1) reasons.push(`At ${p.age}, he values the extra guaranteed years.`);
  }
  if (daysOpen > 0 && reasons.length < 3) reasons.push('Asks come down the longer free agency runs.');
  // Ruling 9: the band is for the first eligible answer date; say so when that date is deferred (moratorium).
  const timing = answerOn > addDays(ctx.date, 1) ? `He can answer on ${answerOn}, when the moratorium ends; this reading is for that day.` : null;
  return { available: true, band: interestBandOf(prob), reasons: reasons.slice(0, 3), comparison: { factors, note: COMPARISON_NOTE }, answerOn, timing };
}

/** Make (or idempotently repeat) an offer from the user's team. The player answers on a later day. */
export function createOffer(save: SaveHandle, raw: unknown): { offer: FaOffer; applied: boolean; validation: SigningValidationResult } {
  const input = parseOffer(raw);
  return immediate(save, () => {
    const { ctx, nsf, draft, pending, gate } = prepareOffer(save, input);
    if (gate) throw new OffseasonError(gate.status, gate.code, gate.detail);
    const salaries = draft.salaries;
    if (pending) {
      if (pending.mechanism === draft.mechanism && JSON.stringify(pending.salaries) === JSON.stringify(salaries) && JSON.stringify(pending.promise ?? null) === JSON.stringify(draft.promise ?? null)) {
        return { offer: pending, applied: false, validation: validateOffer(save, ctx, nsf, pending, ctx.date) };
      }
      throw new OffseasonError(409, 'OFFER_PENDING', 'You already have a different pending offer to this player. Withdraw it first.');
    }
    const validation = validateOffer(save, ctx, nsf, draft, ctx.date);
    const blocking = offerBlockingViolations(ctx, validation);
    if (blocking.length) throw new OffseasonError(422, 'ILLEGAL_OFFER', blocking.map((v) => v.detail).join(' '));
    writeOffseasonSettings(save, (off) => ({ ...off, offers: { ...off.offers, [draft.id]: draft } }));
    return { offer: draft, applied: true, validation };
  });
}

export function withdrawOffer(save: SaveHandle, offerId: string): { offer: FaOffer; applied: boolean } {
  if (typeof offerId !== 'string' || !offerId) throw new OffseasonError(400, 'INVALID_REQUEST', 'offerId is required.');
  return immediate(save, () => {
    const ctx = offseasonContext(save);
    const offer = offseasonSettings(save).offers?.[offerId];
    if (!offer) throw new OffseasonError(404, 'NOT_FOUND', 'Offer not found.');
    if (offer.teamId !== ctx.userTeamId) throw new OffseasonError(403, 'NOT_YOUR_OFFER', 'Only your own offers can be withdrawn.');
    if (offer.status === 'WITHDRAWN') return { offer, applied: false };
    if (offer.status !== 'PENDING') throw new OffseasonError(409, 'OFFER_CLOSED', `This offer is already ${offer.status.toLowerCase()}.`);
    const done: FaOffer = { ...offer, status: 'WITHDRAWN', decidedDate: ctx.date, explanation: 'Withdrawn by your front office.' };
    writeOffseasonSettings(save, (off) => ({ ...off, offers: { ...off.offers, [offerId]: done } }));
    return { offer: done, applied: true };
  });
}

/** Renounce your cap hold for one of your own free agents: frees cap space and gives up Bird rights. */
/**
 * The cap-hold write of a renounce without its RENOUNCE event (same validation, same row update). Nothing in the signing
 * evaluation (`teamSigningState`, `checkSigning`, owner constraints) reads the events log, so a caller that may roll the renounce
 * back (star pursuit's trial) can defer the settings write, which re-serialises the whole offseason namespace, until the
 * trial is kept, and then record exactly these events in the same order.
 */
export function renounceTeamHoldDeferred(save: SaveHandle, ctx: OffseasonContext, teamId: string, playerId: string): { applied: boolean; event?: OffseasonEvent } {
  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, playerId), eq(freeAgent.season, ctx.nextSeason))).get();
  const hold = fa?.capHoldId ? save.db.select().from(capHold).where(eq(capHold.id, fa.capHoldId)).get() : undefined;
  if (!fa || !hold) throw new OffseasonError(404, 'NOT_FOUND', 'No cap hold for this player.');
  if (hold.teamId !== teamId) throw new OffseasonError(403, 'NOT_YOUR_HOLD', 'Only your own cap holds can be renounced.');
  if (fa.signedContractId) throw new OffseasonError(409, 'ALREADY_SIGNED', 'This player has already signed.');
  if (hold.renounced) return { applied: false };
  save.db.update(capHold).set({ renounced: true, renounceDate: ctx.date }).where(and(eq(capHold.id, hold.id), eq(capHold.renounced, false))).run();
  return { applied: true, event: { id: `${ctx.season}:RENOUNCE:${playerId}`, season: ctx.season, date: ctx.date, kind: 'RENOUNCE', entityId: playerId,
    summary: `${teamId} renounced the ${m$(hold.amount)} cap hold for ${playerId}; Bird rights are gone.` } };
}

export function renounceTeamHold(save: SaveHandle, ctx: OffseasonContext, teamId: string, playerId: string): { applied: boolean } {
  const r = renounceTeamHoldDeferred(save, ctx, teamId, playerId);
  if (r.event) recordEvents(save, [r.event]);
  return { applied: r.applied };
}
export function renounceHold(save: SaveHandle, playerId: string): { applied: boolean } {
  if (typeof playerId !== 'string' || !playerId) throw new OffseasonError(400, 'INVALID_REQUEST', 'playerId is required.');
  return immediate(save, () => {
    const { ctx, userTeamId } = faContext(save);
    return renounceTeamHold(save, ctx, userTeamId, playerId);
  });
}

// ── Player responses (calendar days during free agency) ────────────────────

/** `deferNativeHistory`: a wrapper that mutates the signed contract afterwards produces its history itself, after its last write. */
export function commitSigning(save: SaveHandle, nsf: NextSeasonFinancials, offer: FaOffer, v: SigningValidationResult, date: string, exactContract?: Contract, opts: { deferNativeHistory?: boolean } = {}): string {
  captureExceptionProrationBalances(save, offer.season, date);
  if (save.db.select().from(player).where(eq(player.personId, offer.playerId)).get()?.retiredSeason !== null) {
    throw new OffseasonError(409, 'PLAYER_RETIRED', 'Retired players cannot sign a new contract.');
  }
  const k = exactContract ?? offerContract(save, offer);
  // P11-1: a retaliating agency's client signs with the managed franchise only with a 15% trade kicker
  // and, on multi-year deals, a final-year player option (league-calendar deadline).
  const retaliation = k.type !== 'TWO_WAY' && offer.teamId === savedMetaRow(save).userTeamId
    && agencyLeverage(save, offer.playerId, offer.teamId).retaliating;
  const lastSeason = k.years.length >= 2 ? k.years[k.years.length - 1]!.season : null;
  save.db.insert(contract).values({
    id: k.id, playerId: k.playerId, teamId: k.teamId, type: k.type, mechanism: k.mechanism, signedDate: date, startSeason: offer.season,
    ...(retaliation ? { tradeKickerPct: 0.15 } : {}),
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false,
    signedViaSignAndTrade: false, offerSheetArenasAveraging: false,
  }).run();
  for (const y of k.years) {
    const hit = capHit(k, y.season);
    save.db.insert(contractYear).values({
      id: `${k.id}-${y.season}`, contractId: k.id, teamId: k.teamId, season: y.season, baseSalary: y.baseSalary, capHit: hit, taxHit: hit,
      guaranteeType: y.guarantee.type, guaranteeAmount: y.guarantee.amount, optionType: retaliation && y.season === lastSeason ? 'PLAYER' : 'NONE', likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus, isReimbursedMin: y.reimbursedCapHit !== undefined,
      leagueReimbursement: y.reimbursedCapHit === undefined ? 0 : y.baseSalary - y.reimbursedCapHit,
    }).run();
  }
  assignArrivalJersey(save, k.teamId, k.playerId);
  save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, k.playerId)).run();
  save.db.insert(rosterSlot).values({ id: `slot-${k.playerId}`, teamId: k.teamId, playerId: k.playerId, slotType: k.type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD', since: date, twoWayActiveGames: 0, isInactive: false }).run();
  const signed = save.db.update(freeAgent).set({ signedContractId: k.id })
    .where(and(eq(freeAgent.playerId, k.playerId), eq(freeAgent.season, offer.season), isNull(freeAgent.signedContractId))).run().changes;
  if (signed !== 1) throw new OffseasonError(409, 'ALREADY_SIGNED', 'The player signed elsewhere first.');

  if (v.exceptionUsed) {
    const { type, amount } = v.exceptionUsed;
    const exId = `exc-${offer.season}-${k.teamId}-${type}`;
    const row = save.db.select().from(capException).where(eq(capException.id, exId)).get();
    const rule = exceptionRules(type, nsf.lf);
    if (row) save.db.update(capException).set({ remainingAmount: row.remainingAmount - amount, usedBy: [...row.usedBy, k.id] }).where(eq(capException.id, exId)).run();
    else save.db.insert(capException).values({ id: exId, teamId: k.teamId, type, season: offer.season, originalAmount: rule.amount, remainingAmount: rule.amount - amount, createdDate: date, maxYears: rule.maxYears, raisePct: rule.raisePct, hardCapOnUse: rule.hardCapOnUse, usedBy: [k.id] }).run();
    if (type === 'BAE') {
      const t = save.db.select().from(team).where(eq(team.id, k.teamId)).get()!;
      if (!t.baeUsedSeasons.includes(offer.season)) save.db.update(team).set({ baeUsedSeasons: [...t.baeUsedSeasons, offer.season] }).where(eq(team.id, k.teamId)).run();
    }
  }
  const snapId = `snap-${k.teamId}-${offer.season}`;
  const snap = save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, k.teamId), eq(teamSeasonSnapshot.season, offer.season))).get();
  if (snap) save.db.update(teamSeasonSnapshot).set({ hardCapLevel: v.hardCapAfter, usedRoomThisSeason: snap.usedRoomThisSeason || v.usesCapRoom }).where(eq(teamSeasonSnapshot.id, snap.id)).run();
  else save.db.insert(teamSeasonSnapshot).values({ id: snapId, teamId: k.teamId, season: offer.season, hardCapLevel: v.hardCapAfter, usedRoomThisSeason: v.usesCapRoom, isRepeater: false, apron2Above: false }).run();
  if (!opts.deferNativeHistory) produceNativeSigningInTransaction(save, k.id, date);
  return k.id;
}

/**
 * Each free agent with offers made before `date` answers them: the best offer that meets the
 * player's (seeded, easing) ask and is still legal is accepted; the rest are rejected or voided
 * with a reason. Call inside the day's transaction.
 */
export function respondToOffers(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, date: string, model?: MarketModel): OffseasonEvent[] {
  const all = offseasonSettings(save).offers ?? {};
  const pending = Object.values(all).filter((o) => o.status === 'PENDING' && o.season === ctx.nextSeason && o.createdDate < date);
  if (!pending.length) return [];
  const market = model ?? buildMarketModel(save, ctx.season);
  const saveSeed = savedMetaColumns(save).saveSeed;
  const budget = ownerBudgets(save, saveSeed);
  const daysOpen = diffDays(buildLeagueCalendar(ctx.nextSeason).keyDates.moratoriumEnd, date);
  const profiles = playerProfiles(save, [...new Set(pending.map((o) => o.playerId))], date);
  const priorities = new PriorityReader(save, ctx.season);
  const repFactor = ctx.userTeamId ? reputationTiebreak(reputationOf(save, ctx.userTeamId)) : 1;
  const updates: Record<string, FaOffer> = {};
  const events: OffseasonEvent[] = [];
  const teamNames = new Map(save.db.select().from(team).all().map((t) => [t.id, `${t.city} ${t.name}`]));
  const notifyReply = (o: FaOffer, name: string) => {
    if (o.teamId !== ctx.userTeamId) return;
    const u = updates[o.id]!;
    save.db.insert(inboxMessage).values({
      id: `offer-reply-${o.id}`, date, category: 'AGENT', from: `${name}'s agent`,
      subject: `${name}: offer ${u.status === 'ACCEPTED' ? 'accepted' : u.status === 'REJECTED' ? 'declined' : 'void'}`,
      body: u.explanation ?? '', actions: [], read: false, resolved: false,
    }).run();
  };
  for (const playerId of [...new Set(pending.map((o) => o.playerId))].sort()) {
    const p = profiles.get(playerId);
    if (!p) {
      const row = save.db.select().from(player).where(eq(player.personId, playerId)).get();
      const explanation = row?.retiredSeason != null ? `${playerId} has retired; this unsigned offer is void.`
        : `${playerId}'s decision profile is unavailable; this unsigned offer is void.`;
      for (const o of pending.filter(o => o.playerId === playerId).sort((a, b) => a.id.localeCompare(b.id))) {
        updates[o.id] = { ...o, status: 'VOID', decidedDate: date, explanation, contractId: null };
        notifyReply(o, playerId);
      }
      continue;
    }
    const value = marketSalary(market, p, nsf.lf);
    const min = minSalary(p.nextYos, nsf.lf);
    const ask = askingSalary(saveSeed, ctx.nextSeason, p, value, daysOpen, min, daysOpen >= 18 ? nsf.lf.ntMLE : undefined);
    // Standard offers rank by value; a two-way deal only ever beats having no standard offer.
    const twoWay = (o: FaOffer) => o.mechanism === 'TWO_WAY_SLOT';
    // Plan 2: the money test is unchanged; among offers that pass it, the player prefers the one with the best
    // priority-weighted value (role, contention, security), from the same inputs as the preview.
    const appealOf = (o: FaOffer) => twoWay(o) ? null : priorities.appeal(p, o.teamId, o.salaries.length, o.promise);
    const baseValueOf = (o: FaOffer) => offerValue(o.salaries, p.age) * (appealOf(o)?.multiplier ?? 1);
    // F2: only the managed franchise's standard offers carry its reputation; CPU-vs-CPU order is unchanged.
    const valueOf = (o: FaOffer) => baseValueOf(o) * (o.teamId === ctx.userTeamId && !twoWay(o) ? repFactor : 1);
    const order = (value: (o: FaOffer) => number) => (a: FaOffer, b: FaOffer) => Number(twoWay(a)) - Number(twoWay(b)) || value(b) - value(a)
      || a.createdDate.localeCompare(b.createdDate) || a.id.localeCompare(b.id);
    const mine = pending.filter((o) => o.playerId === playerId).sort(order(valueOf));
    // Say so only where reputation changed who signed: the user's accepted offer had been passed over in the
    // neutral order, or the rival that signed had ranked behind the user's offer before reputation.
    const neutral = repFactor === 1 ? mine : [...mine].sort(order(baseValueOf));
    const repNote = (o: FaOffer, status: OfferStatus) => {
      if (repFactor === 1 || o.teamId !== ctx.userTeamId || twoWay(o)) return '';
      const was = neutral.indexOf(o);
      if (status === 'ACCEPTED') return mine.indexOf(o) < was ? ' Your reputation for keeping promises helped your offer stand out.' : '';
      if (signedWith && neutral.indexOf(signedWith) > was) return ' Your reputation for broken promises hurt your offer against a close rival bid.';
      return '';
    };
    let signedWith: FaOffer | null = null;
    for (const o of mine) {
      const close = (status: OfferStatus, explanation: string, contractId: string | null = null) => { updates[o.id] = { ...o, status, decidedDate: date, explanation: explanation + repNote(o, status), contractId }; };
      if (signedWith) { close('VOID', `${p.name} signed with the ${teamNames.get(signedWith.teamId)}.`); continue; }
      const currentFa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, playerId), eq(freeAgent.season, o.season))).get();
      if (!currentFa || currentFa.signedContractId) { close('VOID', `${p.name} is no longer available; the player signed elsewhere or left this market.`); continue; }
      if (offseasonSettings(save).qoHeld?.[o.season]?.includes(playerId)) { close('VOID', `${p.name}'s restricted rights are held pending qualifying-offer support.`); continue; }
      const val = offerValue(o.salaries, p.age);
      // P11-1: a soured agency charges the managed franchise a seeded premium on standard deals.
      const lev = o.teamId === ctx.userTeamId && !twoWay(o) ? agencyLeverage(save, playerId, o.teamId) : null;
      const offerAsk = lev?.retaliating ? Math.round(ask * (1 + lev.salaryPremium)) : ask;
      const agencyName = lev?.retaliating ? AGENCIES.find((a) => a.id === lev.agencyId)?.name ?? 'the agency' : null;
      if (twoWay(o)) {
        if (ask > min) { close('REJECTED', `${p.name} is holding out for a standard contract (about ${m$(ask)} a year) rather than a two-way deal.`); continue; }
      } else if (val < offerAsk) {
        close('REJECTED', agencyName
          ? `${p.name} is looking for about ${m$(offerAsk)} a year from your franchise (${agencyName} demands a ${Math.round(lev!.salaryPremium * 100)}% premium after its relationship with you soured); this offer is worth ${m$(val)} a year to the player.`
          : `${p.name} is looking for about ${m$(ask)} a year; this offer is worth ${m$(val)} a year to the player.`);
        continue;
      }
      // Item 5 prove-it rule (same test for CPU and user offers): a late low-ball deal is one season only.
      const maxYears = twoWay(o) ? null : proveItMaxYears(o.salaries, value, daysOpen, nsf.lf.ntMLE);
      if (maxYears !== null && o.salaries.length > maxYears) {
        close('REJECTED', `${p.name} will sign for this little only on a ${maxYears}-year prove-it deal (at most ${Math.round(PROVE_IT.maxShare * 100)}% of the opening demand of about ${m$(value * PUBLIC_DEMAND)}); this offer runs ${o.salaries.length} years.`);
        continue;
      }
      const v = validateOffer(save, ctx, nsf, o, date);
      if (!v.legal) { close('VOID', `No longer legal on ${date}: ${v.violations.map((x) => x.detail).join(' ')}`); continue; }
      if (o.teamId !== ctx.userTeamId && o.mechanism !== 'MINIMUM' && !twoWay(o)) {
        const st = teamSigningState(save, o.teamId, ctx.season);
        const payroll = teamSalary({ ...st.books, contracts: [...st.books.contracts, offerContract(save, o)], capHolds: [] }, o.season, nsf.lf, { offseason: false });
        if (payroll > budget(o.season, o.teamId, nsf.lf.tax)) { close('VOID', 'The CPU owner budget no longer covers this non-minimum signing.'); continue; }
      }
      const contractId = commitSigning(save, nsf, o, v, date);
      // Same transaction as the contract: the agreed promise and its window are saved with it.
      if (o.promise) recordContractPromise(save, { terms: o.promise, playerId, teamId: o.teamId, contractId, date, startSeason: o.season });
      close('ACCEPTED', `${p.name} accepted: ${o.salaries.length} year(s), ${m$(o.salaries[0]!)} in year one (${o.mechanism}).`, contractId);
      signedWith = o;
      events.push({ id: `${ctx.season}:SIGN:${playerId}`, season: ctx.season, date, kind: 'SIGN', entityId: playerId, summary: `${p.name} signed with ${o.teamId} (${contractId}).` });
      const priorTeamId = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, playerId), eq(freeAgent.season, o.season))).get()?.priorTeamId;
      if (ctx.userTeamId && priorTeamId === ctx.userTeamId && o.teamId !== ctx.userTeamId) {
        save.db.insert(inboxMessage).values({
          id: `fa-left-${o.season}-${playerId}`, date, category: 'LEAGUE', from: 'League office',
          subject: `${p.name} signed with the ${teamNames.get(o.teamId)}`,
          body: `${p.name} agreed to ${o.salaries.length} year(s) at ${m$(o.salaries[0]!)} in year one (${o.mechanism}). His cap hold comes off your books.`,
          actions: [], read: false, resolved: false,
        }).run();
      }
    }
    for (const o of mine) notifyReply(o, p.name);
  }
  // Prune closed CPU offers into compact attempt counters; keep user offers and acceptances in full.
  writeOffseasonSettings(save, (off) => {
    const offers = { ...off.offers, ...updates };
    const attempts = { ...off.cpuAttempts };
    for (const u of Object.values(updates)) {
      if (u.teamId === ctx.userTeamId || (u.status !== 'REJECTED' && u.status !== 'VOID')) continue;
      const k = `${u.season}:${u.teamId}:${u.playerId}`;
      attempts[k] = { n: (attempts[k]?.n ?? 0) + 1, lastDate: date, lastSalary: u.salaries[0]!, lastStatus: u.status };
      delete offers[u.id];
    }
    return { ...off, offers, cpuAttempts: attempts };
  }, events);
  return events;
}

// ── Read model (GET: never decides or signs) ──────────────────────────────

export function freeAgencyView(save: SaveHandle, ctx: OffseasonContext): FreeAgencyDto {
  const next = ctx.nextSeason;
  const nsf = nextSeasonFinancials(save, next);
  const off = offseasonSettings(save);
  const opened = ctx.seasonComplete && FA_PHASES.has(ctx.phase);
  const financials: FreeAgencyDto['financials'] = nsf ? {
    season: next, source: nsf.source, growth: nsf.projection?.growth ?? null, cap: nsf.lf.cap, tax: nsf.lf.tax, apron1: nsf.lf.apron1, apron2: nsf.lf.apron2,
    ntMle: nsf.lf.ntMLE, tpMle: nsf.lf.tpMLE, roomMle: nsf.lf.roomMLE, bae: nsf.lf.bae, minSalaryByYos: [...nsf.lf.minSalaryByYOS],
  } : null;
  const fas = save.db.select().from(freeAgent).where(eq(freeAgent.season, next)).all();
  const holds = new Map(save.db.select().from(capHold).where(eq(capHold.season, next)).all().map((h) => [h.id, h]));
  const heldIds = off.qoHeld?.[next] ?? [];
  const seasonOffers = Object.values(off.offers ?? {}).filter(o => o.season === next);
  const offers = seasonOffers.filter(o => o.teamId === ctx.userTeamId);
  const sheetProposals = offerSheetProposals(save).filter(p => p.season === next);
  const unsignedIds = new Set(fas.filter(f => !f.signedContractId).map(f => f.playerId));
  const restrictedIds = new Set(heldIds);
  const rivalOffers = new Map<string, RivalFreeAgencyOffer[]>();
  const rivalOfferHistory = new Map<string, RivalFreeAgencyOfferHistory[]>();
  const addRivalOffer = (playerId: string, offer: RivalFreeAgencyOffer) => {
    const list = rivalOffers.get(playerId) ?? [];
    list.push(offer);
    rivalOffers.set(playerId, list);
  };
  if (opened && ctx.userTeamId) {
    for (const [key, attempt] of Object.entries(off.cpuAttempts ?? {})) {
      const [season, teamId, playerId] = key.split(':');
      if (season !== String(next) || !teamId || teamId === ctx.userTeamId || !playerId || !unsignedIds.has(playerId)) continue;
      const history = rivalOfferHistory.get(playerId) ?? [];
      history.push({ teamId, count: attempt.n, lastDate: attempt.lastDate, lastSalary: attempt.lastSalary, lastStatus: attempt.lastStatus });
      rivalOfferHistory.set(playerId, history);
    }
    for (const list of rivalOfferHistory.values()) list.sort((a, b) => b.lastDate.localeCompare(a.lastDate) || a.teamId.localeCompare(b.teamId));
    for (const o of seasonOffers) {
      if (o.teamId !== ctx.userTeamId && o.status === 'PENDING' && unsignedIds.has(o.playerId))
        addRivalOffer(o.playerId, { id: o.id, teamId: o.teamId, mechanism: o.mechanism, salaries: o.salaries, kind: 'OFFER' });
    }
    const pendingSheets = new Set(save.db.select({ id: offerSheet.id }).from(offerSheet).where(eq(offerSheet.status, 'PENDING')).all().map(s => s.id));
    for (const p of sheetProposals) {
      if (p.offeringTeamId === ctx.userTeamId || !restrictedIds.has(p.playerId)) continue;
      const signed = p.status === 'SIGNED' && p.sheetId !== null && pendingSheets.has(p.sheetId);
      if (p.status === 'PENDING' || signed) addRivalOffer(p.playerId, { id: p.id, teamId: p.offeringTeamId,
        mechanism: p.mechanism ?? 'CAP_ROOM', salaries: p.salaries, kind: signed ? 'SIGNED_OFFER_SHEET' : 'OFFER_SHEET' });
    }
    for (const list of rivalOffers.values()) list.sort((a, b) => (b.salaries[0] ?? 0) - (a.salaries[0] ?? 0)
      || a.teamId.localeCompare(b.teamId) || a.id.localeCompare(b.id));
  }
  const offensiveScheme = ctx.userTeamId ? loadTactics(save, ctx.userTeamId).offensiveScheme ?? getCoachProfile(save, ctx.userTeamId).preferredScheme : null;
  const fits = offensiveScheme ? marketSchemeFits(save, [...new Set([...unsignedIds, ...heldIds])], offensiveScheme) : new Map<string, number>();
  const profiles = playerProfiles(save, [...new Set([...fas.map((f) => f.playerId), ...heldIds, ...offers.map((o) => o.playerId)])], ctx.date);
  const production = new Map<string, { gp: number; pts: number; reb: number; ast: number }>();
  if (fas.length) {
    const stints = save.db.select({ id: playerSeasonStats.playerId, gp: playerSeasonStats.gp, pts: playerSeasonStats.pts,
      orb: playerSeasonStats.orb, drb: playerSeasonStats.drb, ast: playerSeasonStats.ast }).from(playerSeasonStats)
      .where(and(eq(playerSeasonStats.season, ctx.season), eq(playerSeasonStats.seasonType, 'REGULAR_SEASON'),
        inArray(playerSeasonStats.playerId, fas.map(f => f.playerId)))).all();
    for (const s of stints) {
      const total = production.get(s.id) ?? { gp: 0, pts: 0, reb: 0, ast: 0 };
      total.gp += s.gp; total.pts += s.pts; total.reb += s.orb + s.drb; total.ast += s.ast;
      production.set(s.id, total);
    }
  }
  const model = nsf && fas.length ? buildMarketModel(save, ctx.season) : null;
  const signedTeam = new Map(fas.filter((f) => f.signedContractId).map((f) => [f.playerId, save.db.select().from(contract).where(eq(contract.id, f.signedContractId!)).get()?.teamId ?? null]));
  const prior = new Map(save.db.select({ c: contract }).from(contract).where(inArray(contract.playerId, heldIds.concat(['']))).all().map(({ c }) => [c.playerId, c.teamId]));
  let teamDto: FreeAgencyDto['team'] = null;
  let affordableMechanism: ((playerId: string, salary: number, minimum: number) => SupportedMechanism | null) | undefined;
  let booksUnavailable: string | null = null;
  if (ctx.userTeamId && nsf) {
    try {
      const st = teamSigningState(save, ctx.userTeamId, ctx.season);
      const salary = teamSalary(st.books, next, nsf.lf, { offseason: true });
      teamDto = {
        teamId: ctx.userTeamId, projected: nsf.source === 'PROJECTED', salary, capRoom: Math.max(0, nsf.lf.cap - salary), holdsTotal: st.books.capHolds.reduce((a, h) => a + h.amount, 0),
        standardContracts: st.books.contracts.filter((c) => c.type !== 'TWO_WAY' && capHit(c, next) > 0).length,
      };
      if (opened) {
        const teamId = ctx.userTeamId;
        const ownerAllows = ownerSpendingConstraintCheckerWithFinancials(save, teamId, next, nsf.lf);
        const avg = averageSalary(save, ctx.season);
        affordableMechanism = (playerId, salary, minimum) => {
          const sp = signingPlayer(save, ctx.season, playerId, teamId);
          const mechanisms: SupportedMechanism[] = salary === minimum ? ['MINIMUM', 'CAP_ROOM'] : ['CAP_ROOM'];
          if (sp.birdRights !== 'NONE') mechanisms.push(sp.birdRights);
          mechanisms.push('NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE');
          return mechanisms.find(mechanism => {
            const years = mechanismTermLimits(mechanism).minYears;
            const k = contractFromOfferTerms('market-preview', { playerId, teamId, mechanism, season: next, salaries: scheduleFor(salary, years, 0) });
            const result = checkSigning(k, sp, st, nsf, avg, ctx.date);
            return offerBlockingViolations(ctx, result).length === 0 && ownerAllows(result.postSalary).allowed;
          }) ?? null;
        };
      }
    } catch (error) {
      if (!(error instanceof OffseasonError) || error.code !== 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE') throw error;
      booksUnavailable = 'Free-agent offers need the rookie salary scale to calculate your draft cap holds.';
    }
  }
  const open = opened && teamDto !== null;
  return {
    projected: nsf?.source === 'PROJECTED',
    open,
    offensiveScheme,
    reason: !ctx.userTeamId ? 'This save has no managed team.' : booksUnavailable ?? (!opened ? `Free agency for ${seasonLabel(next)} opens on July 1.` : !nsf ? `There are no ${seasonLabel(next)} financial figures yet.` : null),
    financials,
    team: teamDto,
    freeAgents: fas.map((f) => {
      const p = profiles.get(f.playerId);
      const stats = production.get(f.playerId);
      const h = f.capHoldId ? holds.get(f.capHoldId) : undefined;
      const minimumSalary = p && nsf ? minSalary(p.nextYos, nsf.lf) : null;
      const marketEstimate = model && p && nsf && minimumSalary !== null ? Math.max(minimumSalary, marketSalary(model, p, nsf.lf)) : 0;
      return {
        playerId: f.playerId, name: p?.name ?? f.playerId, age: p?.age ?? null, ovr: p?.ovr ?? null, priorTeamId: f.priorTeamId, birdLevel: f.birdLevel,
        positions: p?.positions ?? [], minimumSalary,
        stats: stats?.gp ? { ppg: stats.pts / stats.gp, rpg: stats.reb / stats.gp, apg: stats.ast / stats.gp } : null,
        affordableMechanism: minimumSalary !== null && !f.signedContractId && !restrictedIds.has(f.playerId)
          ? affordableMechanism?.(f.playerId, marketEstimate, minimumSalary) ?? null : null,
        capHold: h ? { amount: h.amount, renounced: h.renounced } : null,
        marketEstimate,
        signedTeamId: signedTeam.get(f.playerId) ?? null,
        schemeFit: fits.get(f.playerId) ?? null,
        rivalOffers: rivalOffers.get(f.playerId) ?? [],
        rivalOfferHistory: rivalOfferHistory.get(f.playerId) ?? [],
      };
    }).sort((a, b) => (a.signedTeamId ? 1 : 0) - (b.signedTeamId ? 1 : 0) || b.marketEstimate - a.marketEstimate || a.playerId.localeCompare(b.playerId)),
    held: heldIds.map((id) => {
      const priorTeamId = prior.get(id) ?? '';
      const { rfa, reason } = heldRfa(save, next, id);
      const allowed = open && !!rfa && priorTeamId !== ctx.userTeamId && !pendingOfferSheet(save, id);
      return { playerId: id, name: profiles.get(id)?.name ?? id, priorTeamId, schemeFit: fits.get(id) ?? null, rivalOffers: rivalOffers.get(id) ?? [], offerSheet: { allowed,
        reason: allowed ? null : priorTeamId === ctx.userTeamId ? 'Your own restricted free agent.' : pendingOfferSheet(save, id) ? 'An offer sheet is awaiting the prior team\'s decision.' : booksUnavailable ?? (!open ? 'Free agency is not open.' : reason) } };
    }),
    offerSheets: sheetProposals.filter(p => p.offeringTeamId === ctx.userTeamId).map((p) => {
      const row = p.sheetId ? save.db.select().from(offerSheet).where(eq(offerSheet.id, p.sheetId)).get() : undefined;
      return { id: p.id, playerId: p.playerId, playerName: profiles.get(p.playerId)?.name ?? playerProfiles(save, [p.playerId], ctx.date).get(p.playerId)?.name ?? p.playerId,
        priorTeamId: p.priorTeamId, salaries: p.salaries, status: p.status, sheetStatus: row?.status ?? null, matchDeadline: row?.matchDeadline ?? null,
        createdDate: p.createdDate, decidedDate: p.decidedDate, explanation: p.explanation };
    }).sort((a, b) => b.createdDate.localeCompare(a.createdDate) || b.id.localeCompare(a.id)),
    offers: offers.map((o) => ({ id: o.id, playerId: o.playerId, playerName: profiles.get(o.playerId)?.name ?? o.playerId, teamId: o.teamId, mechanism: o.mechanism, salaries: o.salaries, status: o.status, createdDate: o.createdDate, decidedDate: o.decidedDate, explanation: o.explanation }))
      .sort((a, b) => b.createdDate.localeCompare(a.createdDate) || b.id.localeCompare(a.id)),
    incomingOfferSheets: incomingOfferSheets(save, ctx),
    mechanisms: [...SUPPORTED_MECHANISMS],
  };
}
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
import { captureExceptionProrationBalances, exceptionProrationEvidence } from '../roster/exceptionProration.js';
