import { minSalary } from '@nba/cba';
import { contract, freeAgent, inboxMessage, player, transactionLedger, twoWayConversion, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { agencyLeverage } from '../agencies/service.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { averageSalary, nextSeasonFinancials } from '../offseason/financials.js';
import { commitSigning, offerContract, scheduleFor, teamSigningState, type FaOffer } from '../offseason/freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, PUBLIC_DEMAND } from '../offseason/market.js';
import { offseasonContext } from '../offseason/options.js';
import { savedMetaColumns, savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';
import { clearSavedActiveLists, sha256 } from '../season/activeLists.js';
import { liveSessionManager } from '../season/liveSession.js';
import { canonicalJson } from '../season/replay.js';
import { personNames } from './hardshipAlerts.js';
import { ConversionError, conversionPreview, currentCapYearBooks, type ConversionErrorCode } from './twoWayConversion.js';
import { checkDatedSigning, datedSigningPlan } from './datedSigning.js';

/**
 * Plan 1B: negotiated two-way → standard replacement (CBA II §11(f),(g); audit row "Standard conversion vs
 * negotiated deal"). Unlike the unilateral conversion, the team offers NEW standard terms (salary, years,
 * raises) under an applicable signing authority (cap room, an exception or the minimum); the player answers on
 * the next processed day with the free-agent decision model (his market value and seeded ask, agency premium).
 * On acceptance the agreed terms are revalidated under the day's lock and committed through the shared signing
 * writer: the two-way is voided (terminated) and the new contract and its standard slot replace it. One receipt
 * stores the exact terms and accounting. Exhibit 10 terms are not offered (not modeled). Bird rights are not
 * credited from two-way service (conservative: no Bird mechanism).
 *
 * Minimum offers name an annual rate; paid first-year salary uses the remaining season.
 * Other negotiated amounts are actual contract pay. Signing exceptions retain their
 * dated CBA limits and fail closed without the required January 10 balances.
 */

export const NEGOTIATION_NAMESPACE = 'twoWayNegotiation';
export const NEGOTIATED_MECHANISMS = ['CAP_ROOM', 'NT_MLE', 'TP_MLE', 'ROOM_MLE', 'BAE', 'MINIMUM'] as const;
export type NegotiatedMechanism = (typeof NEGOTIATED_MECHANISMS)[number];
export type NegotiatedStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'WITHDRAWN' | 'VOID';
/** Terms and blockers that, if changed, make an earlier preview stale. */
const WINDOW_CODES = new Set(['CONVERSION_WINDOW_CLOSED', 'CONTRACT_TERM_UNAVAILABLE']);

export interface NegotiatedTerms { mechanism: NegotiatedMechanism; years: number; firstYearSalary: number; raisePct: number }
export interface NegotiatedOffer {
  id: string;
  idempotencyKey: string;
  requestHash: string;
  teamId: string;
  playerId: string;
  predecessorContractId: string;
  capYear: number;
  terms: NegotiatedTerms;
  salaries: number[];
  pricingVersion?: 'DATED_SIGNING_V1';
  status: NegotiatedStatus;
  createdDate: string;
  decidedDate: string | null;
  explanation: string | null;
  quoteVersion: string;
  successorContractId: string | null;
  conversionId: string | null;
}
type Namespace = { offers?: Record<string, NegotiatedOffer> };

export function negotiatedOffers(save: SaveHandle): Record<string, NegotiatedOffer> {
  return ((savedSettings(save)[NEGOTIATION_NAMESPACE] as Namespace | undefined)?.offers) ?? {};
}
const putOffer = (save: SaveHandle, o: NegotiatedOffer) =>
  updateSettingsNamespace(save, NEGOTIATION_NAMESPACE, (v) => { const cur = (v ?? {}) as Namespace; return { ...cur, offers: { ...(cur.offers ?? {}), [o.id]: o } }; });

export function parseTerms(raw: unknown): NegotiatedTerms {
  const o = raw as Partial<NegotiatedTerms> | null;
  const bad = (m: string) => new ConversionError(400, 'INVALID_REQUEST', m);
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad('The terms must be a JSON object.');
  if (!NEGOTIATED_MECHANISMS.includes(o.mechanism as NegotiatedMechanism)) throw bad(`mechanism must be one of ${NEGOTIATED_MECHANISMS.join(', ')}.`);
  if (!Number.isInteger(o.years) || o.years! < 1 || o.years! > 5) throw bad('years must be a whole number from 1 to 5.');
  if (!Number.isInteger(o.firstYearSalary) || o.firstYearSalary! < 1 || o.firstYearSalary! > 200_000_000) throw bad('firstYearSalary must be a whole number of dollars.');
  if (typeof o.raisePct !== 'number' || !Number.isFinite(o.raisePct) || o.raisePct < 0 || o.raisePct > 0.08) throw bad('raisePct must be between 0 and 0.08.');
  return { mechanism: o.mechanism!, years: o.years!, firstYearSalary: o.firstYearSalary!, raisePct: o.raisePct };
}

/** Every check and number of a negotiated replacement, read-only. Subject errors (ownership, contract) throw. */
function plan(save: SaveHandle, contractId: string, terms: NegotiatedTerms, date?: string) {
  const unilateral = conversionPreview(save, contractId);
  const ctx = offseasonContext(save);
  const today = date ?? ctx.date;
  const year = unilateral.capYear, teamId = unilateral.teamId, playerId = unilateral.playerId;
  const nsf = nextSeasonFinancials(save, year);
  if (!nsf) throw new ConversionError(422, 'BOOKS_EVIDENCE_UNAVAILABLE', `No ${year} league financials to price the agreement.`);
  const row = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  const profile = playerProfiles(save, [playerId], today).get(playerId);
  if (!row || !profile || profile.ovr === null) throw new ConversionError(422, 'PLAYER_EVIDENCE_MISSING', 'The player has no saved profile (ratings and service), so his answer cannot be modeled.');
  const salaries = scheduleFor(terms.firstYearSalary, terms.years, terms.raisePct);
  const offer: FaOffer = { id: `negconv-${contractId}`, season: year, playerId, teamId, mechanism: terms.mechanism, salaries, raisePct: terms.raisePct,
    status: 'PENDING', createdDate: today, decidedDate: null, explanation: null, contractId: null };
  const priced = datedSigningPlan(save, offerContract(save, offer), row.yos, nsf, today);
  const k = priced.contract;
  const current = currentCapYearBooks(save, teamId, year);
  // The two-way is voided by the agreement: price the new deal against books without it (same as the unilateral path).
  const state = { ...teamSigningState(save, teamId, year - 1), hardCap: current.hardCap,
    books: { ...current.books, contracts: current.books.contracts.filter((c) => c.id !== contractId), deadMoney: [...current.books.deadMoney, { season: year, amount: current.reservedSalary }] } };
  const v = checkDatedSigning(k, { playerId, yos: row.yos, birdRights: 'NONE' }, state, nsf, averageSalary(save, year), today);
  const owner = checkOwnerSpendingConstraint(save, teamId, v.postSalary, year);
  const blockers: { code: string; detail: string }[] = [
    ...unilateral.quote.blockers.filter((b) => WINDOW_CODES.has(b.code)),
    ...priced.blockers,
    ...v.violations.map((x) => ({ code: x.code, detail: x.detail })),
    ...(owner.allowed ? [] : [{ code: 'OWNER_SPENDING_LIMIT_EXCEEDED', detail: owner.reason ?? 'The owner spending limit prevents this agreement.' }]),
  ];
  // Public reading only: market value x public demand (the CPU's own pricing); the seeded ask stays private.
  const current_ = { ...profile, nextYos: row.yos };
  const market = marketSalary(buildMarketModel(save, year), current_, nsf.lf);
  const lev = agencyLeverage(save, playerId, teamId);
  const premium = lev.retaliating ? 1 + lev.salaryPremium : 1;
  const ratio = offerValue(priced.annualizedSalaries, profile.age) / (market * PUBLIC_DEMAND * premium);
  const interest = ratio >= 1.05 ? 'The offer is above what he is publicly asking for.' : ratio >= 0.95 ? 'The offer is close to what he is publicly asking for.' : 'The offer is below what he is publicly asking for.';
  const body = {
    contractId, playerId, teamId, capYear: year, date: today, terms, salaries: k.years.map(y => y.baseSalary), contract: k.years.map((y) => ({ season: y.season, baseSalary: y.baseSalary, guarantee: y.guarantee })),
    authority: { mechanism: terms.mechanism, exceptionUsed: v.exceptionUsed ?? null, usesCapRoom: v.usesCapRoom, hardCapAfter: v.hardCapAfter },
    payroll: { teamSalaryBefore: v.preSalary, teamSalaryAfter: v.postSalary, cap: nsf.lf.cap, tax: nsf.lf.tax, apron1: nsf.lf.apron1, apron2: nsf.lf.apron2 },
    unilateralAlternative: { originalTerm: unilateral.originalTerm, currentSeasonStandardPay: unilateral.quote.currentSeason?.standardPay ?? null },
    deadline: unilateral.deadline, blockers,
    interest: { reading: interest, publicAsk: Math.round(market * PUBLIC_DEMAND * premium), agencyPremium: lev.retaliating, answersOn: 'the next processed day' },
    basis: { salary: terms.mechanism === 'MINIMUM' ? 'PRORATED_MINIMUM' as const : 'NEGOTIATED_AMOUNT' as const, source: 'CBA_2023' as const,
      annualMinimum: priced.minimum.annualSalary, remainingDays: priced.minimum.remainingDays, totalDays: priced.minimum.totalDays },
    note: 'Minimum offers name an annual rate; first-season pay covers the remaining regular-season days, including the signing day. The player answers tomorrow, so minimum pay is priced again on that date. Other negotiated salaries are the actual contract amounts. Exception use follows the dated CBA limits; missing January 10 balances block later use. Two-way service adds no Bird rights. No Exhibit 10.',
  };
  return { dto: { ...body, ok: blockers.length === 0, expectedVersion: sha256(canonicalJson(body)) }, offer, k, v, nsf, unilateral, profile: current_, market, premium, annualizedSalaries: priced.annualizedSalaries };
}

export function negotiatedPreview(save: SaveHandle, contractId: string, raw: unknown) {
  return plan(save, contractId, parseTerms(raw)).dto;
}

function parseCommand(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConversionError(400, 'INVALID_REQUEST', 'The body must be a JSON object.');
  const { terms, expectedVersion, idempotencyKey, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) throw new ConversionError(400, 'INVALID_REQUEST', `Unknown field(s): ${Object.keys(rest).join(', ')}.`);
  if (typeof expectedVersion !== 'string' || !/^[0-9a-f]{64}$/.test(expectedVersion)) throw new ConversionError(400, 'INVALID_REQUEST', 'expectedVersion must be the version returned by the preview.');
  if (typeof idempotencyKey !== 'string' || !/^[\w.:-]{8,128}$/.test(idempotencyKey)) throw new ConversionError(400, 'INVALID_REQUEST', 'idempotencyKey must be 8–128 safe characters.');
  return { terms: parseTerms(terms), expectedVersion, idempotencyKey };
}

function immediate<T>(save: SaveHandle, fn: () => T): T {
  try { return save.sqlite.transaction(fn).immediate(); }
  catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new ConversionError(503, 'SAVE_BUSY', 'The save is busy with another change. Nothing was changed; try again.');
    throw error;
  }
}

/** Make (or idempotently repeat) a negotiated offer. The player answers on the next processed day. */
export function offerNegotiatedConversion(save: SaveHandle, contractId: string, raw: unknown): { offer: NegotiatedOffer; applied: boolean } {
  const cmd = parseCommand(raw);
  const requestHash = sha256(canonicalJson({ contractId, ...cmd }));
  return immediate(save, () => {
    const offers = Object.values(negotiatedOffers(save));
    const prior = offers.find((o) => o.idempotencyKey === cmd.idempotencyKey);
    if (prior) {
      if (prior.requestHash !== requestHash) throw new ConversionError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different offer.');
      return { offer: prior, applied: false };
    }
    if (save.db.select().from(twoWayConversion).where(eq(twoWayConversion.predecessorContractId, contractId)).get()) throw new ConversionError(409, 'ALREADY_CONVERTED', 'This two-way contract was already converted.');
    if (offers.some((o) => o.predecessorContractId === contractId && o.status === 'PENDING')) throw new ConversionError(409, 'OFFER_PENDING', 'An offer for this contract is already pending. Withdraw it first.');
    if (liveSessionManager.getActiveSession()) throw new ConversionError(409, 'LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
    const p = plan(save, contractId, cmd.terms);
    if (p.dto.expectedVersion !== cmd.expectedVersion) throw new ConversionError(409, 'STALE_VERSION', 'The contract, roster, books or deadline changed since the preview. Reload it and try again.');
    if (!p.dto.ok) throw new ConversionError(422, p.dto.blockers[0]!.code as ConversionErrorCode, p.dto.blockers.map((b) => b.detail).join(' '), p.dto.blockers);
    const offer: NegotiatedOffer = {
      id: `negconv-${contractId}-${offers.filter((o) => o.predecessorContractId === contractId).length + 1}`, idempotencyKey: cmd.idempotencyKey, requestHash,
      teamId: p.dto.teamId, playerId: p.dto.playerId, predecessorContractId: contractId, capYear: p.dto.capYear, terms: cmd.terms, salaries: p.dto.salaries,
      pricingVersion: 'DATED_SIGNING_V1',
      status: 'PENDING', createdDate: p.dto.date, decidedDate: null, explanation: null, quoteVersion: p.dto.expectedVersion, successorContractId: null, conversionId: null,
    };
    putOffer(save, offer);
    return { offer, applied: true };
  });
}

export function withdrawNegotiatedConversion(save: SaveHandle, offerId: string): { offer: NegotiatedOffer; applied: boolean } {
  if (typeof offerId !== 'string' || !/^[\w.:-]{1,240}$/.test(offerId)) throw new ConversionError(400, 'INVALID_REQUEST', 'Name an offer id.');
  return immediate(save, () => {
    const offer = negotiatedOffers(save)[offerId];
    if (!offer) throw new ConversionError(404, 'OFFER_NOT_FOUND', 'Offer not found.');
    if (offer.teamId !== savedMetaColumns(save).userTeamId) throw new ConversionError(403, 'NOT_USER_CONTRACT', 'Only your own offers can be withdrawn.');
    if (offer.status === 'WITHDRAWN') return { offer, applied: false };
    if (offer.status !== 'PENDING') throw new ConversionError(409, 'OFFER_CLOSED', `This offer is already ${offer.status.toLowerCase()}.`);
    const done: NegotiatedOffer = { ...offer, status: 'WITHDRAWN', decidedDate: offseasonContext(save).date, explanation: 'Withdrawn by your front office.' };
    putOffer(save, done);
    return { offer: done, applied: true };
  });
}

/**
 * Daily: the player answers each pending offer made before `date`. Terms are revalidated (ownership, window,
 * slot, authority, owner limit); an offer that no longer validates is VOID with the reason and changes nothing.
 * An accepted offer commits in a savepoint, so a failing write leaves no contract, roster, cap or receipt change.
 * Call inside the day's transaction.
 */
export function answerNegotiatedConversions(save: SaveHandle, date: string): NegotiatedOffer[] {
  const pending = Object.values(negotiatedOffers(save)).filter((o) => o.status === 'PENDING' && o.createdDate < date).sort((a, b) => a.id.localeCompare(b.id));
  const out: NegotiatedOffer[] = [];
  const { saveSeed } = savedMetaColumns(save);
  for (const o of pending) {
    const close = (status: NegotiatedStatus, explanation: string, extra: Partial<NegotiatedOffer> = {}) => {
      const done = { ...o, status, decidedDate: date, explanation, ...extra };
      putOffer(save, done); out.push(done); return done;
    };
    if (o.pricingVersion !== 'DATED_SIGNING_V1') {
      notify(save, close('VOID', 'This pending offer uses the previous full-season pricing. Submit a new dated quote; the two-way contract is unchanged.'), date);
      continue;
    }
    let p: ReturnType<typeof plan>;
    try {
      p = plan(save, o.predecessorContractId, o.terms, date);
    } catch (e) {
      if (!(e instanceof ConversionError)) throw e;
      notify(save, close('VOID', `The offer is void: ${e.message}`), date);
      continue;
    }
    if (!p.dto.ok) { notify(save, close('VOID', `The offer is void: ${p.dto.blockers.map((b) => b.detail).join(' ')}`), date); continue; }
    // The player's seeded (private) ask for this cap year at full strength: no free-agency easing applies in-season.
    const ask = Math.round(askingSalary(saveSeed, o.capYear, p.profile, p.market, 0, minSalary(p.profile.nextYos, p.nsf.lf)) * p.premium);
    if (offerValue(p.annualizedSalaries, p.profile.age) < ask) {
      notify(save, close('REJECTED', `${p.profile.name} declined: the offer is below what he wants for a standard contract. He stays on his two-way deal, and the unilateral conversion remains available.`), date);
      continue;
    }
    let committed: { contractId: string; conversionId: string } | null = null;
    try {
      committed = save.sqlite.transaction(() => commitAgreement(save, o, p, date))();
    } catch (e) {
      if (!(e instanceof ConversionError)) throw e;
      notify(save, close('VOID', `The agreement could not be completed: ${e.message} Nothing was changed.`), date);
      continue;
    }
    notify(save, close('ACCEPTED', `${p.profile.name} accepted: ${o.terms.years}-year standard contract starting at $${p.k.years[0]!.baseSalary.toLocaleString('en-US')} (${o.terms.mechanism}). His two-way contract is void.`,
      { successorContractId: committed.contractId, conversionId: committed.conversionId, salaries: p.k.years.map(y => y.baseSalary) }), date);
  }
  return out;
}

function commitAgreement(save: SaveHandle, o: NegotiatedOffer, p: ReturnType<typeof plan>, date: string) {
  const { dto, offer, k, v, nsf, unilateral } = p;
  if (save.db.select().from(twoWayConversion).where(eq(twoWayConversion.predecessorContractId, o.predecessorContractId)).get()) throw new ConversionError(409, 'ALREADY_CONVERTED', 'This two-way contract was already converted.');
  // Void the two-way on the effective date; the shared writer then replaces its slot with the standard one.
  save.db.update(contract).set({ terminatedDate: date }).where(eq(contract.id, o.predecessorContractId)).run();
  const listing = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, o.playerId), eq(freeAgent.season, o.capYear))).get();
  if (listing?.signedContractId && listing.signedContractId !== o.predecessorContractId) throw new ConversionError(409, 'ALREADY_CONVERTED', 'The player\'s current listing references another signing.');
  const rights = { type: 'UFA' as const, priorTeamId: o.teamId, birdLevel: 'NONE' as const, capHoldId: null, signedContractId: null };
  if (listing) save.db.update(freeAgent).set(rights).where(eq(freeAgent.id, listing.id)).run();
  else save.db.insert(freeAgent).values({ id: `fa-${o.capYear}-${o.playerId}`, playerId: o.playerId, season: o.capYear, ...rights }).run();
  const contractId = commitSigning(save, nsf, { ...offer, status: 'ACCEPTED', decidedDate: date }, v, date, k);
  clearSavedActiveLists(save, [o.teamId]);
  const ledgerId = `convert-${o.predecessorContractId}`, conversionId = `conversion-${o.predecessorContractId}`;
  save.db.insert(transactionLedger).values({
    id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: date, date, season: o.capYear, phase: offseasonContext(save).phase as typeof transactionLedger.$inferInsert.phase,
    type: 'CONVERT_TWO_WAY', teamId: o.teamId, teamIds: [o.teamId], playerIds: [o.playerId], pickIds: [], salaryDelta: v.postSalary - v.preSalary, cashDelta: 0,
    exceptionUsed: v.exceptionUsed?.type ?? null, hardCapTriggered: null,
    tradeId: null, contractId, notes: `Negotiated two-way replacement (CBA II §11(f),(g)) via ${o.terms.mechanism}; two-way voided. ${dto.note}`,
  }).run();
  save.db.insert(twoWayConversion).values({
    id: conversionId, season: o.capYear, teamId: o.teamId, playerId: o.playerId, predecessorContractId: o.predecessorContractId, successorContractId: contractId,
    mode: 'NEGOTIATED', idempotencyKey: o.idempotencyKey, requestHash: o.requestHash, quoteHash: dto.expectedVersion,
    quote: { ...dto, offerId: o.id, acceptedOn: date } as unknown as Record<string, unknown>, originalTerm: unilateral.originalTerm, effectiveDate: date,
    noticeClockSource: 'SIMULATED_SCHEDULE', currentSeasonStandardPay: k.years[0]!.baseSalary, currentSeasonTwoWayPay: unilateral.quote.currentSeason?.twoWayPay ?? 0,
    ruleVersion: `${unilateral.quote.ruleVersion}+NEGOTIATED`, ledgerId,
  }).run();
  return { contractId, conversionId };
}

