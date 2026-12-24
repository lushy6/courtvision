import { createHash } from 'node:crypto';
import { contractExtension, contractTradeRestriction, extensionOffer, inboxMessage, transactionLedger, type ContractHistoryPayload, type EvidenceContractYear, type ExtensionSnapshot, type FixedExtensionAgreement, type SaveHandle } from '@nba/schema';
import { and, eq, lte } from 'drizzle-orm';
import { DV_PERCENT_ADJUSTMENT_POLICY, originalTermSnapshot, parseDesignatedPercentExtensionAgreement, parseFixedExtensionAgreement, parseRookiePercentExtensionAgreement, readAcceptedCommitments, ROOKIE_AWARD_RESOLUTION_POLICY, ROOKIE_PERCENT_ADJUSTMENT_POLICY } from '../save/extensionCommitments.js';
import { extensionClock } from './extensionClock.js';
import { checkExtensionContinuity, invalidateExtensionContinuityInTransaction, type ExtensionContinuityClock } from './extensionContinuity.js';
import { decideExtensionOfferInTransaction, EXTENSION_WILLINGNESS_LABEL, EXTENSION_WILLINGNESS_MODEL, EXTENSION_WILLINGNESS_PERCENT_LABEL, EXTENSION_WILLINGNESS_PERCENT_MODEL, ExtensionWillingnessUnavailable } from './extensionDecisions.js';
import { pendingExtensionPromise, recordContractPromise } from './contractPromises.js';
import { inspectFixedExtensionAt, isPercentTerms, isRookiePercentTerms, normalizeExtensionInspectionTerms, type ExtensionInspectionTerms, type FixedExtensionInspectionTerms, type PercentExtensionInspectionTerms } from './extensionReadService.js';
import { readEffectivePlayerAccolades } from './extensionEvidence.js';
import { ACCEPTANCE_FORECAST_LABEL, ACCEPTANCE_FORECAST_MODEL, ACCEPTANCE_FORECAST_POLICY } from './extensionForecast.js';

/**
 * Next-day veteran extension responses (internal simulation capability; never routed). Runs inside the
 * parent simulation write transaction at the noon actually reached. Each due offer is decided in its own
 * savepoint: any failure rolls that offer's effects back and records VOID, never aborting the simulation.
 */
export const EXTENSION_ACCEPTED_TRACKING_END = 'EXTENSION_ACCEPTED: tracking ends; acceptance-history writer not implemented';
export type ExtensionResponseOutcome = 'ACCEPTED' | 'REJECTED' | 'VOID' | 'LAPSED' | 'ERROR';
export interface ExtensionResponseSummary { offerId: string; contractId: string; playerId: string; outcome: ExtensionResponseOutcome; reasons: string[]; extensionId?: string; decisionId?: string }
type Offer = typeof extensionOffer.$inferSelect;

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const envelope = (value: unknown): ExtensionSnapshot => ({ version: 1, data: JSON.parse(JSON.stringify(value)) });
/** Signals a load-bearing reason to VOID; thrown so the offer's savepoint rolls back everything first. */
class VoidOffer extends Error { constructor(public readonly reasons: string[]) { super(reasons.join('; ')); } }
const voidWith = (...reasons: string[]): never => { throw new VoidOffer(reasons.map(r => r.slice(0, 512))); };

/** Cheap guard for the day boundary: no due PENDING offer means no response work at all. */
export function hasDueExtensionOffers(save: SaveHandle, asOf: string): boolean {
  return !!save.sqlite.prepare("SELECT 1 FROM extension_offer WHERE status='PENDING' AND respond_on <= ? LIMIT 1").get(asOf);
}

