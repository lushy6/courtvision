import { buildLeagueCalendar, minSalary, teamSalary } from '@nba/cba';
import { contract, contractYear, freeAgent, game, player, rosterSlot, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { produceNativeSigningInTransaction } from '../contracts/nativeHistoryWriters.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { assignArrivalJersey } from '../history/jerseyRetirement.js';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { offseasonContext } from '../offseason/options.js';
import { clearSavedActiveLists } from '../season/activeLists.js';
import { liveSessionManager } from '../season/liveSession.js';
import { SaveReader } from '../save/readModel.js';
import { savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';
import { HARDSHIP_MODEL_NOTE, readHardshipEligibility, type HardshipEligibility } from './hardship.js';
import { HARDSHIP_NAMESPACE, type HardshipGrant, type HardshipNamespace as Namespace } from './hardshipSettlement.js';
export { HARDSHIP_NAMESPACE, type HardshipGrant, type HardshipSettlement } from './hardshipSettlement.js';
import { currentCapYearBooks } from './twoWayConversion.js';
import { capYearOf } from './waive.js';

/**
 * Hardship 10-day lifecycle (plan 1A; docs/research/2026-11-18-hardship-source-audit.md, rulings msg_b6bbec954e3f).
 * One atomic call authorizes and signs: eligibility is rechecked under the writer lock, and the grant record
 * (authorization id ≠ contract id) is keyed by the client's requestId so a retry replays instead of signing twice.
 *  - Term (CBA II §9(a), §9(e)): the longer of 10 days or 3 team games, capped at the last regular-season day.
 *  - Pay (I §1(kk)(iii), II §9(b)): the player's Minimum Annual Salary × term days ÷ regular-season days.
 *  - Under 3 years of service, pay = cap charge. 3+ YOS (Art. IV §6(h), VII §3(f)): full prorated pay, the prorated
 *    2-YOS minimum as the cap/tax charge, and the difference as a league reimbursement booked once at season close
 *    by `settleHardshipSeason` (ruling msg_11f5c410e2b5).
 *  - Expiry: the day after the term the roster slot is released and the player is a free agent again; the earned
 *    salary stays on the season's books (the contract is not "terminated"). An early return changes nothing.
 */
export class HardshipError extends Error {
  constructor(readonly statusCode: 400 | 409 | 422 | 503, readonly code: string, message: string, readonly eligibility?: HardshipEligibility) { super(message); }
}

export const VETERAN_MIN_YOS = 3;

const dayMs = 86_400_000;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10);
const spanDays = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / dayMs) + 1;

export function hardshipGrants(save: SaveHandle): Record<string, HardshipGrant> {
  return ((savedSettings(save)[HARDSHIP_NAMESPACE] as Namespace | undefined)?.grants) ?? {};
}

/** Pure term and pay (exported for preview and tests). `teamGameDates` are the team's games on/after `start`. */
export function hardshipTerm(start: string, teamGameDates: readonly string[], regularSeasonStart: string, regularSeasonEnd: string, annualMinimum: number) {
  const thirdGame = [...teamGameDates].filter((d) => d >= start).sort()[2] ?? regularSeasonEnd;
  const tenth = addDays(start, 9);
  const end = [tenth > thirdGame ? tenth : thirdGame, regularSeasonEnd].sort()[0]!;
  const days = spanDays(start, end), seasonDays = spanDays(regularSeasonStart, regularSeasonEnd);
  return { start, end, days, seasonDays, pay: Math.round(annualMinimum * days / seasonDays) };
}

/** Read-only preview for one free agent: eligibility, term, pay/cap split and expiry, or the reason it is refused. */
export function hardshipPreview(save: SaveHandle, playerId: string, teamId?: string, date?: string) {
  const ctx = offseasonContext(save);
  const team = teamId ?? ctx.userTeamId;
  if (!team) throw new HardshipError(409, 'NO_USER_TEAM', 'This save has no managed team.');
  return quote(save, team, date ?? ctx.date, playerId);
}

