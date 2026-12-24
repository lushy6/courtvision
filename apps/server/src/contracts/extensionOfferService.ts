import { createHash } from 'node:crypto';
import { extensionOffer, saveMeta, type SaveHandle, type ExtensionSnapshot } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { ExtensionReadError, gatherExtensionInputs, inspectVeteranExtensionAt, isPercentTerms, isRookiePercentTerms, normalizeExtensionInspectionTerms, parseExtensionTerms, previewExtension, type ExtensionBlocker, type ExtensionInspectionActor, type ExtensionInspectionTerms } from './extensionReadService.js';
import { gatherAwardHistory } from '../awards/awardHistory.js';
import { ExtensionContinuityError, registerExtensionBaselineInTransaction, verifiedExtensionCheckpointAt } from './extensionContinuity.js';
import { extensionClock } from './extensionClock.js';
import { refreshProducerHeadsInTransaction } from './extensionHistoryProducer.js';
import { originalTermSnapshot } from '../save/extensionCommitments.js';
import { savedMetaColumnsIfAny, savedMetaColumns } from '../save/settingsMemo.js';
import { parsePromiseTerms, recordPendingExtensionPromise, type PromiseTerms } from './contractPromises.js';

const MODEL = 'PENDING_VETERAN_OFFER_V1';
const EXPIRY_POLICY = 'SEVEN_CIVIL_DAYS_BOUNDED_WINDOW_V1';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const envelope = (value: unknown): ExtensionSnapshot => ({ version: 1, data: JSON.parse(JSON.stringify(value)) });
export class ExtensionOfferError extends ExtensionReadError {
    constructor(message: string, statusCode: number, public readonly blockers: ExtensionBlocker[] = []) { super(message, statusCode); }
}
function managedTeam(save: SaveHandle) {
    const teamId = savedMetaColumnsIfAny(save)?.userTeamId;
    if (!teamId) throw new ExtensionOfferError('No managed team in this save', 422);
    return teamId;
}
function parse(raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ExtensionOfferError('Expected extension submission object', 400);
    const { idempotencyKey, promise: rawPromise, ...terms } = raw as Record<string, unknown>;
    if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) throw new ExtensionOfferError('A bounded idempotencyKey is required', 400);
    let promise: PromiseTerms | null;
    try { promise = parsePromiseTerms(rawPromise); } catch (e) { throw new ExtensionOfferError((e as Error).message, 400); }
    return { terms: parseExtensionTerms(terms), idempotencyKey, promise };
}
function civilAfter(date: string, days: number) {
    const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days);
    const next = d.toISOString().slice(0, 10);
    if (next > '9998-12-31') throw new ExtensionOfferError('Offer response/expiry exceeds supported simulation dates', 422);
    return next;
}
function persistenceError(cause: unknown): never {
    if (cause instanceof ExtensionContinuityError) throw new ExtensionOfferError(cause.message, 422, [{code:cause.code,kind:'UNAVAILABLE',detail:cause.message}]);
    const code = (cause as {code?:string})?.code;
    if (code?.startsWith('SQLITE_BUSY') || code?.startsWith('SQLITE_LOCKED')) throw new ExtensionOfferError('Extension save is busy; retry the same request', 503);
    if (code === 'SQLITE_CONSTRAINT_UNIQUE') throw new ExtensionOfferError('A pending offer or idempotency key already exists', 409);
    throw cause;
}
/** Who authorizes this submission. MANAGED re-checks the client's whole-save version exactly as the public
 * route always has; CPU_SIMULATION is a server-owned day-loop actor with a generation receipt and NEVER
 * computes the whole-save fingerprint. Internal only: no route may construct either. */
