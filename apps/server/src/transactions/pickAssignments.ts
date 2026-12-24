import { createHash } from 'node:crypto';
import type { capHold, draftPick, pickProtection, swapRight } from '@nba/schema';
import type { PickSource } from '../save/pickSource.js';

/**
 * Task 2E: transfer of one existing conditional first-round entitlement (P8-3/4 slice).
 *
 * Supported form only: an owed round-1 pick (creditor = currentOwnerId != debtor = originalOwnerId) with
 * exactly one pick_protection row (seq 0, its own year, TOP_N 1..N, explicit EXTINGUISH, no target),
 * matching an exact saved source record, and a creditor that is either the source's holder or proved by
 * a complete chain of this slice's own executed assignment receipts. Everything else (rollover, seconds
 * conversion, chains, pools, source conditions, freezes, selected/finalized rows, LOTTERY/RANGE,
 * unspecified fallback) stays an actionable refusal. Pure: reads no DB, never mutates inputs.
 *
 * Authority (task-2e-source-check.md): League Constitution/By-Laws 4.01/4.02 permit assigning a draft choice
 * with its disclosed conditions retained. Nothing here supplies protection, fallback or provenance.
 */
export const CONDITIONAL_CLAIM = 'CONDITIONAL_CLAIM' as const;
export type PickAssignmentMode = typeof CONDITIONAL_CLAIM;

type PickRow = typeof draftPick.$inferSelect;
type ProtectionRow = typeof pickProtection.$inferSelect;

export interface ClaimCondition { kind: 'TOP_N'; n: number }

export interface ConditionalClaim {
  pickId: string;
  debtorTeamId: string;
  creditorTeamId: string;
  draftYear: number;
  round: 1;
  condition: ClaimCondition;
  fallback: 'EXTINGUISH';
  sourceRecordId: string;
  /** sha256 of the exact saved source record. */
  sourceDigest: string;
  /** sha256 of the authoritative relational terms (pick identity + protection row). */
  termsDigest: string;
  /** Number of executed assignments already in the chain; the next receipt carries this sequence. */
  sequence: number;
  authority: 'IMPORTED_SOURCE' | 'ASSIGNMENT_RECEIPTS';
}

/** Immutable receipt stored on the executed trade's `matchingPlan._pickAssignments`. */
export interface PickAssignmentReceipt {
  version: 1;
  mode: PickAssignmentMode;
  pickId: string;
  sequence: number;
  previousCreditorId: string;
  newCreditorId: string;
  debtorTeamId: string;
  draftYear: number;
  round: 1;
  condition: ClaimCondition;
  fallback: 'EXTINGUISH';
  sourceRecordId: string;
  sourceDigest: string;
  termsDigest: string;
  /**
   * State version the assignment was committed against: the preview version, or for an unversioned
   * (CPU) inspection the same hash computed inside the write lock before the trade's first write.
   */
  stateVersion: string;
}

/** One executed trade-asset move of this pick, with the receipt that trade stored for it (if any). */
export interface PickAssignmentTransfer { tradeId: string; fromTeamId: string; toTeamId: string; receipt: PickAssignmentReceipt | null }

export interface ClaimRows {
  pick: PickRow;
  /** pick_protection rows of this pick. */
  protections: ProtectionRow[];
  /** Every draft_pick row with the same (draftYear, round, originalOwnerId), including `pick`. */
  tupleRows: PickRow[];
  swaps: (typeof swapRight.$inferSelect)[];
  /** cap_hold rows referencing this pick. */
  capHolds: (typeof capHold.$inferSelect)[];
  transfers: PickAssignmentTransfer[];
}
/** `legacyRestricted`: picks whose unrepaired legacy unfreeze is unsupported (U16); treated as frozen. */
export interface ClaimContext { source: PickSource | null; nextDraftYear: number; leagueSize: number; legacyRestricted?: ReadonlySet<string> }
export interface ClaimBlocker { code: string; detail: string }
export type ClaimClassification = { ok: true; claim: ConditionalClaim } | { ok: false; blockers: ClaimBlocker[] };