function quote(save: SaveHandle, teamId: string, date: string, playerId: string) {
  const year = capYearOf(date);
  const eligibility = readHardshipEligibility(save, teamId, date);
  if (!eligibility.windowOpen) throw new HardshipError(409, 'HARDSHIP_WINDOW_CLOSED', eligibility.windowReason ?? 'Closed.', eligibility);
  if (eligibility.grantsAvailable < 1) {
    throw new HardshipError(409, 'HARDSHIP_NOT_ELIGIBLE', `${eligibility.qualifying} qualifying injured player(s); a hardship slot needs at least four, beyond any slot already used.`, eligibility);
  }
  const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  if (!p || p.retiredSeason !== null) throw new HardshipError(409, 'PLAYER_UNAVAILABLE', 'The player must be an active, unsigned free agent.');
  if (save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, playerId)).get()) throw new HardshipError(409, 'ALREADY_SIGNED', 'The player is already on a roster.');
  // Stub people from the import (no ratings: name and years of service are not sourced) are never signed: pay
  // depends on years of service, which would have to be invented.
  if (!new SaveReader(save).ratings([playerId]).get(playerId)) throw new HardshipError(422, 'PLAYER_EVIDENCE_MISSING', 'This person has no saved player profile (ratings and service history), so contract terms cannot be sourced.');
  // Imported saves list no in-season free agents; an unrostered, unretired player without a live contract is one.
  // As with waived-player signings, a missing current-season listing is created at signing.
  const listings = save.db.select().from(freeAgent).where(eq(freeAgent.playerId, playerId)).all();
  const currentListing = listings.find((f) => f.season === year);
  if (currentListing?.signedContractId) {
    const prior = save.db.select().from(contract).where(eq(contract.id, currentListing.signedContractId)).get();
    if (!prior || !(prior.terminatedDate !== null || (prior.termEnd !== null && prior.termEnd < date))) throw new HardshipError(409, 'ALREADY_SIGNED', 'The player is signed this season.');
  }
  const live = save.db.select({ c: contract, y: contractYear }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(and(eq(contract.playerId, playerId), isNull(contract.terminatedDate), eq(contractYear.season, year))).all()
    .filter(({ c }) => !(c.termEnd !== null && c.termEnd < date));
  if (live.length) throw new HardshipError(409, 'ALREADY_SIGNED', 'The player still has a live contract this season.');
  const tenDays = save.db.select().from(contract).where(and(eq(contract.playerId, playerId), eq(contract.teamId, teamId), eq(contract.startSeason, year),
    inArray(contract.type, ['TEN_DAY', 'HARDSHIP_TEN_DAY']))).all();
  if (tenDays.length >= 2) throw new HardshipError(422, 'TEN_DAY_LIMIT', 'A team may sign the same player to at most two 10-day contracts in a season (CBA II §9(c)).');
  const early = tenDays.find((c) => c.terminatedDate !== null && c.termEnd !== null && c.termEnd >= date);
  if (early) throw new HardshipError(422, 'TEN_DAY_TERM_RUNNING', `This player's terminated 10-day term runs through ${early.termEnd}; no new contract before then (CBA II §9(g)).`);
  const nsf = nextSeasonFinancials(save, year);
  if (!nsf) throw new HardshipError(422, 'BOOKS_EVIDENCE_UNAVAILABLE', `Missing ${year} league financials.`);
  const k = buildLeagueCalendar(year).keyDates;
  const gameDates = save.db.select({ d: game.date }).from(game)
    .where(and(or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId)), inArray(game.seasonType, ['REGULAR_SEASON', 'CUP_FINAL']))).all().map((g) => g.d);
  const term = hardshipTerm(date, gameDates, k.regularSeasonStart, k.regularSeasonEnd, minSalary(p.yos, nsf.lf));
  const current = currentCapYearBooks(save, teamId, year);
  const before = teamSalary(current.books, year, nsf.lf, { offseason: false }) + current.reservedSalary;
  // 3+ YOS: the team's cap/tax charge is the prorated 2-YOS minimum (CBA IV §6(h), VII §3(f)); pay stays full.
  const veteran = p.yos >= VETERAN_MIN_YOS;
  const capCharge = veteran ? hardshipTerm(date, gameDates, k.regularSeasonStart, k.regularSeasonEnd, minSalary(2, nsf.lf)).pay : term.pay;
  const after = before + capCharge;
  const ceiling = current.hardCap === 'APRON1' ? nsf.lf.apron1 : current.hardCap === 'APRON2' ? nsf.lf.apron2 : null;
  if (ceiling !== null && after > ceiling) throw new HardshipError(422, 'HARD_CAP_EXCEEDED', `This signing would take team salary to $${after.toLocaleString('en-US')}, above the hard cap at the ${current.hardCap === 'APRON1' ? 'first' : 'second'} apron.`);
  const owner = checkOwnerSpendingConstraint(save, teamId, after, year);
  if (!owner.allowed) throw new HardshipError(422, 'OWNER_SPENDING_LIMIT_EXCEEDED', owner.reason ?? 'The owner spending limit prevents this signing.');
  return {
    teamId, playerId, season: year, yos: p.yos, freeAgentId: currentListing?.id ?? null, eligibility,
    term: { start: term.start, end: term.end, days: term.days, expiresOn: addDays(term.end, 1) },
    pay: term.pay, capCharge, leagueReimbursement: term.pay - capCharge, veteranReimbursement: veteran, salaryBefore: before, salaryAfter: after,
    contractType: 'HARDSHIP_TEN_DAY' as const, slot: 'HARDSHIP' as const,
    sources: ['By-Laws §6.08', 'CBA II §9(a), §9(e)', 'CBA I §1(kk)(iii)', ...(veteran ? ['CBA IV §6(h)', 'CBA VII §3(f)'] : [])], note: HARDSHIP_MODEL_NOTE,
  };
}

const REQUEST_ID = /^[\w:-]{8,100}$/;

