import { createHash } from 'node:crypto';
import type { SaveHandle } from '@nba/schema';
import { extensionClock } from './extensionClock.js';
import { hasDueExtensionOffers, respondToExtensionOffersInTransaction, type ExtensionResponseSummary } from './extensionResponses.js';
import {
  advanceExtensionCoverageInTransaction,
  beginExtensionDayTransitionInTransaction,
  checkExtensionContinuity,
  completeExtensionDayTransitionInTransaction,
  ExtensionContinuityError,
  invalidateExtensionContinuityInTransaction,
  listTrackedExtensionCheckpoints,
} from './extensionContinuity.js';

/**
 * Parent-owned simulation hooks for extension continuity. These are the ONLY production callers of
 * begin/complete/advance: each call corresponds to an actual day boundary the season loop or offseason
 * calendar has just reached inside its own IMMEDIATE write transaction.
 *
 * Fail-closed policy: a continuity defect invalidates the affected extension tracking (the extension then
 * needs a fresh sourced baseline); it never aborts or alters the user's world simulation.
 */
export const EXTENSION_SIMULATION_WRITER = 'SIMULATION_DAY_LOOP';

export interface ExtensionBoundaryResult { advanced: string[]; invalidated: { contractId: string; reason: string }[]; responses: ExtensionResponseSummary[]; responseError?: string }

/** Bounded, complete identity of the day's actually completed events: FINAL games and ledger rows dated `date`. */
export function extensionDayEventIds(save: SaveHandle, kind: 'season-day' | 'offseason-day', date: string): string[] {
  const ids = [
    ...(save.sqlite.prepare("SELECT id FROM game WHERE date=? AND status='FINAL'").all(date) as { id: string }[]).map(r => `game:${r.id}`),
    ...(save.sqlite.prepare('SELECT id FROM transaction_ledger WHERE date=?').all(date) as { id: string }[]).map(r => `ledger:${r.id}`),
  ].sort();
  const digest = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  return [`${kind}:${date}`, `${kind}-events:${ids.length}:${digest}`];
}

const canonical = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const at = (instant: string, floor: unknown) => (canonical(floor) && instant < floor ? floor : instant);

/**
 * Close continuity from `fromDate` noon to `toDate` noon after that interval's world mutations ran.
 * Must be called inside the caller's write transaction, once per adjacent day, in day order.
 */