/** Inspection summary: derived from rows only; both outcomes are shown, never a guaranteed first. */
export interface PickAssignmentSummary {
  mode: PickAssignmentMode;
  pickId: string;
  from: string;
  to: string;
  debtorTeamId: string;
  draftYear: number;
  round: 1;
  condition: ClaimCondition;
  fallback: 'EXTINGUISH';
  outcomes: { protectedSlots: [number, number]; retainedBy: string; ifProtected: 'EXTINGUISH'; conveysSlots: [number, number]; conveysTo: string };
  sourceRecordId: string;
  sourceDigest: string;
  termsDigest: string;
  sequence: number;
}

function record(v: unknown): v is Record<string, unknown> { return !!v && typeof v === 'object' && !Array.isArray(v); }
function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (record(v)) return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}
const digest = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');

/** Relational terms identity; any change to the condition row or pick identity changes it. */
export function claimTermsDigest(pick: Pick<PickRow, 'id' | 'draftYear' | 'round' | 'originalOwnerId'>, protections: readonly ProtectionRow[]): string {
  return digest({ pickId: pick.id, draftYear: pick.draftYear, round: pick.round, debtor: pick.originalOwnerId,
    protections: [...protections].sort((a, b) => a.seq - b.seq).map(r => ({ seq: r.seq, year: r.year, kind: r.kind, rangeMin: r.rangeMin,
      rangeMax: r.rangeMax, fallback: r.fallback, fallbackTarget: r.fallbackTarget })) });
}

const UNSUPPORTED = 'CONDITIONAL_ASSIGNMENT_UNSUPPORTED';
const AUTHORITY = 'CONDITIONAL_ASSIGNMENT_AUTHORITY';