export type ExtensionSubmitAuthority = { kind: 'MANAGED'; expectedVersion: string } | { kind: 'CPU_SIMULATION'; generationReceiptId: string };
export interface ExtensionSubmitInput { terms: ExtensionInspectionTerms; idempotencyKey: string; actor: ExtensionInspectionActor; authority: ExtensionSubmitAuthority; promise?: PromiseTerms | null }
type OfferRow = typeof extensionOffer.$inferSelect;
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** Pending only: no willingness draws, acceptance, payroll or roster effects. */
export function submitExtensionOffer(save: SaveHandle, raw: unknown) {
    const {terms,idempotencyKey,promise} = parse(raw);
    try { return save.sqlite.transaction(() => {
        const teamId = managedTeam(save);
        const clock = extensionClock(savedMetaColumns(save).currentDate);
        const {expectedVersion,...internal} = terms;
        return submitExtensionOfferInTransaction(save, {terms:internal,idempotencyKey,actor:{teamId,clock},authority:{kind:'MANAGED',expectedVersion},promise});
    }).immediate(); } catch(cause) { return persistenceError(cause); }
}
/**
 * The ONE authoritative submission: receipt/idempotency first, then actor authority, then the shared
 * inspection, continuity precondition, response/expiry window and PENDING insert. Requires the caller's
 * active write transaction (public route: IMMEDIATE; CPU: the simulation day). Pending only.
 */