export function runExtensionDayBoundaryInTransaction(save: SaveHandle, input: { fromDate: string; toDate: string; fromDayIndex: number; kind: 'season-day' | 'offseason-day' }): ExtensionBoundaryResult {
  if (!save.sqlite.inTransaction) throw new Error('Extension day boundary must run inside the simulation write transaction');
  const result = closeCoverage(save, input);
  // Then respond to offers due at the reached noon, BEFORE the next day's mutations, whether or not
  // anything is tracked (an untracked contract's offer must VOID, not wait). Never aborts the simulation.
  try {
    const to = extensionClock(input.toDate);
    if (hasDueExtensionOffers(save, to.evidenceAsOf)) result.responses = respondToExtensionOffersInTransaction(save, to);
  } catch (error) {
    // A transaction-level rollback (RAISE(ROLLBACK), disk full, I/O) ended the outer write transaction: swallowing
    // it would let the rest of the day autocommit piecemeal. Rethrow so the caller's whole day rolls back.
    if (!save.sqlite.inTransaction) throw error;
    result.responseError = `${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`.slice(0, 512);
  }
  return result;
}
function closeCoverage(save: SaveHandle, input: { fromDate: string; toDate: string; fromDayIndex: number; kind: 'season-day' | 'offseason-day' }): ExtensionBoundaryResult {
  const result: ExtensionBoundaryResult = { advanced: [], invalidated: [], responses: [] };
  const tracked = listTrackedExtensionCheckpoints(save);
  if (!tracked.length) return result; // Ordinary saves: no settings churn, no evidence writes.
  const from = extensionClock(input.fromDate), to = extensionClock(input.toDate);
  const invalidate = (contractId: string, through: string, reason: string) => {
    invalidateExtensionContinuityInTransaction(save, contractId, at(from.evidenceAsOf, through), reason.slice(0, 512));
    result.invalidated.push({ contractId, reason });
  };
  for (const { checkpoint: cp, headDayIndex } of tracked) {
    const proof = checkExtensionContinuity(save, cp.contractId, from.evidenceAsOf);
    if (!proof.ok) invalidate(cp.contractId, cp.through, proof.code === 'EXTENSION_SERVICE_CREDIT_REQUIRED' ? proof.code : `${proof.code}: ${proof.reason}`);
    else if (cp.through !== from.evidenceAsOf || headDayIndex !== input.fromDayIndex) invalidate(cp.contractId, cp.through, 'EXTENSION_CONTINUITY_GAP: tracked head is not at this simulated boundary');
  }
  const remaining = listTrackedExtensionCheckpoints(save).map(t => t.checkpoint.contractId);
  if (!remaining.length) return result;
  const id = `${EXTENSION_SIMULATION_WRITER}:${input.fromDayIndex}:${input.fromDate}`;
  try {
    // Savepoint: a failure leaves no partial coverage revisions behind before invalidation.
    save.sqlite.transaction(() => {
      const token = beginExtensionDayTransitionInTransaction(save, { from, to, teamId: EXTENSION_SIMULATION_WRITER, dayReceiptId: id, fromDayIndex: input.fromDayIndex });
      completeExtensionDayTransitionInTransaction(save, token, { id, phase: 'DAY_BOUNDARY_REACHED', fromClock: from, reachedClock: to, fromDayIndex: input.fromDayIndex, reachedDayIndex: input.fromDayIndex + 1, eventIds: extensionDayEventIds(save, input.kind, input.fromDate) });
      advanceExtensionCoverageInTransaction(save, { from: from.evidenceAsOf, to: to.evidenceAsOf, dayReceiptId: id, teamId: EXTENSION_SIMULATION_WRITER, token });
    })();
  } catch (error) {
    // A transaction-level rollback (RAISE(ROLLBACK), disk full, I/O) ended the outer write transaction: swallowing
    // it would let the rest of the day autocommit piecemeal. Rethrow so the caller's whole day rolls back.
    if (!save.sqlite.inTransaction) throw error;
    // The savepoint already rolled back any partial coverage. Never abort the user's simulation for an
    // extension-tracking defect of any kind: invalidate (fail closed for the extension) instead.
    const reason = error instanceof ExtensionContinuityError ? `${error.code}: ${error.message}` : `EXTENSION_CONTINUITY_GAP: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
    for (const contractId of remaining) invalidate(contractId, from.evidenceAsOf, reason);
    return result;
  }
  result.advanced = listTrackedExtensionCheckpoints(save).filter(t => t.checkpoint.through === to.evidenceAsOf).map(t => t.checkpoint.contractId);
  return result;
}

/**
 * Explicit instrumentation for an actual world mutation (trade, waiver, retirement, annual development,
 * acceptance...). Invalidates tracking for every affected contract in the same transaction, even when the
 * final rows would match (ABA): unchanged rows never prove no intervening mutation.
 */
/** Players with TRACKED continuity; bulk writers compute it once instead of per row. */
export function trackedExtensionPlayerIds(save: SaveHandle): Set<string> {
  return new Set(listTrackedExtensionCheckpoints(save).map(t => t.checkpoint.playerId));
}
export function noteExtensionMutationInTransaction(save: SaveHandle, input: { date: string; kind: string; sourceId: string; contractIds?: readonly string[]; playerIds?: readonly string[]; serviceCredit?: boolean }): void {
  const tracked = listTrackedExtensionCheckpoints(save);
  if (!tracked.length) return;
  const contracts = new Set(input.contractIds ?? []), players = new Set(input.playerIds ?? []);
  const instant = extensionClock(input.date).evidenceAsOf;
  for (const { checkpoint: cp } of tracked) {
    if (!contracts.has(cp.contractId) && !players.has(cp.playerId)) continue;
    invalidateExtensionContinuityInTransaction(save, cp.contractId, at(instant, cp.through), input.serviceCredit ? 'EXTENSION_SERVICE_CREDIT_REQUIRED' : `Unsupported mutation ${input.kind}:${input.sourceId}`.slice(0, 512));
  }
}