export function classifyConditionalClaim(rows: ClaimRows, ctx: ClaimContext): ClaimClassification {
  const { pick: p, protections } = rows;
  const out: ClaimBlocker[] = [];
  const refuse = (code: string, detail: string) => out.push({ code, detail });
  const unsupported = (why: string) => refuse(UNSUPPORTED, `${p.id}: ${why} Only an owed first-round pick with one own-year TOP_N protection and an explicit EXTINGUISH fallback can be assigned as a conditional claim.`);

  if (!ctx.source) refuse('PICK_SOURCE_REQUIRED', 'Stored pick-source evidence is missing or not ready; the conditional entitlement cannot be proven.');
  if (p.extinguished || p.resolvedPlayerId !== null || p.conveyed !== null || p.resolvedPickNumber !== null || p.draftYear < ctx.nextDraftYear) {
    refuse('PICK_UNAVAILABLE', `${p.id} is past, positioned, selected, finalized or extinguished; its entitlement can no longer be assigned.`);
  }
  if (p.draftYear > ctx.nextDraftYear + 6) unsupported(`the ${p.draftYear} draft is outside the tradable seven-draft window (${ctx.nextDraftYear}-${ctx.nextDraftYear + 6}).`);
  if (p.round !== 1) unsupported('second-round claims are not part of this assignment slice.');
  if (p.currentOwnerId === p.originalOwnerId) unsupported('the original team holds this pick; there is no creditor entitlement to assign.');
  if (p.frozenTriggerSeason !== null || p.frozenPermanent || p.penaltyMoveToEnd || ctx.legacyRestricted?.has(p.id)) unsupported('frozen or apron-penalized picks cannot be assigned.');
  if (p.chainParentId !== null) unsupported('a rollover-chain pick carries an earlier obligation this slice cannot transfer.');
  if (rows.tupleRows.some(r => r.id !== p.id)) unsupported(`another saved record claims the same ${p.draftYear} round-${p.round} ${p.originalOwnerId} pick; precedence is unresolved.`);
  if (rows.swaps.some(s => s.pool.includes(p.id))) unsupported('the pick belongs to a swap pool; exchange rights cannot be assigned with it.');
  if (rows.capHolds.length) unsupported('an unsigned-rookie cap hold references this pick.');
  const notes = ctx.source?.conditions.filter(n => n.draftYear === p.draftYear && n.round === p.round &&
    (n.modelledPickId === p.id || n.originalOwnerId === p.originalOwnerId || n.currentOwnerId === p.originalOwnerId || n.involvedTeamIds.includes(p.originalOwnerId))) ?? [];
  if (notes.length) unsupported(`stored source condition(s) (${[...new Set(notes.map(n => n.kind))].sort().join(', ')}) touch this pick and remain unmodelled.`);

  const row = protections.length === 1 ? protections[0]! : undefined;
  const maxN = Math.min(ctx.leagueSize, 30) - 1;
  if (!row) unsupported(protections.length ? 'multi-year protection ladders are not part of this slice.' : 'the pick is unprotected; transfer it outright instead.');
  else if (row.seq !== 0 || row.year !== p.draftYear) unsupported('the protection row is not the pick\'s own-year condition.');
  else if (row.kind !== 'TOP_N' || row.rangeMin !== 1 || !Number.isSafeInteger(row.rangeMax)) unsupported(`${row.kind} protection is not a supported TOP_N condition.`);
  else if (row.rangeMax! < 1 || row.rangeMax! > maxN) unsupported(`TOP_N ${row.rangeMax} is not a nontrivial threshold for a ${ctx.leagueSize}-team league (1-${maxN}).`);
  else if (row.fallback !== 'EXTINGUISH' || row.fallbackTarget !== null) {
    unsupported(row.fallback === null ? 'the fallback is unspecified; only an explicitly evidenced EXTINGUISH fallback is supported.' : `${row.fallback} fallbacks are not part of this slice.`);
  }
  if (out.length) return { ok: false, blockers: out };

  const n = row!.rangeMax!;
  const condition: ClaimCondition = { kind: 'TOP_N', n };
  const termsDigest = claimTermsDigest(p, protections);
  const sourceRecord = ctx.source!.records.find(r => r.id === p.id);
  if (!sourceRecord) return { ok: false, blockers: [{ code: AUTHORITY, detail: `${p.id}: no exact saved source record evidences this entitlement; restore its source before assigning it.` }] };
  const sourceDigest = digest(sourceRecord);
  const fb = sourceRecord.ifProtected;
  if (sourceRecord.draftYear !== p.draftYear || sourceRecord.round !== p.round || sourceRecord.originalOwnerId !== p.originalOwnerId ||
    sourceRecord.protection?.kind !== 'TOP_N' || sourceRecord.protection.n !== n || fb?.kind !== 'EXTINGUISH' || Object.keys(fb).length !== 1 ||
    sourceRecord.frozen || sourceRecord.frozenPermanent || sourceRecord.penaltyMoveToEnd) {
    return { ok: false, blockers: [{ code: AUTHORITY, detail: `${p.id}: the saved source record's debtor, year, round or TOP_N/EXTINGUISH terms do not match the saved pick; reconcile the source before assigning it.` }] };
  }

  // Creditor provenance: walk this slice's receipts by their own sequence, never by array order.
  const chain: string[] = [];
  const unreceipted = rows.transfers.filter(t => !t.receipt || t.receipt.pickId !== p.id);
  if (unreceipted.length) chain.push(`executed trade(s) ${unreceipted.map(t => t.tradeId).sort().join(', ')} moved this pick without an assignment receipt`);
  const receipts = rows.transfers.flatMap(t => (t.receipt && t.receipt.pickId === p.id ? [{ t, r: t.receipt }] : []));
  const bySequence = new Map<number, typeof receipts>();
  for (const x of receipts) bySequence.set(x.r.sequence, [...(bySequence.get(x.r.sequence) ?? []), x]);
  let holder = sourceRecord.currentOwnerId;
  for (let i = 0; i < receipts.length && !chain.length; i++) {
    const at = bySequence.get(i) ?? [];
    if (at.length !== 1) { chain.push(`receipt sequence ${i} has ${at.length} records`); break; }
    const { t, r } = at[0]!;
    if (r.version !== 1 || r.mode !== CONDITIONAL_CLAIM || r.previousCreditorId !== holder || r.previousCreditorId !== t.fromTeamId || r.newCreditorId !== t.toTeamId ||
      r.debtorTeamId !== p.originalOwnerId || r.sourceRecordId !== sourceRecord.id || r.sourceDigest !== sourceDigest || r.termsDigest !== termsDigest) {
      chain.push(`receipt ${t.tradeId} (sequence ${i}) does not continue the chain from ${holder} under the same source and terms`);
      break;
    }
    holder = r.newCreditorId;
  }
  if (!chain.length && holder !== p.currentOwnerId) {
    chain.push(`the evidenced creditor is ${holder} but the saved creditor is ${p.currentOwnerId}`);
  }
  if (chain.length) return { ok: false, blockers: [{ code: AUTHORITY, detail: `${p.id}: creditor authority cannot be proven: ${chain.join('; ')}. A complete executed assignment receipt chain from the source holder is required.` }] };

  return { ok: true, claim: { pickId: p.id, debtorTeamId: p.originalOwnerId, creditorTeamId: p.currentOwnerId, draftYear: p.draftYear, round: 1,
    condition, fallback: 'EXTINGUISH', sourceRecordId: sourceRecord.id, sourceDigest, termsDigest, sequence: receipts.length,
    authority: receipts.length ? 'ASSIGNMENT_RECEIPTS' : 'IMPORTED_SOURCE' } };
}