function proposalTerms(offer: Offer): ExtensionInspectionTerms {
  const d = offer.proposal?.data as Record<string, any> | undefined;
  if (offer.kind === 'DESIGNATED') {
    const p = d?.percentageYears;
    if (!d || offer.proposal.version !== 1 || d.kind !== 'DESIGNATED_VETERAN_PERCENT_PROPOSAL' || d.playerId !== offer.playerId || d.currentContractId !== offer.contractId || d.teamId !== offer.teamId || !Number.isSafeInteger(d.firstSeason)
      || d.firstYearTerms?.kind !== 'DV_PERCENT' || !Number.isSafeInteger(d.firstYearTerms.basisPoints) || Object.keys(d.firstYearTerms).length !== 2 || 'years' in d
      || !Array.isArray(p) || p.length < 1 || p.length > 5 || p.some((y: any, i: number) => !y || Object.keys(y).length !== 4 || y.season !== d.firstSeason + i || !Number.isSafeInteger(y.relativeToFirstYearBasisPoints) || y.option !== 'NONE' || y.guarantee !== 'FULL'))
      return voidWith('EXTENSION_OFFER_MALFORMED: saved proposal is not a bounded designated-veteran percentage schedule');
    // Re-run the public bounds (first ratio 10000, bounded integers) on the persisted request.
    try { return normalizeExtensionInspectionTerms({ playerId: offer.playerId, contractId: offer.contractId, firstSeason: d.firstSeason, clause: { kind: 'CAP_PERCENT', basisPoints: d.firstYearTerms.basisPoints }, relativeBasisPoints: p.map((y: any) => y.relativeToFirstYearBasisPoints) }); }
    catch (error) { return voidWith(`EXTENSION_OFFER_MALFORMED: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (offer.kind === 'ROOKIE' && d?.kind === 'ROOKIE_PERCENT_PROPOSAL') {
    const p = d.percentageYears, t = d.firstYearTerms;
    if (offer.proposal.version !== 1 || d.playerId !== offer.playerId || d.currentContractId !== offer.contractId || d.teamId !== offer.teamId || !Number.isSafeInteger(d.firstSeason) || 'years' in d
      || !t || Object.keys(t).sort().join('|') !== 'baseBasisPoints|higherBasisPoints|kind|qualification' || t.kind !== 'ROOKIE_PERCENT' || t.baseBasisPoints !== 2500 || !Number.isSafeInteger(t.higherBasisPoints) || t.qualification !== 'ANY_HIGHER_MAX_CRITERION'
      || !Array.isArray(p) || p.length < 1 || p.length > 5 || p.some((y: any, i: number) => !y || Object.keys(y).length !== 4 || y.season !== d.firstSeason + i || !Number.isSafeInteger(y.relativeToFirstYearBasisPoints) || y.option !== 'NONE' || y.guarantee !== 'FULL'))
      return voidWith('EXTENSION_OFFER_MALFORMED: saved proposal is not a bounded rookie percentage schedule');
    try { return normalizeExtensionInspectionTerms({ playerId: offer.playerId, contractId: offer.contractId, firstSeason: d.firstSeason, clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: t.higherBasisPoints }, relativeBasisPoints: p.map((y: any) => y.relativeToFirstYearBasisPoints) }); }
    catch (error) { return voidWith(`EXTENSION_OFFER_MALFORMED: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const years = d?.years;
  if (!d || offer.proposal.version !== 1 || d.kind !== (offer.kind === 'ROOKIE' ? 'ROOKIE_FIXED_PROPOSAL' : 'STANDARD_VETERAN_FIXED_PROPOSAL') || !['VETERAN','ROOKIE'].includes(offer.kind) || d.playerId !== offer.playerId || d.currentContractId !== offer.contractId || d.teamId !== offer.teamId
    || !Number.isSafeInteger(d.firstSeason) || !Array.isArray(years) || years.length < 1 || years.length > (offer.kind === 'ROOKIE' ? 5 : 4)
    || years.some((y: any, i: number) => !y || y.season !== d.firstSeason + i || !Number.isSafeInteger(y.baseSalary) || y.baseSalary <= 0 || y.option !== 'NONE' || y.likelyBonus !== 0 || y.unlikelyBonus !== 0 || y.guarantee?.type !== 'FULL' || y.guarantee?.amount !== y.baseSalary))
    return voidWith('EXTENSION_OFFER_MALFORMED: saved proposal is not a bounded fixed veteran schedule');
  return { playerId: offer.playerId, contractId: offer.contractId, firstSeason: d.firstSeason as number, salaries: years.map((y: any) => y.baseSalary as number) };
}

function ledgerClock(save: SaveHandle) {
  const s = save.sqlite.prepare('SELECT season, phase FROM season ORDER BY season DESC LIMIT 1').get() as { season: number; phase: typeof transactionLedger.$inferInsert.phase } | undefined;
  return s ?? voidWith('EXTENSION_LEDGER_CLOCK_UNAVAILABLE: no saved season/phase');
}

function respondOne(save: SaveHandle, offer: Offer, clock: ExtensionContinuityClock): ExtensionResponseSummary {
  const base = { offerId: offer.id, contractId: offer.contractId, playerId: offer.playerId };
  const at = clock.evidenceAsOf;
  const cas = (set: Partial<typeof extensionOffer.$inferInsert>) => {
    const r = save.db.update(extensionOffer).set(set).where(and(eq(extensionOffer.id, offer.id), eq(extensionOffer.status, 'PENDING'))).run();
    if (r.changes !== 1) throw new Error('Offer is no longer PENDING (compare-and-set failed)');
  };
  // 1. Expiry.
  if (at > offer.expiresAt) {
    const reasons = ['EXTENSION_OFFER_EXPIRED'];
    cas({ status: 'LAPSED', responseSnapshot: envelope({ outcome: 'LAPSED', at, onET: clock.executedOnET, reasons }) });
    return { ...base, outcome: 'LAPSED', reasons };
  }
  // 2. Actual ownership, termination and retirement.
  const c = save.sqlite.prepare('SELECT c.player_id,c.team_id,c.terminated_date,p.retired_season FROM contract c LEFT JOIN player p ON p.person_id=c.player_id WHERE c.id=?').get(offer.contractId) as { player_id: string; team_id: string; terminated_date: string | null; retired_season: number | null } | undefined;
  if (!c || c.player_id !== offer.playerId) voidWith('EXTENSION_CONTRACT_IDENTITY: contract missing or belongs to another player');
  if (c!.team_id !== offer.teamId) voidWith('EXTENSION_OWNERSHIP_CHANGED: contract no longer belongs to the offering team');
  if (c!.terminated_date !== null) voidWith('EXTENSION_CONTRACT_TERMINATED: contract was terminated before the response');
  if (c!.retired_season !== null) voidWith('EXTENSION_PLAYER_RETIRED: player retired before the response');
  // 3. Continuity proven through this exact noon.
  const proof = checkExtensionContinuity(save, offer.contractId, at);
  if (!proof.ok) return voidWith(`${proof.code}: ${proof.reason}`);
  // 4. Current legal execution inputs at this clock (refreshed; the offer-time hash is not authority).
  const terms = proposalTerms(offer);
  let inspect: ReturnType<typeof inspectFixedExtensionAt>;
  try { inspect = inspectFixedExtensionAt(save, terms, { teamId: offer.teamId, clock }); }
  catch (error) { return voidWith(`EXTENSION_INSPECTION_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`); }
  if (inspect.kind !== offer.kind) return voidWith('EXTENSION_OFFER_KIND_MISMATCH: saved offer kind differs from current contract-derived kind');
  const blockers = [...inspect.blockers, ...inspect.submission.blockers];
  if (blockers.length || !inspect.legal) voidWith(...(blockers.length ? blockers.map(b => `${b.code}: ${b.detail}`) : ['EXTENSION_ILLEGAL: execution inputs are not legal']));
  if (!isPercentTerms(terms) && terms.salaries.some(n => n !== terms.salaries[0])) voidWith('EXTENSION_PENDING_FLAT_SCHEDULE_REQUIRED: only flat fixed schedules can be accepted');
  if (isPercentTerms(terms) && !isRookiePercentTerms(terms) && (!inspect.forecast || !inspect.awardHistory || inspect.awardHistory.status !== 'KNOWN' || !inspect.validation.derived?.higherMaxAwardIds.length))
    voidWith('EXTENSION_PERCENT_ACCEPTANCE_INPUTS_REQUIRED: a verified start-year forecast and execution-time qualifying award history are required');
  // Rookie clause: awards are never established at execution (the contingency resolves at the start-year rollover).
  if (isRookiePercentTerms(terms) && (!inspect.forecast || inspect.validation.derived?.higherMaxAwardIds.length !== 0))
    voidWith('EXTENSION_PERCENT_ACCEPTANCE_INPUTS_REQUIRED: a verified start-year forecast is required and no award may be resolved at execution');
  const resolution = inspect.validation.derived?.startYearResolution;
  if (resolution?.state !== 'PENDING_OFFICIAL_START_YEAR') voidWith('EXTENSION_RESOLVED_ACCEPTANCE_UNSUPPORTED: only pending start-year acceptance is implemented');
  // W1: the agreement cites the CONTRACT_HISTORY revision effective at this response noon.
  const g = inspect.gathered, history = g.read('CONTRACT_HISTORY'), service = g.read('SERVICE_HISTORY');
  const historyRow = history.status === 'KNOWN' ? save.sqlite.prepare('SELECT source_kind,effective_at,recorded_at FROM cba_evidence WHERE id=?').get(history.ref) as { source_kind: string; effective_at: string; recorded_at: string } | undefined : undefined;
  if (history.status !== 'KNOWN' || service.status !== 'KNOWN' || history.ref !== proof.checkpoint.historyHeadId || service.ref !== proof.checkpoint.serviceHeadId
    || history.value.coverage.through !== at || historyRow?.source_kind !== 'SIMULATION' || historyRow.effective_at !== at || historyRow.recorded_at !== at)
    return voidWith('EXTENSION_EXECUTION_HISTORY_REQUIRED: no simulation CONTRACT_HISTORY revision recorded at the response noon');
  // 5. Willingness (one epoch per player/contract/date/model; never redrawn).
  let decided: ReturnType<typeof decideExtensionOfferInTransaction>;
  // Percentage willingness prices the identical R9 provisional schedule the books carry, under its own model.
  const percent = isPercentTerms(terms), model = percent ? EXTENSION_WILLINGNESS_PERCENT_MODEL : EXTENSION_WILLINGNESS_MODEL;
  const salaries = isPercentTerms(terms) ? inspect.forecast!.schedule.map(y => y.baseSalary) : terms.salaries;
  try { decided = decideExtensionOfferInTransaction(save, { id: offer.id, teamId: offer.teamId, playerId: offer.playerId, contractId: offer.contractId, salaries, promise: pendingExtensionPromise(save, offer.id) }, clock, model); }
  catch (error) {
    if (error instanceof ExtensionWillingnessUnavailable) return voidWith(error.message);
    if (error instanceof Error && error.message.startsWith('EXTENSION_DECISION_EPOCH_USED')) return voidWith(error.message);
    throw error;
  }
  const decision = decided.row;
  if (decision.decision === 'REJECT') {
    cas({ status: 'REJECTED', responseSnapshot: envelope({ outcome: 'REJECTED', at, onET: clock.executedOnET, decisionId: decision.id, model: percent ? EXTENSION_WILLINGNESS_PERCENT_LABEL : EXTENSION_WILLINGNESS_LABEL, reasons: decision.responseReasons, decisionInputHash: decision.inputHash }) });
    return { ...base, outcome: 'REJECTED', reasons: decision.responseReasons, decisionId: decision.id };
  }
  if (decision.decision !== 'ACCEPT') voidWith(`EXTENSION_DECISION_UNSUPPORTED: ${decision.decision}`);
  const done = isRookiePercentTerms(terms) ? acceptRookiePercent(save, offer, clock, { terms, inspect, history, service: service.ref, decision, base })
    : isPercentTerms(terms) ? acceptPercent(save, offer, clock, { terms, inspect, history, service: service.ref, decision, base })
    : accept(save, offer, clock, { terms, inspect, history, service: service.ref, decision, base });
  // Plan 2: the agreed promise is saved with the agreement; its window opens in the extension's first season.
  const promise = pendingExtensionPromise(save, offer.id);
  if (done.outcome === 'ACCEPTED' && promise) recordContractPromise(save, { terms: promise, playerId: offer.playerId, teamId: offer.teamId, contractId: offer.contractId, date: clock.executedOnET, startSeason: terms.firstSeason });
  return done;
}

type AcceptInput<T extends ExtensionInspectionTerms> = {
  terms: T; inspect: ReturnType<typeof inspectFixedExtensionAt>;
  history: { status: 'KNOWN'; ref: string; value: ContractHistoryPayload };
  service: string; decision: ReturnType<typeof decideExtensionOfferInTransaction>['row']; base: Omit<ExtensionResponseSummary, 'outcome' | 'reasons'>;
};

/**
 * 1C3 designated-veteran acceptance. One savepoint persists: the percentage agreement (no dollars) with its
 * immutable execution award snapshot; the separately typed acceptance-forecast receipt; DESIGNATED_ONE_YEAR from
 * the pure tradeBlockedUntil (player lock max-merged); a zero-current-delta ledger row; one inbox entry; the offer
 * CAS; and the canonical-reader self-check. Any failure rolls all of it back (VOID).
 */
function acceptPercent(save: SaveHandle, offer: Offer, clock: ExtensionContinuityClock, x: AcceptInput<PercentExtensionInspectionTerms>): ExtensionResponseSummary {
  const { terms, inspect, history, decision } = x, g = inspect.gathered, at = clock.evidenceAsOf;
  const awards = inspect.awardHistory, forecast = inspect.forecast, lockUntil = inspect.validation.derived?.tradeBlockedUntil ?? null;
  if (terms.clause.kind !== 'CAP_PERCENT') return voidWith('EXTENSION_OFFER_KIND_MISMATCH: designated-veteran acceptance requires a CAP_PERCENT clause');
  if (!awards || awards.status !== 'KNOWN' || !forecast || lockUntil === null || !('percentageYears' in inspect.proposal)) return voidWith('EXTENSION_PERCENT_ACCEPTANCE_INPUTS_REQUIRED: award history, forecast and designated trade lock are required');
  const refOf = (e: { ref?: string }) => e.ref;
  // Immutable execution-time award snapshot: exactly the persisted effective rows at this response noon.
  const rows = readEffectivePlayerAccolades(save, offer.playerId, at);
  const sourceRefs = new Map((rows.length ? save.sqlite.prepare(`SELECT id,source_ref FROM cba_evidence WHERE id IN (${rows.map(() => '?').join(',')})`).all(...rows.map(r => r.evidenceId)) as { id: string; source_ref: string }[] : []).map(r => [r.id, r.source_ref]));
  const awardSnapshot = { asOf: at, coverageId: awards.ref, completeSeasons: [...awards.value.completeSeasons], awards: rows.map(r => ({ id: r.id, playerId: r.playerId, season: r.season, type: r.type, awardedAt: r.awardedAt, recognition: r.recognition, evidenceId: r.evidenceId, sourceRef: sourceRefs.get(r.evidenceId)!, eligibility: r.eligibility, supersedesId: r.supersedesId })) };
  const qualifyingAwardIds = [...inspect.validation.derived!.higherMaxAwardIds];
  const evidenceIds = [...new Set([history.ref, x.service, refOf(g.read('ESTIMATED_AVERAGE', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('EXTENSION_WINDOWS', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('MINIMUM_SALARY', g.c.playerId, g.c.id, terms.firstSeason)), awards.ref, ...rows.map(r => r.evidenceId)].filter((id): id is string => !!id))].sort();
  const originalTerm = originalTermSnapshot(history.ref, history.value);
  const acceptanceForecast = { model: ACCEPTANCE_FORECAST_MODEL, policy: ACCEPTANCE_FORECAST_POLICY, provisional: true, label: ACCEPTANCE_FORECAST_LABEL, startFinancials: forecast.startFinancials, firstYearSalary: forecast.firstYearSalary, schedule: forecast.schedule };
  const validationInputHash = sha({ proposal: inspect.proposal, validation: inspect.validation, books: inspect.books, evidenceIds, originalTerm, clock, decisionId: decision.id, awardSnapshot, acceptanceForecast });
  let agreement: ReturnType<typeof parseDesignatedPercentExtensionAgreement>;
  try {
    agreement = parseDesignatedPercentExtensionAgreement(JSON.parse(JSON.stringify({ version: 1, data: { kind: 'DESIGNATED_VETERAN_PERCENT', playerId: offer.playerId, contractId: offer.contractId, negotiatingTeamId: offer.teamId, firstSeason: terms.firstSeason,
      execution: { at, onET: clock.executedOnET, clockPolicy: 'EXTENSION_NOON_ET_V1' }, originalTerm, firstYearTerms: { kind: 'DV_PERCENT', basisPoints: terms.clause.basisPoints }, percentageYears: inspect.proposal.percentageYears,
      qualifyingAwardIds, awardSnapshot, adjustmentPolicy: DV_PERCENT_ADJUSTMENT_POLICY, evidenceIds, validationInputHash } })));
  } catch (error) { return voidWith(`EXTENSION_AGREEMENT_INVALID: ${error instanceof Error ? error.message : String(error)}`); }
  const extensionId = `contract-extension:${offer.id}`, ledgerId = `extend:${offer.id}`, inboxId = `extension-accepted:${offer.id}`;
  save.db.insert(contractExtension).values({ id: extensionId, offerId: offer.id, contractId: offer.contractId, kind: 'DESIGNATED', executedAt: at, executedOnET: clock.executedOnET, firstSeason: terms.firstSeason,
    agreedTerms: agreement as unknown as ExtensionSnapshot, originalTermSnapshot: envelope({ playerId: offer.playerId, contractId: offer.contractId, originalTerm }),
    validationSnapshot: envelope({ validation: inspect.validation, books: inspect.books, blockers: inspect.blockers, clock, decisionId: decision.id, willingnessModel: EXTENSION_WILLINGNESS_PERCENT_LABEL, acceptanceForecast, signingFinancials: g.context.signingFinancials }),
    evidenceIds, resolutionState: 'PENDING_START_YEAR', resolvedSchedule: null, financialAuthorityHash: null, resolvedAt: null }).run();
  const restrictionId = `${extensionId}:DESIGNATED_ONE_YEAR`;
  save.db.insert(contractTradeRestriction).values({ id: restrictionId, contractId: offer.contractId, playerId: offer.playerId, kind: 'DESIGNATED_ONE_YEAR', effectiveAt: at, eligibleOnET: lockUntil, sourceExtensionId: extensionId, evidenceIds, ruleVersion: 'NBA_CBA_2023' }).run();
  // Compatibility cache: never shorten an existing later independent lock.
  save.sqlite.prepare('UPDATE player SET trade_eligible_date=? WHERE person_id=? AND (trade_eligible_date IS NULL OR trade_eligible_date < ?)').run(lockUntil, offer.playerId, lockUntil);
  const lc = ledgerClock(save), bp = terms.clause.basisPoints, seasons = forecast.schedule.map(y => y.season);
  save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: at, date: clock.executedOnET, season: lc.season, phase: lc.phase, type: 'EXTEND', teamId: offer.teamId, teamIds: [offer.teamId], playerIds: [offer.playerId], pickIds: [],
    salaryDelta: 0, cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: offer.contractId,
    notes: `Accepted ${seasons.length}-year designated veteran extension from ${terms.firstSeason} at ${(bp / 100).toFixed(2)}% of the ${terms.firstSeason} cap (provisional forecast first year ${forecast.firstYearSalary.toLocaleString('en-US')}, pending start-year settlement); no current-season salary change.` }).run();
  save.db.insert(inboxMessage).values({ id: inboxId, date: clock.executedOnET, category: 'AGENT', from: "Player's agent", subject: `Designated veteran extension accepted (${seasons.length} years from ${terms.firstSeason})`,
    body: `The player accepted your designated veteran extension: ${(bp / 100).toFixed(2)}% of the ${terms.firstSeason} salary cap, then the agreed raises, for ${seasons.join(', ')}, fully guaranteed. Booked provisionally at a forecast $${forecast.firstYearSalary.toLocaleString('en-US')} first year (${forecast.startFinancials.kind === 'GAME_HORIZON' ? 'GAME horizon projection' : 'saved figures'}); actual pay is set from the official cap when the ${terms.firstSeason} season starts. He cannot be traded until ${lockUntil}.`,
    actions: [], read: false, resolved: false }).run();
  const receipt = { extensionId, decisionId: decision.id, restrictionId, ledgerId, inboxId, inputHash: validationInputHash };
  const r = save.db.update(extensionOffer).set({ status: 'ACCEPTED', acceptanceReceipt: envelope(receipt), responseSnapshot: envelope({ outcome: 'ACCEPTED', at, onET: clock.executedOnET, decisionId: decision.id, model: EXTENSION_WILLINGNESS_PERCENT_LABEL, reasons: decision.responseReasons, inputHash: validationInputHash }) })
    .where(and(eq(extensionOffer.id, offer.id), eq(extensionOffer.status, 'PENDING'))).run();
  if (r.changes !== 1) throw new Error('Offer is no longer PENDING (compare-and-set failed)');
  const check = readAcceptedCommitments(save, { contractId: offer.contractId });
  if (check.blockers.length || !check.commitments.some(cm => cm.id === extensionId)) voidWith(...(check.blockers.length ? check.blockers.map(b => `${b.code}: ${b.detail}`) : ['EXTENSION_COMMITMENT_INVALID: accepted obligation not readable']));
  invalidateExtensionContinuityInTransaction(save, offer.contractId, at, EXTENSION_ACCEPTED_TRACKING_END);
  return { ...x.base, outcome: 'ACCEPTED', reasons: decision.responseReasons, extensionId, decisionId: decision.id };
}

/**
 * 1C4 rookie-scale percentage acceptance. One savepoint persists: the percentage agreement (25% base plus one
 * higher-max branch; no dollars, no award snapshot: the contingency is resolved from award history gathered at the
 * start-year rollover); the acceptance-forecast receipt (R9 higher branch x projected start cap, provisional); a
 * zero-current-delta ledger row; one inbox entry; the offer CAS; and the canonical-reader self-check. No trade
 * restriction row: rookie extensions carry the poison-pill block keyed on contract_extension.kind='ROOKIE'.
 */
function acceptRookiePercent(save: SaveHandle, offer: Offer, clock: ExtensionContinuityClock, x: AcceptInput<PercentExtensionInspectionTerms>): ExtensionResponseSummary {
  const { terms, inspect, history, decision } = x, g = inspect.gathered, at = clock.evidenceAsOf, forecast = inspect.forecast;
  if (offer.kind !== 'ROOKIE' || terms.clause.kind !== 'CAP_PERCENT_ROOKIE') return voidWith('EXTENSION_OFFER_KIND_MISMATCH: rookie percentage acceptance requires a ROOKIE offer and CAP_PERCENT_ROOKIE clause');
  if (!forecast || !('percentageYears' in inspect.proposal)) return voidWith('EXTENSION_PERCENT_ACCEPTANCE_INPUTS_REQUIRED: a verified start-year forecast is required');
  const refOf = (e: { ref?: string }) => e.ref;
  const higher = terms.clause.higherBasisPoints, awards = inspect.awardHistory;
  // The execution-time coverage head is cited for audit only (R13 precheck input); it never resolves the contingency.
  const evidenceIds = [...new Set([history.ref, x.service, refOf(g.read('ESTIMATED_AVERAGE', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('EXTENSION_WINDOWS', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('MINIMUM_SALARY', g.c.playerId, g.c.id, terms.firstSeason)), awards?.status === 'KNOWN' ? awards.ref : undefined].filter((id): id is string => !!id))].sort();
  const originalTerm = originalTermSnapshot(history.ref, history.value);
  const acceptanceForecast = { model: ACCEPTANCE_FORECAST_MODEL, policy: ACCEPTANCE_FORECAST_POLICY, provisional: true, label: ACCEPTANCE_FORECAST_LABEL, startFinancials: forecast.startFinancials, firstYearSalary: forecast.firstYearSalary, schedule: forecast.schedule };
  const validationInputHash = sha({ proposal: inspect.proposal, validation: inspect.validation, books: inspect.books, evidenceIds, originalTerm, clock, decisionId: decision.id, acceptanceForecast });
  let agreement: ReturnType<typeof parseRookiePercentExtensionAgreement>;
  try {
    agreement = parseRookiePercentExtensionAgreement(JSON.parse(JSON.stringify({ version: 1, data: { kind: 'ROOKIE_SCALE_PERCENT', playerId: offer.playerId, contractId: offer.contractId, negotiatingTeamId: offer.teamId, firstSeason: terms.firstSeason,
      execution: { at, onET: clock.executedOnET, clockPolicy: 'EXTENSION_NOON_ET_V1' }, originalTerm, firstYearTerms: { kind: 'ROOKIE_PERCENT', baseBasisPoints: 2500, higherBasisPoints: higher, qualification: 'ANY_HIGHER_MAX_CRITERION' },
      percentageYears: inspect.proposal.percentageYears, awardResolutionPolicy: ROOKIE_AWARD_RESOLUTION_POLICY, adjustmentPolicy: ROOKIE_PERCENT_ADJUSTMENT_POLICY, evidenceIds, validationInputHash } })));
  } catch (error) { return voidWith(`EXTENSION_AGREEMENT_INVALID: ${error instanceof Error ? error.message : String(error)}`); }
  const extensionId = `contract-extension:${offer.id}`, ledgerId = `extend:${offer.id}`, inboxId = `extension-accepted:${offer.id}`;
  save.db.insert(contractExtension).values({ id: extensionId, offerId: offer.id, contractId: offer.contractId, kind: 'ROOKIE', executedAt: at, executedOnET: clock.executedOnET, firstSeason: terms.firstSeason,
    agreedTerms: agreement as unknown as ExtensionSnapshot, originalTermSnapshot: envelope({ playerId: offer.playerId, contractId: offer.contractId, originalTerm }),
    validationSnapshot: envelope({ validation: inspect.validation, books: inspect.books, blockers: inspect.blockers, clock, decisionId: decision.id, willingnessModel: EXTENSION_WILLINGNESS_PERCENT_LABEL, acceptanceForecast, signingFinancials: g.context.signingFinancials }),
    evidenceIds, resolutionState: 'PENDING_START_YEAR', resolvedSchedule: null, financialAuthorityHash: null, resolvedAt: null }).run();
  const lc = ledgerClock(save), seasons = forecast.schedule.map(y => y.season), pct = (bp: number) => (bp / 100).toFixed(2);
  const clauseText = higher > 2500 ? `25.00% of the ${terms.firstSeason} cap, or ${pct(higher)}% if he meets a higher-max criterion by the start of ${terms.firstSeason}` : `25.00% of the ${terms.firstSeason} cap`;
  save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: at, date: clock.executedOnET, season: lc.season, phase: lc.phase, type: 'EXTEND', teamId: offer.teamId, teamIds: [offer.teamId], playerIds: [offer.playerId], pickIds: [],
    salaryDelta: 0, cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: offer.contractId,
    notes: `Accepted ${seasons.length}-year rookie-scale extension from ${terms.firstSeason} at ${clauseText} (provisional forecast first year ${forecast.firstYearSalary.toLocaleString('en-US')} on the higher branch, pending start-year settlement); no current-season salary change.` }).run();
  save.db.insert(inboxMessage).values({ id: inboxId, date: clock.executedOnET, category: 'AGENT', from: "Player's agent", subject: `Rookie extension accepted (${seasons.length} years from ${terms.firstSeason})`,
    body: `The player accepted your rookie-scale extension: ${clauseText}, then the agreed raises, for ${seasons.join(', ')}, fully guaranteed. Booked provisionally at a forecast $${forecast.firstYearSalary.toLocaleString('en-US')} first year (${forecast.startFinancials.kind === 'GAME_HORIZON' ? 'GAME horizon projection' : 'saved figures'}); actual pay is set from the official cap and his award record when the ${terms.firstSeason} season starts.`,
    actions: [], read: false, resolved: false }).run();
  const receipt = { extensionId, decisionId: decision.id, restrictionId: null, ledgerId, inboxId, inputHash: validationInputHash };
  const r = save.db.update(extensionOffer).set({ status: 'ACCEPTED', acceptanceReceipt: envelope(receipt), responseSnapshot: envelope({ outcome: 'ACCEPTED', at, onET: clock.executedOnET, decisionId: decision.id, model: EXTENSION_WILLINGNESS_PERCENT_LABEL, reasons: decision.responseReasons, inputHash: validationInputHash }) })
    .where(and(eq(extensionOffer.id, offer.id), eq(extensionOffer.status, 'PENDING'))).run();
  if (r.changes !== 1) throw new Error('Offer is no longer PENDING (compare-and-set failed)');
  const check = readAcceptedCommitments(save, { contractId: offer.contractId });
  if (check.blockers.length || !check.commitments.some(cm => cm.id === extensionId)) voidWith(...(check.blockers.length ? check.blockers.map(b => `${b.code}: ${b.detail}`) : ['EXTENSION_COMMITMENT_INVALID: accepted obligation not readable']));
  invalidateExtensionContinuityInTransaction(save, offer.contractId, at, EXTENSION_ACCEPTED_TRACKING_END);
  return { ...x.base, outcome: 'ACCEPTED', reasons: decision.responseReasons, extensionId, decisionId: decision.id };
}

function accept(save: SaveHandle, offer: Offer, clock: ExtensionContinuityClock, x: AcceptInput<FixedExtensionInspectionTerms>): ExtensionResponseSummary {
  const { terms, inspect, history, decision } = x, g = inspect.gathered, at = clock.evidenceAsOf;
  const refOf = (e: { ref?: string }) => e.ref;
  const evidenceIds = [...new Set([history.ref, x.service, refOf(g.read('ESTIMATED_AVERAGE', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('EXTENSION_WINDOWS', 'LEAGUE', null, clock.signingCapYear)), refOf(g.read('MINIMUM_SALARY', g.c.playerId, g.c.id, terms.firstSeason))].filter((id): id is string => !!id))].sort();
  const originalTerm = originalTermSnapshot(history.ref, history.value);
  const agreedYears: EvidenceContractYear[] = terms.salaries.map((s, i) => ({ season: terms.firstSeason + i, baseSalary: s, capHit: s, taxHit: s, guaranteeType: 'FULL', guaranteeAmount: s, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 }));
  const validationInputHash = sha({ proposal: inspect.proposal, validation: inspect.validation, books: inspect.books, evidenceIds, originalTerm, clock, decisionId: decision.id });
  let agreement: FixedExtensionAgreement;
  try {
    agreement = parseFixedExtensionAgreement({ version: 1, data: { kind: offer.kind === 'ROOKIE' ? 'ROOKIE_FIXED' : 'STANDARD_VETERAN_FIXED', playerId: offer.playerId, contractId: offer.contractId, negotiatingTeamId: offer.teamId, firstSeason: terms.firstSeason,
      execution: { at, onET: clock.executedOnET, clockPolicy: 'EXTENSION_NOON_ET_V1' }, originalTerm, firstYearTerms: { kind: 'FIXED', amount: terms.salaries[0]! }, agreedYears,
      adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1', evidenceIds, validationInputHash } });
  } catch (error) { return voidWith(`EXTENSION_AGREEMENT_INVALID: ${error instanceof Error ? error.message : String(error)}`); }
  const extensionId = `contract-extension:${offer.id}`, ledgerId = `extend:${offer.id}`, inboxId = `extension-accepted:${offer.id}`;
  save.db.insert(contractExtension).values({ id: extensionId, offerId: offer.id, contractId: offer.contractId, kind: offer.kind, executedAt: at, executedOnET: clock.executedOnET, firstSeason: terms.firstSeason,
    agreedTerms: agreement as unknown as ExtensionSnapshot, originalTermSnapshot: envelope({ playerId: offer.playerId, contractId: offer.contractId, originalTerm }),
    validationSnapshot: envelope({ validation: inspect.validation, books: inspect.books, blockers: inspect.blockers, clock, decisionId: decision.id, willingnessModel: EXTENSION_WILLINGNESS_LABEL, signingFinancials: g.context.signingFinancials }),
    evidenceIds, resolutionState: 'PENDING_START_YEAR', resolvedSchedule: null, financialAuthorityHash: null, resolvedAt: null }).run();
  let restrictionId: string | null = null;
  const lockUntil = offer.kind === 'ROOKIE' ? null : inspect.validation.derived?.tradeBlockedUntil ?? null;
  if (lockUntil !== null) {
    restrictionId = `${extensionId}:EXTENSION_SIX_MONTHS`;
    save.db.insert(contractTradeRestriction).values({ id: restrictionId, contractId: offer.contractId, playerId: offer.playerId, kind: 'EXTENSION_SIX_MONTHS', effectiveAt: at, eligibleOnET: lockUntil, sourceExtensionId: extensionId, evidenceIds, ruleVersion: 'NBA_CBA_2023' }).run();
    // Compatibility cache: never shorten an existing later independent lock.
    save.sqlite.prepare('UPDATE player SET trade_eligible_date=? WHERE person_id=? AND (trade_eligible_date IS NULL OR trade_eligible_date < ?)').run(lockUntil, offer.playerId, lockUntil);
  }
  const lc = ledgerClock(save);
  save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: at, date: clock.executedOnET, season: lc.season, phase: lc.phase, type: 'EXTEND', teamId: offer.teamId, teamIds: [offer.teamId], playerIds: [offer.playerId], pickIds: [],
    salaryDelta: 0, cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: offer.contractId,
    notes: `Accepted ${agreedYears.length}-year fixed ${offer.kind === 'ROOKIE' ? 'rookie' : 'veteran'} extension from ${terms.firstSeason} (${terms.salaries[0]!.toLocaleString('en-US')} per season, provisional pending start-year settlement); no current-season salary change.` }).run();
  save.db.insert(inboxMessage).values({ id: inboxId, date: clock.executedOnET, category: 'AGENT', from: "Player's agent", subject: `Extension accepted (${agreedYears.length} years from ${terms.firstSeason})`,
    body: `The player accepted your fixed extension offer: $${terms.salaries[0]!.toLocaleString('en-US')} per season for ${agreedYears.map(y => y.season).join(', ')}, fully guaranteed. The new years are booked provisionally and must be settled against official start-year figures before they take effect.${restrictionId ? ` He cannot be traded until ${lockUntil}.` : ''}`,
    actions: [], read: false, resolved: false }).run();
  const receipt = { extensionId, decisionId: decision.id, restrictionId, ledgerId, inboxId, inputHash: validationInputHash };
  const r = save.db.update(extensionOffer).set({ status: 'ACCEPTED', acceptanceReceipt: envelope(receipt), responseSnapshot: envelope({ outcome: 'ACCEPTED', at, onET: clock.executedOnET, decisionId: decision.id, model: EXTENSION_WILLINGNESS_LABEL, reasons: decision.responseReasons, inputHash: validationInputHash }) })
    .where(and(eq(extensionOffer.id, offer.id), eq(extensionOffer.status, 'PENDING'))).run();
  if (r.changes !== 1) throw new Error('Offer is no longer PENDING (compare-and-set failed)');
  // The canonical books adapter must accept exactly this obligation; otherwise roll everything back.
  const check = readAcceptedCommitments(save, { contractId: offer.contractId });
  if (check.blockers.length || !check.commitments.some(cm => cm.id === extensionId)) voidWith(...(check.blockers.length ? check.blockers.map(b => `${b.code}: ${b.detail}`) : ['EXTENSION_COMMITMENT_INVALID: accepted obligation not readable']));
  // R1: no post-acceptance history revision; tracking for this contract ends in the same transaction.
  invalidateExtensionContinuityInTransaction(save, offer.contractId, at, EXTENSION_ACCEPTED_TRACKING_END);
  return { ...x.base, outcome: 'ACCEPTED', reasons: decision.responseReasons, extensionId, decisionId: decision.id };
}

/** Respond to every PENDING offer due by this noon, in id order. Must run inside the simulation write transaction. */
export function respondToExtensionOffersInTransaction(save: SaveHandle, clock: ExtensionContinuityClock): ExtensionResponseSummary[] {
  if (!save.sqlite.inTransaction) throw new Error('Extension responses must run inside the simulation write transaction');
  if (!clock || JSON.stringify(clock) !== JSON.stringify(extensionClock(clock.executedOnET))) throw new Error('Explicit canonical extension clock required');
  const due = save.db.select().from(extensionOffer).where(and(eq(extensionOffer.status, 'PENDING'), lte(extensionOffer.respondOn, clock.evidenceAsOf))).all().sort((a, b) => a.id.localeCompare(b.id));
  const out: ExtensionResponseSummary[] = [];
  for (const offer of due) {
    const base = { offerId: offer.id, contractId: offer.contractId, playerId: offer.playerId };
    try { out.push(save.sqlite.transaction(() => respondOne(save, offer, clock))()); continue; }
    catch (error) {
      // A transaction-level rollback (RAISE(ROLLBACK), disk full, I/O) ended the outer write transaction: swallowing
      // it would let the rest of the day autocommit piecemeal. Rethrow so the caller's whole day rolls back.
      if (!save.sqlite.inTransaction) throw error;
      // The offer's savepoint has rolled back every partial effect (decision, extension, ledger, inbox...).
      const reasons = error instanceof VoidOffer ? error.reasons : [`EXTENSION_RESPONSE_ERROR: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 512)];
      try {
        save.sqlite.transaction(() => {
          const r = save.db.update(extensionOffer).set({ status: 'VOID', responseSnapshot: envelope({ outcome: 'VOID', at: clock.evidenceAsOf, onET: clock.executedOnET, reasons }) })
            .where(and(eq(extensionOffer.id, offer.id), eq(extensionOffer.status, 'PENDING'))).run();
          if (r.changes !== 1) throw new Error('Offer is no longer PENDING');
        })();
        out.push({ ...base, outcome: 'VOID', reasons });
      } catch (voidError) {
        // The VOID write itself can hit a transaction-level rollback; never continue the day without a transaction.
        if (!save.sqlite.inTransaction) throw voidError;
        out.push({ ...base, outcome: 'ERROR', reasons: [...reasons, `EXTENSION_VOID_FAILED: ${voidError instanceof Error ? voidError.message : String(voidError)}`.slice(0, 512)] });
      }
    }
  }
  return out;
}