function notify(save: SaveHandle, o: NegotiatedOffer, date: string) {
  if (o.teamId !== savedMetaColumns(save).userTeamId) return;
  const subject = o.status === 'ACCEPTED' ? 'two-way conversion agreed' : o.status === 'REJECTED' ? 'conversion offer declined' : 'conversion offer void';
  save.db.insert(inboxMessage).values({ id: `negconv-reply-${o.id}`, date, category: 'AGENT', from: 'Player\'s agent', fromPersonId: null,
    subject: `${personNames(save, [o.playerId]).get(o.playerId) ?? o.playerId}: ${subject}`, body: o.explanation ?? '', actions: [], read: false, resolved: false }).onConflictDoNothing().run();
}

/** Roster view: the managed team's live two-way contracts with the unilateral preview (or refusal) and negotiated offers. */
export function twoWayConversionView(save: SaveHandle) {
  const { userTeamId } = savedMetaColumns(save);
  if (!userTeamId) return { contracts: [], mechanisms: [...NEGOTIATED_MECHANISMS], recent: [] };
  const rows = save.db.select().from(contract).where(and(eq(contract.teamId, userTeamId), eq(contract.type, 'TWO_WAY'))).all().filter((c) => !c.terminatedDate);
  const names = personNames(save, rows.map((r) => r.playerId));
  const offers = Object.values(negotiatedOffers(save));
  const yos = new Map(save.db.select({ id: player.personId, yos: player.yos }).from(player).all().map((p) => [p.id, p.yos]));
  return {
    mechanisms: [...NEGOTIATED_MECHANISMS],
    contracts: rows.map((c) => {
      let unilateral: ReturnType<typeof conversionPreview> | null = null, refusal: string | null = null;
      try { unilateral = conversionPreview(save, c.id); } catch (e) { if (!(e instanceof ConversionError)) throw e; refusal = e.message; }
      return { contractId: c.id, playerId: c.playerId, name: names.get(c.playerId) ?? c.playerId, yos: yos.get(c.playerId) ?? null, unilateral, refusal,
        offers: offers.filter((o) => o.predecessorContractId === c.id).sort((a, b) => b.id.localeCompare(a.id)) };
    }),
    recent: offers.filter((o) => o.teamId === userTeamId && o.status !== 'PENDING').sort((a, b) => (b.decidedDate ?? '').localeCompare(a.decidedDate ?? '')).slice(0, 5)
      .map((o) => ({ ...o, name: personNames(save, [o.playerId]).get(o.playerId) ?? o.playerId })),
  };
}