export function assignmentSummary(claim: ConditionalClaim, leg: { from: string; to: string }, leagueSize: number): PickAssignmentSummary {
  const n = claim.condition.n;
  return { mode: CONDITIONAL_CLAIM, pickId: claim.pickId, from: leg.from, to: leg.to, debtorTeamId: claim.debtorTeamId, draftYear: claim.draftYear, round: 1,
    condition: { ...claim.condition }, fallback: claim.fallback,
    outcomes: { protectedSlots: [1, n], retainedBy: claim.debtorTeamId, ifProtected: 'EXTINGUISH', conveysSlots: [n + 1, Math.min(leagueSize, 30)], conveysTo: leg.to },
    sourceRecordId: claim.sourceRecordId, sourceDigest: claim.sourceDigest, termsDigest: claim.termsDigest, sequence: claim.sequence };
}

export function assignmentReceipt(claim: Pick<ConditionalClaim, 'pickId' | 'sequence' | 'debtorTeamId' | 'draftYear' | 'condition' | 'fallback' | 'sourceRecordId' | 'sourceDigest' | 'termsDigest'>,
  leg: { from: string; to: string }, stateVersion: string): PickAssignmentReceipt {
  return { version: 1, mode: CONDITIONAL_CLAIM, pickId: claim.pickId, sequence: claim.sequence, previousCreditorId: leg.from, newCreditorId: leg.to,
    debtorTeamId: claim.debtorTeamId, draftYear: claim.draftYear, round: 1, condition: { ...claim.condition }, fallback: claim.fallback,
    sourceRecordId: claim.sourceRecordId, sourceDigest: claim.sourceDigest, termsDigest: claim.termsDigest, stateVersion };
}

/** Receipts stored by one executed trade (malformed entries are returned as null for the pick they name). */
export function storedAssignmentReceipts(matchingPlan: Record<string, unknown>): PickAssignmentReceipt[] {
  const list = matchingPlan._pickAssignments;
  return Array.isArray(list) ? list.filter((r): r is PickAssignmentReceipt => record(r) && typeof r.pickId === 'string' && Number.isSafeInteger(r.sequence)) : [];
}