/** Authorize and sign in one writer transaction. Replays the stored grant for a repeated requestId. */
export function signHardshipPlayer(save: SaveHandle, body: unknown, opts: { teamId?: string; date?: string; system?: boolean } = {}) {
  const b = body as { playerId?: unknown; requestId?: unknown } | null;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'playerId' && k !== 'requestId')
    || typeof b.playerId !== 'string' || !/^[\w.:-]{1,200}$/.test(b.playerId) || typeof b.requestId !== 'string' || !REQUEST_ID.test(b.requestId)) {
    throw new HardshipError(400, 'INVALID_REQUEST', 'Send { playerId, requestId } (requestId: 8–100 letters, digits, - or :).');
  }
  const { playerId, requestId } = b as { playerId: string; requestId: string };
  try {
    return save.sqlite.transaction(() => {
      const ctx = offseasonContext(save);
      const teamId = opts.teamId ?? ctx.userTeamId;
      if (!teamId) throw new HardshipError(409, 'NO_USER_TEAM', 'This save has no managed team.');
      const key = `${teamId}:${requestId}`;
      const prior = hardshipGrants(save)[key];
      if (prior) {
        if (prior.playerId !== playerId) throw new HardshipError(409, 'REQUEST_REUSED', 'This requestId already signed a different player.');
        return { applied: false as const, replayed: true as const, grant: prior };
      }
      // System (CPU) signings run inside the day's writer transaction, live commit included.
      if (!opts.system && liveSessionManager.getActiveSession()) throw new HardshipError(409, 'LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
      const today = opts.date ?? ctx.date;
      const q = quote(save, teamId, today, playerId);
      const n = save.db.select({ id: contract.id }).from(contract).where(and(eq(contract.teamId, teamId), eq(contract.type, 'HARDSHIP_TEN_DAY'), eq(contract.startSeason, q.season))).all().length + 1;
      const contractId = `hardship-${teamId}-${q.season}-${n}-${playerId}`;
      const authorizationId = `hardship-auth-${teamId}-${q.season}-${n}`;
      save.db.insert(contract).values({ id: contractId, playerId, teamId, type: 'HARDSHIP_TEN_DAY', mechanism: 'MINIMUM', signedDate: today, startSeason: q.season,
        tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false,
        signedViaSignAndTrade: false, offerSheetArenasAveraging: false, termEnd: q.term.end }).run();
      save.db.insert(contractYear).values({ id: `${contractId}-${q.season}`, contractId, teamId, season: q.season, baseSalary: q.pay, capHit: q.capCharge, taxHit: q.capCharge,
        guaranteeType: 'FULL', guaranteeAmount: q.pay, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0,
        isReimbursedMin: q.veteranReimbursement, leagueReimbursement: q.veteranReimbursement ? q.leagueReimbursement : null }).run();
      assignArrivalJersey(save, teamId, playerId);
      save.db.insert(rosterSlot).values({ id: `slot-${playerId}`, teamId, playerId, slotType: 'HARDSHIP', since: today, twoWayActiveGames: 0, isInactive: false }).run();
      if (q.freeAgentId) save.db.update(freeAgent).set({ signedContractId: contractId }).where(eq(freeAgent.id, q.freeAgentId)).run();
      else save.db.insert(freeAgent).values({ id: `fa-${q.season}-${playerId}`, playerId, season: q.season, type: 'UFA', priorTeamId: null, birdLevel: 'NONE', capHoldId: null, signedContractId: contractId }).run();
      // Close any other open listing (e.g. next offseason's): the same player cannot be signed twice.
      save.db.update(freeAgent).set({ signedContractId: contractId }).where(and(eq(freeAgent.playerId, playerId), isNull(freeAgent.signedContractId))).run();
      const ledgerId = `hardship-sign-${contractId}`;
      save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: today, date: today, season: q.season,
        phase: ctx.phase as typeof transactionLedger.$inferInsert.phase, type: 'HARDSHIP_SIGN', teamId, teamIds: [teamId], playerIds: [playerId], pickIds: [],
        salaryDelta: q.salaryAfter - q.salaryBefore, cashDelta: 0, contractId,
        notes: `Hardship 10-day ${q.term.start}–${q.term.end} (${q.term.days} days); authorization ${authorizationId}. ${HARDSHIP_MODEL_NOTE}` }).run();
      produceNativeSigningInTransaction(save, contractId, today);
      clearSavedActiveLists(save, [teamId]);
      const grant: HardshipGrant = { authorizationId, requestId, teamId, season: q.season, date: today, playerId, contractId,
        termStart: q.term.start, termEnd: q.term.end, termDays: q.term.days, pay: q.pay, capCharge: q.capCharge, leagueReimbursement: q.leagueReimbursement };
      updateSettingsNamespace(save, HARDSHIP_NAMESPACE, (v) => {
        const ns = (v ?? {}) as Namespace;
        return { ...ns, grants: { ...(ns.grants ?? {}), [key]: grant } };
      });
      return { applied: true as const, replayed: false as const, grant, ledgerId };
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new HardshipError(503, 'SAVE_BUSY', 'The save is busy; nothing changed.');
    throw error;
  }
}

export { expireDatedTenDays, unresolvedTenDays } from './tenDayExpiry.js';

export { settleHardshipSeason } from './hardshipSettlement.js';