export function submitExtensionOfferInTransaction(save: SaveHandle, input: ExtensionSubmitInput): { applied: boolean; offer: OfferRow } {
    if (!save.sqlite.inTransaction) throw new ExtensionOfferError('Extension submission requires the caller\'s active write transaction',500);
    if (!input || typeof input !== 'object') throw new ExtensionOfferError('Expected internal extension submission',400);
    const terms = normalizeExtensionInspectionTerms(input.terms), {idempotencyKey,actor,authority} = input, promise = input.promise ?? null;
    if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) throw new ExtensionOfferError('A bounded idempotencyKey is required',400);
    if (!actor || typeof actor.teamId !== 'string' || !actor.teamId || actor.teamId.length > 128 || !actor.clock || JSON.stringify(actor.clock) !== JSON.stringify(extensionClock(actor.clock.executedOnET))) throw new ExtensionOfferError('Explicit server actor team and canonical clock required',400);
    const teamId = actor.teamId;
    // Transport refresh authority is not economic intent. Refreshed versions reuse the same offer.
    const requestHash = hash(isPercentTerms(terms) ? {playerId:terms.playerId,contractId:terms.contractId,firstSeason:terms.firstSeason,clause:terms.clause,relativeBasisPoints:terms.relativeBasisPoints} : {playerId:terms.playerId,contractId:terms.contractId,firstSeason:terms.firstSeason,salaries:terms.salaries}) + (promise ? `:promise:${hash(promise)}` : '');
    const existing = save.db.select().from(extensionOffer).where(and(eq(extensionOffer.teamId,teamId),eq(extensionOffer.idempotencyKey,idempotencyKey))).get();
    if (existing) {
        if (existing.requestHash !== requestHash) throw new ExtensionOfferError('Idempotency key was used for different extension terms',409);
        return {applied:false,offer:existing};
    }
    const managed = savedMetaColumnsIfAny(save)?.userTeamId ?? null;
    let inspected: { blockers: ExtensionBlocker[]; submission: { blockers: ExtensionBlocker[] }; validation: ReturnType<typeof inspectVeteranExtensionAt>['validation']; books: unknown; clock: unknown; proposal: ReturnType<typeof inspectVeteranExtensionAt>['proposal']; stateVersion: string };
    let g: ReturnType<typeof gatherExtensionInputs>;
    let authoritySnapshot: Record<string, unknown> = {};
    if (authority?.kind === 'MANAGED') {
        if (!managed || managed !== teamId) throw new ExtensionOfferError('Managed authority requires the managed team actor',403);
        if (savedMetaColumns(save).currentDate !== actor.clock.executedOnET) throw new ExtensionOfferError('Managed authority requires the saved current noon',409);
        inspected = previewExtension(save, {...terms,expectedVersion:authority.expectedVersion});
        g = gatherExtensionInputs(save,terms.contractId,actor);
    } else if (authority?.kind === 'CPU_SIMULATION') {
        if (managed === teamId) throw new ExtensionOfferError('CPU simulation authority never acts for the managed team',403);
        if (typeof authority.generationReceiptId !== 'string' || !KEY.test(authority.generationReceiptId)) throw new ExtensionOfferError('A bounded CPU generation receipt is required',400);
        const r = inspectVeteranExtensionAt(save, terms, actor);
        // Historical local snapshot metadata, NOT a forged public whole-save version or response authority.
        const stateVersion = `cpu-local-v1:${hash({receipt:authority.generationReceiptId,teamId,clock:r.clock,proposal:r.proposal,validation:r.validation,books:r.books,blockers:r.blockers})}`;
        // Same snapshot fields as the public preview (gathered internals are not persisted or hashed).
        inspected = {submission:r.submission,teamId:r.teamId,clock:r.clock,stateVersion,proposal:r.proposal,legal:r.legal,blockers:r.blockers,validation:r.validation,books:r.books,existingCommitments:r.existingCommitments} as typeof inspected;
        g = r.gathered;
        authoritySnapshot = {authority:{kind:'CPU_SIMULATION',generationReceiptId:authority.generationReceiptId}};
    } else throw new ExtensionOfferError('Unsupported internal submission authority',400);
    const preview = inspected;
    {
        const blockers = [...preview.blockers,...preview.submission.blockers];
        if (blockers.length) throw new ExtensionOfferError('Extension offer is unavailable; resolve the listed blockers',422,blockers);
        // 1C5b1: an untracked verified producer pair projected to this noon is materialized as real immutable revisions
        // BEFORE evidence is gathered/cited, so the offer and the checkpoint cite the same current-noon heads. Version
        // authority was already checked above; facts are unchanged, so the refreshed gather re-reads identical inputs.
        if (refreshProducerHeadsInTransaction(save,terms.contractId,g.clock).refreshed) g = gatherExtensionInputs(save,terms.contractId,actor);
        const history = g.read('CONTRACT_HISTORY');
        if (history.status !== 'KNOWN') throw new ExtensionOfferError('Complete sourced contract history is required',422);
        // R7: server-derived kind. STANDARD + CAP_PERCENT = DESIGNATED; no client designation exists.
        const kind = g.c.type === 'ROOKIE_SCALE' ? 'ROOKIE' as const : isPercentTerms(terms) ? 'DESIGNATED' as const : 'VETERAN' as const;
        // Defence in depth behind the inspection EXTENSION_TYPE blocker: the clause must match the derived kind.
        if (isPercentTerms(terms) && (kind === 'ROOKIE') !== isRookiePercentTerms(terms)) throw new ExtensionOfferError('Percentage clause does not match the contract-derived extension kind',422);
        const awards = kind === 'DESIGNATED' || (isRookiePercentTerms(terms) && terms.clause.higherBasisPoints > 2500) ? gatherAwardHistory(save,g.c.playerId,g.clock.evidenceAsOf) : null;
        const evidenceIds = [...new Set([history.ref,g.read('SERVICE_HISTORY'),g.read('ESTIMATED_AVERAGE','LEAGUE',null,g.clock.signingCapYear),g.read('EXTENSION_WINDOWS','LEAGUE',null,g.clock.signingCapYear),g.read('MINIMUM_SALARY',g.c.playerId,g.c.id,terms.firstSeason),...(awards?.status === 'KNOWN' ? [awards.ref] : [])].map(e=>typeof e==='string'?e:e.ref).filter((id):id is string=>!!id))].sort();
        const respondOn = extensionClock(civilAfter(g.clock.executedOnET,1)).evidenceAsOf;
        let expiresAt = extensionClock(civilAfter(g.clock.executedOnET,7)).evidenceAsOf;
        // Bound by the original binding term, and by a sourced offseason close when
        // this veteran proposal requires offseason execution. Rookie close is unrelated.
        const termClose = extensionClock(`${preview.validation.derived!.originalLastSeason + 1}-06-30`).evidenceAsOf;
        expiresAt = [expiresAt,termClose].sort()[0]!;
        // Designated veteran execution always requires the offseason (pure rule), regardless of first season.
        if (g.c.type !== 'ROOKIE_SCALE' && (kind === 'DESIGNATED' || g.clock.executedOnET < `${terms.firstSeason - 1}-07-01`) && g.context.windows.status === 'KNOWN') {
            const close = g.context.windows.value.regularSeasonStartAt.replace(/(?<!\.000)Z$/,'.000Z');
            if (respondOn >= close) throw new ExtensionOfferError('The next response noon is outside the sourced veteran offseason window',422);
            expiresAt = [expiresAt,close].sort()[0]!;
        }
        if (g.c.type === 'ROOKIE_SCALE' && g.context.windows.status === 'KNOWN') {
            const close = g.context.windows.value.rookieExtensionCloseAt.replace(/(?<!\.000)Z$/,'.000Z');
            if (respondOn > close) throw new ExtensionOfferError('The next response noon is outside the sourced rookie extension window',422);
            expiresAt = [expiresAt,close].sort()[0]!;
        }
        if (expiresAt < respondOn) throw new ExtensionOfferError('No bounded response window remains',422);
        const originalTerm = originalTermSnapshot(history.ref,history.value);
        const inputHash = hash({preview,evidenceIds,originalTerm});
        // Registration changes settings: authority must already have been checked above. A verified existing
        // checkpoint exactly at the actor noon is reused (no write); only a MISSING one is freshly registered,
        // which still requires the saved current noon and complete trusted source heads.
        if (!verifiedExtensionCheckpointAt(save,terms.contractId,{teamId,clock:g.clock})) registerExtensionBaselineInTransaction(save,terms.contractId,{teamId,clock:g.clock});
        const id = `extension-offer-${hash([teamId,idempotencyKey]).slice(0,40)}`;
        save.db.insert(extensionOffer).values({id,teamId,playerId:terms.playerId,contractId:terms.contractId,kind,status:'PENDING',createdAt:g.clock.evidenceAsOf,respondOn,expiresAt,idempotencyKey,requestHash,stateVersion:preview.stateVersion,proposal:envelope({kind:kind === 'ROOKIE' ? (isPercentTerms(terms) ? 'ROOKIE_PERCENT_PROPOSAL' : 'ROOKIE_FIXED_PROPOSAL') : kind === 'DESIGNATED' ? 'DESIGNATED_VETERAN_PERCENT_PROPOSAL' : 'STANDARD_VETERAN_FIXED_PROPOSAL',...preview.proposal,expiryPolicy:EXPIRY_POLICY}),evidenceIds,inputHash,ruleVersion:'NBA_CBA_2023',modelVersion:kind === 'VETERAN' ? MODEL : 'PENDING_EXTENSION_OFFER_V2',originalTermSnapshot:envelope({playerId:terms.playerId,contractId:terms.contractId,originalTerm}),validationSnapshot:envelope({validation:preview.validation,books:preview.books,clock:preview.clock,submission:preview.submission,...authoritySnapshot})}).run();
        // Plan 2: an attached minutes promise is part of this offer's terms (same transaction as the offer row).
        if (promise) recordPendingExtensionPromise(save,id,promise);
        return {applied:true,offer:save.db.select().from(extensionOffer).where(eq(extensionOffer.id,id)).get()!};
    }
}
/** Withdrawal only changes the saved offer; it does not erase its idempotency receipt. */
export function withdrawExtensionOffer(save: SaveHandle, offerId: string, raw: unknown) {
    if (typeof offerId !== 'string' || offerId.length < 1 || offerId.length > 128 || !raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length) throw new ExtensionOfferError('Withdrawal accepts an offer ID and an empty object only',400);
    try { return save.sqlite.transaction(() => {
        const offer=save.db.select().from(extensionOffer).where(and(eq(extensionOffer.id,offerId),eq(extensionOffer.teamId,managedTeam(save)))).get();
        if (!offer) throw new ExtensionOfferError('Own-team extension offer not found',404);
        if (offer.status === 'WITHDRAWN') return {applied:false,offer};
        if (offer.status !== 'PENDING') throw new ExtensionOfferError('Only a pending extension offer can be withdrawn',409);
        save.db.update(extensionOffer).set({status:'WITHDRAWN'}).where(and(eq(extensionOffer.id,offer.id),eq(extensionOffer.status,'PENDING'))).run();
        return {applied:true,offer:{...offer,status:'WITHDRAWN' as const}};
    }).immediate(); } catch(cause) { return persistenceError(cause); }
}
