import { createHash, randomUUID } from 'node:crypto';
import { cbaEvidence, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { extensionClock } from './extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { parseProducerReceipt, producerAssertionDigest, producerAuthority } from './extensionProducerAuthority.js';

/** Internal simulation capability. No route may accept these objects from a client.
 * Every writer MUST run inside the caller's existing IMMEDIATE parent transaction.
 * better-sqlite3 exposes inTransaction, but does not expose the BEGIN mode. */
export type ExtensionContinuityClock = ReturnType<typeof extensionClock>;
const POLICY = 'STANDARD_NO_OPTION_CONTINUITY_V1' as const;
const ROOKIE_POLICY = 'ROOKIE_EXERCISED_OPTION_CONTINUITY_V1' as const;
type WriterPolicy = typeof POLICY | typeof ROOKIE_POLICY;
const supportedPolicy = (value: unknown): value is WriterPolicy => value === POLICY || value === ROOKIE_POLICY;
type Code = 'EXTENSION_CONTINUITY_GAP' | 'EXTENSION_CONTINUITY_STATE_CHANGED' | 'EXTENSION_SERVICE_CREDIT_REQUIRED';
export class ExtensionContinuityError extends Error {
  constructor(public readonly code: Code, message: string) { super(message); }
}
function fail(code: Code, message: string): never { throw new ExtensionContinuityError(code, message); }
function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
function write(save: SaveHandle) { if (!save.sqlite.inTransaction) fail('EXTENSION_CONTINUITY_GAP', 'An existing IMMEDIATE parent transaction is required'); }
function instant(at: string) { if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) fail('EXTENSION_CONTINUITY_GAP', 'Canonical simulation instant required'); }
function validClock(clock: ExtensionContinuityClock) {
  if (!clock || canonical(clock) !== canonical(extensionClock(clock.executedOnET))) fail('EXTENSION_CONTINUITY_GAP', 'Explicit canonical extension clock required');
}
type Evidence = typeof cbaEvidence.$inferSelect;
export interface ContinuityCheckpoint {
  version: 1; contractId: string; playerId: string; teamId: string;
  baselineHistoryId: string; baselineServiceId: string; baselineHash: string; baselineDayIndex: number;
  historyHeadId: string; serviceHeadId: string; through: string;
  writerPolicy: WriterPolicy; relevantStateHash: string; creditEpoch: string; chainHash: string;
  lastReceipt: { id: string; from: string; to: string; hash: string };
  state: 'TRACKED' | 'INVALID'; reason?: string;
}
interface Namespace { version: 1; checkpoints: Record<string, ContinuityCheckpoint>; pending: null | { id: string; hash: string; nonce: string; reached: string | null } }
function meta(save: SaveHandle) {
  const row = save.sqlite.prepare('SELECT m.current_date,m.day_index,m.settings FROM save_meta m WHERE m.id=?').get('save') as { current_date: string; day_index: number; settings: string } | undefined;
  if (!row) return fail('EXTENSION_CONTINUITY_GAP', 'Save clock/settings missing');
  return { ...row, settings: JSON.parse(row.settings) as Record<string, unknown> };
}
function namespace(save: SaveHandle): Namespace {
  const value = meta(save).settings.extensionContinuityV1;
  if (value === undefined) return { version: 1, checkpoints: {}, pending: null };
  const n = value as Namespace;
  if (!n || n.version !== 1 || !n.checkpoints || typeof n.checkpoints !== 'object' || Array.isArray(n.checkpoints)) return fail('EXTENSION_CONTINUITY_GAP', 'Malformed continuity namespace');
  return n;
}
function persist(save: SaveHandle, value: Namespace) {
  write(save);
  const m = meta(save);
  save.sqlite.prepare('UPDATE save_meta SET settings=? WHERE id=?').run(JSON.stringify({ ...m.settings, extensionContinuityV1: value }), 'save');
}
function row(save: SaveHandle, id: string): Evidence {
  const value = save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, id)).get();
  return value ?? fail('EXTENSION_CONTINUITY_GAP', `Missing immutable evidence ${id}`);
}
function head(save: SaveHandle, evidence: Evidence) {
  if (save.sqlite.prepare('SELECT 1 FROM cba_evidence WHERE supersedes_id=?').get(evidence.id)) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Checkpoint contradicts current evidence head');
}
/** Includes legal state and event identities; equality is only a consistency check,
 * never authority to bridge time without the parent writer's reached receipt. */
export function captureExtensionContinuityState(save: SaveHandle, contractId: string) {
  const c = save.sqlite.prepare('SELECT * FROM contract WHERE id=?').get(contractId) as Record<string, any> | undefined;
  if (!c) return fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Contract missing');
  const p = save.sqlite.prepare('SELECT yos,bird_clock,retired_season,trade_eligible_date,aggregation_eligible_date,reacquire_blocks FROM player WHERE person_id=?').get(c.player_id);
  const rows = (sql: string, ...args: unknown[]) => save.sqlite.prepare(sql).all(...args).sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return { contract: c, player: p,
    years: rows('SELECT * FROM contract_year WHERE contract_id=?', contractId),
    roster: rows('SELECT id,team_id,player_id,slot_type,since FROM roster_slot WHERE player_id=?', c.player_id),
    accepted: rows('SELECT * FROM contract_extension WHERE contract_id=?', contractId),
    restrictions: rows('SELECT * FROM contract_trade_restriction WHERE contract_id=?', contractId),
    rights: rows('SELECT * FROM free_agent WHERE player_id=?', c.player_id),
    holds: rows('SELECT * FROM cap_hold WHERE player_id=?', c.player_id),
    offerSheets: rows('SELECT * FROM offer_sheet WHERE player_id=?', c.player_id),
    ledger: rows('SELECT * FROM transaction_ledger WHERE contract_id=? OR EXISTS (SELECT 1 FROM json_each(player_ids) WHERE value=?)', contractId, c.player_id),
  };
}
type Snapshot = ReturnType<typeof captureExtensionContinuityState>;
function epoch(state: Snapshot) { return hash(state.player && { yos: (state.player as any).yos, bird: (state.player as any).bird_clock, retired: (state.player as any).retired_season }); }

export function registerExtensionBaselineInTransaction(save: SaveHandle, contractId: string, actor: { teamId: string; clock: ExtensionContinuityClock }): ContinuityCheckpoint {
  write(save); validClock(actor.clock);
  const at = actor.clock.evidenceAsOf, m = meta(save), n = namespace(save);
  if (actor.clock.executedOnET !== m.current_date) fail('EXTENSION_CONTINUITY_GAP', 'Registration requires the current simulation noon');
  if (n.checkpoints[contractId]) {
    const proof = checkExtensionContinuity(save, contractId, at);
    if (!proof.ok) return fail(proof.code, proof.reason);
    return proof.checkpoint;
  }
  const state = captureExtensionContinuityState(save, contractId), c = state.contract;
  if (c.team_id !== actor.teamId || !['STANDARD','ROOKIE_SCALE','VETERAN_EXTENSION'].includes(c.type) || c.is_designated || c.conditional_max_clause || c.over38_adjust || c.offer_sheet_arenas_averaging || c.terminated_date !== null || !state.player || (state.player as any).retired_season !== null || state.roster.length !== 1 || (state.roster[0] as any).team_id !== actor.teamId || (state.roster[0] as any).slot_type !== 'STANDARD') fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Current own-team standard contract/roster required');
  // No coherent acceptance/history writer exists yet: sourced history cannot be shown to include an accepted
  // obligation's latest extension/combined term, so hashing it would only prove persistence, not coherence.
  if (save.sqlite.prepare('SELECT 1 FROM contract_extension e LEFT JOIN contract k ON k.id=e.contract_id WHERE e.contract_id=? OR k.player_id=? LIMIT 1').get(contractId, c.player_id)) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Accepted extension obligation exists; registration requires a coherent acceptance/history writer');
  const identity = { subjectId: c.player_id as string, contractId, season: null };
  const history = readEffectiveExtensionEvidence(save, { ...identity, kind: 'CONTRACT_HISTORY' }, at), service = readEffectiveExtensionEvidence(save, { ...identity, kind: 'SERVICE_HISTORY' }, at);
  if (history.status !== 'KNOWN' || service.status !== 'KNOWN' || history.value.coverage.through !== at || service.value.through !== at || service.value.completionBird === 'UNKNOWN') fail('EXTENSION_CONTINUITY_GAP', 'Complete sourced contract and service baseline must cover exactly the current noon');
  const h = row(save, history.ref), s = row(save, service.ref);
  head(save, h); head(save, s);
  // 1C5b1: besides complete trusted imports, ONLY an exact-noon pair of verified allow-listed producer revisions (the
  // POST-time refresh of an unchanged labelled baseline) may seed a missing checkpoint. Never a generic simulation head.
  const producer = !!parseProducerReceipt(h) && !!parseProducerReceipt(s) && !!producerAuthority(save, h) && !!producerAuthority(save, s)
    && [h, s].every(r => parseProducerReceipt(r)!.assertionDigest === producerAssertionDigest(save, contractId));
  if ((h.sourceKind !== 'TRUSTED_IMPORT' || s.sourceKind !== 'TRUSTED_IMPORT') && !producer) fail('EXTENSION_CONTINUITY_GAP', 'A missing checkpoint cannot be repaired from unverified simulation heads; import a complete current sourced baseline');
  if (c.type === 'VETERAN_EXTENSION' && !producer) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'VETERAN_EXTENSION continuity requires the verified labelled import baseline');
  checkExtensionEvidenceIdentityAndCoverage(save, h); checkExtensionEvidenceIdentityAndCoverage(save, s);
  // Truncated imported saves may have synthetic signed_date/start_season metadata.
  // Complete sourced history establishes origin; retained actual years must still match.
  const rookie = c.type === 'ROOKIE_SCALE', policy = rookie ? ROOKIE_POLICY : POLICY;
  const hvalue = history.value, option = hvalue.optionResolution;
  // Rookie option years by term ordinal (season - first term season), never by array index: a verified baseline may
  // retain only a suffix (e.g. just Y4).
  const optionValid = rookie ? hvalue.originalTermSeasons.length === 4 && hvalue.latestExtension === null && option.kind === 'EXERCISED' && option.season === hvalue.originalTermSeasons[3] && hvalue.termYears.every(y => y.season - hvalue.originalTermSeasons[0]! >= 2 ? y.optionType === 'ROOKIE_TEAM_OPTION' && y.optionExercised === true : y.optionType === 'NONE') : option.kind === 'NO_OPTION' && hvalue.termYears.every(y=>y.optionType === 'NONE');
  if (!optionValid || !state.years.length || service.value.completionBird !== hvalue.completionBird) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Unsupported or contradictory original term/service baseline');
  const baselineHash = hash({ history: h, service: s, state, policy, at });
  const cp: ContinuityCheckpoint = { version: 1, contractId, playerId: c.player_id, teamId: actor.teamId, baselineHistoryId: h.id, baselineServiceId: s.id, baselineHash, baselineDayIndex: m.day_index, historyHeadId: h.id, serviceHeadId: s.id, through: at, writerPolicy: policy, relevantStateHash: hash(state), creditEpoch: epoch(state), chainHash: baselineHash, lastReceipt: { id: `baseline:${contractId}:${at}`, from: at, to: at, hash: baselineHash }, state: 'TRACKED' };
  n.checkpoints[contractId] = cp; persist(save, n); return cp;
}

interface Receipt { version: 1; id: string; contractId: string; actorTeamId: string; from: string; to: string; fromDayIndex: number; reachedDayIndex: number; beforeStateHash: string; afterStateHash: string; creditEpoch: string; previousHash: string; historyHeadId: string; serviceHeadId: string; eventIds: string[]; writerPolicy: WriterPolicy }
const PREFIX = 'extension-continuity:v1:';
function parseReceipt(e: Evidence): Receipt {
  if (e.sourceKind !== 'SIMULATION' || !e.sourceRef.startsWith(PREFIX)) return fail('EXTENSION_CONTINUITY_GAP', 'Missing concrete simulation transition receipt');
  let receipt: Receipt;
  try { receipt = JSON.parse(e.sourceRef.slice(PREFIX.length)); } catch { return fail('EXTENSION_CONTINUITY_GAP', 'Malformed simulation receipt'); }
  if (hash(receipt) !== e.sourceDigest || receipt.version !== 1 || !supportedPolicy(receipt.writerPolicy) || receipt.to !== e.effectiveAt || e.recordedAt !== receipt.to || receipt.from >= receipt.to || receipt.beforeStateHash !== receipt.afterStateHash) return fail('EXTENSION_CONTINUITY_GAP', 'Contradictory simulation receipt');
  const next = new Date(receipt.from); next.setUTCDate(next.getUTCDate() + 1);
  if (extensionClock(receipt.from.slice(0, 10)).evidenceAsOf !== receipt.from || extensionClock(receipt.to.slice(0, 10)).evidenceAsOf !== receipt.to || next.toISOString().slice(0, 10) !== receipt.to.slice(0, 10) || !Number.isSafeInteger(receipt.fromDayIndex) || receipt.reachedDayIndex !== receipt.fromDayIndex + 1 || !Array.isArray(receipt.eventIds) || receipt.eventIds.length > 100 || new Set(receipt.eventIds).size !== receipt.eventIds.length) fail('EXTENSION_CONTINUITY_GAP', 'Noncontiguous day receipt authority');
  return receipt;
}
/** Read-only: TRACKED checkpoints and the day index their head was reached at. A malformed namespace lists
 * nothing (every check then fails closed); a malformed head reports index -1 so callers invalidate it. */
export function listTrackedExtensionCheckpoints(save: SaveHandle): { checkpoint: ContinuityCheckpoint; headDayIndex: number }[] {
  // Fast path: untracked saves never JSON.parse the (large) full settings document.
  let raw: { v: string | null } | undefined;
  try { raw = save.sqlite.prepare("SELECT json_extract(settings,'$.extensionContinuityV1.checkpoints') v FROM save_meta WHERE id='save'").get() as typeof raw; } catch { return []; }
  if (!raw?.v || raw.v === '{}') return [];
  let n: Namespace;
  try { n = namespace(save); } catch { return []; }
  return Object.values(n.checkpoints).filter(cp => cp?.state === 'TRACKED' && typeof cp.contractId === 'string').sort((a, b) => a.contractId.localeCompare(b.contractId)).map(checkpoint => {
    let headDayIndex = -1;
    try { headDayIndex = checkpoint.historyHeadId === checkpoint.baselineHistoryId ? checkpoint.baselineDayIndex : parseReceipt(row(save, checkpoint.historyHeadId)).reachedDayIndex; } catch { /* invalidated by caller */ }
    return { checkpoint: structuredClone(checkpoint), headDayIndex };
  });
}
export type ContinuityProof = { ok: true; checkpoint: ContinuityCheckpoint } | { ok: false; code: Code; reason: string };
/** Pure read: never registers, draws, writes, repairs a gap, or extends coverage. */
export function checkExtensionContinuity(save: SaveHandle, contractId: string, asOf: string): ContinuityProof {
  try {
    instant(asOf);
    const cp = namespace(save).checkpoints[contractId];
    if (!cp || cp.version !== 1 || cp.contractId !== contractId || !supportedPolicy(cp.writerPolicy)) fail('EXTENSION_CONTINUITY_GAP', 'No registered continuity baseline');
    if (cp.state !== 'TRACKED') fail(cp.reason === 'EXTENSION_SERVICE_CREDIT_REQUIRED' ? 'EXTENSION_SERVICE_CREDIT_REQUIRED' : 'EXTENSION_CONTINUITY_STATE_CHANGED', cp.reason ?? 'Continuity invalidated');
    if (asOf > cp.through) fail('EXTENSION_CONTINUITY_GAP', 'No reached transition receipt covers requested instant');
    const state = captureExtensionContinuityState(save, contractId);
    if (epoch(state) !== cp.creditEpoch) fail('EXTENSION_SERVICE_CREDIT_REQUIRED', 'Saved service epoch changed; legal credit resolver required');
    if (hash(state) !== cp.relevantStateHash) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Relevant saved state/event identities changed');
    let h = row(save, cp.historyHeadId), s = row(save, cp.serviceHeadId), through = cp.through, chain = cp.chainHash;
    head(save, h); head(save, s);
    if (cp.lastReceipt.to !== cp.through || cp.lastReceipt.hash !== cp.chainHash) fail('EXTENSION_CONTINUITY_GAP', 'Checkpoint receipt contradiction');
    const seen = new Set<string>(); let successorDayIndex: number | undefined;
    while (h.id !== cp.baselineHistoryId || s.id !== cp.baselineServiceId) {
      if (seen.has(h.id)) fail('EXTENSION_CONTINUITY_GAP', 'Cyclic receipt chain');
      seen.add(h.id);
      const r = parseReceipt(h), sr = parseReceipt(s);
      if (r.writerPolicy !== cp.writerPolicy) fail('EXTENSION_CONTINUITY_GAP', 'Receipt policy changed');
      if (successorDayIndex !== undefined && r.reachedDayIndex !== successorDayIndex) fail('EXTENSION_CONTINUITY_GAP', 'Day-index receipt gap');
      if (seen.size === 1 && (cp.lastReceipt.id !== r.id || cp.lastReceipt.from !== r.from)) fail('EXTENSION_CONTINUITY_GAP', 'Checkpoint last receipt identity mismatch');
      successorDayIndex = r.fromDayIndex;
      if (h.kind !== 'CONTRACT_HISTORY' || s.kind !== 'SERVICE_HISTORY' || h.status !== 'KNOWN' || s.status !== 'KNOWN' || h.subjectId !== cp.playerId || s.subjectId !== cp.playerId || h.contractId !== contractId || s.contractId !== contractId || canonical(r) !== canonical(sr) || hash(r) !== chain || r.contractId !== contractId || r.to !== through || r.afterStateHash !== cp.relevantStateHash || r.creditEpoch !== cp.creditEpoch || h.supersedesId !== r.historyHeadId || s.supersedesId !== r.serviceHeadId || !h.supersedesId || !s.supersedesId) fail('EXTENSION_CONTINUITY_GAP', 'Receipt/head predecessor gap');
      const ph = row(save, h.supersedesId), ps = row(save, s.supersedesId);
      const expectedH = { ...(ph.payload as any), coverage: { ...(ph.payload as any).coverage, through: r.to } }, expectedS = { ...(ps.payload as any), through: r.to };
      if (canonical(h.payload) !== canonical(expectedH) || canonical(s.payload) !== canonical(expectedS)) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Simulation revision rewrote historical source facts');
      through = r.from; chain = r.previousHash; h = ph; s = ps;
    }
    if (h.kind !== 'CONTRACT_HISTORY' || s.kind !== 'SERVICE_HISTORY' || h.subjectId !== cp.playerId || s.subjectId !== cp.playerId || h.contractId !== contractId || s.contractId !== contractId || h.status !== 'KNOWN' || s.status !== 'KNOWN' || (h.payload as any).coverage.through !== through || (s.payload as any).through !== through || chain !== cp.baselineHash || hash({ history: h, service: s, state, policy: cp.writerPolicy, at: through }) !== cp.baselineHash) fail('EXTENSION_CONTINUITY_GAP', 'Registered baseline/head contradiction');
    if (successorDayIndex !== undefined && successorDayIndex !== cp.baselineDayIndex) fail('EXTENSION_CONTINUITY_GAP', 'Registered day-index contradiction');
    if (asOf < through) fail('EXTENSION_CONTINUITY_GAP', 'Requested instant precedes registered baseline');
    return { ok: true, checkpoint: cp };
  } catch (error) {
    if (error instanceof ExtensionContinuityError) return { ok: false, code: error.code, reason: error.message };
    return { ok: false, code: 'EXTENSION_CONTINUITY_GAP', reason: 'Malformed persisted continuity authority' };
  }
}

/**
 * Verified reuse only (never registration, repair or coverage): an EXISTING tracked checkpoint for this
 * contract whose proof chain is valid exactly through the actor's noon and whose registering team, contract
 * team and player all match the actor. Returns null only when no checkpoint exists at all; a present but
 * stale/INVALID/malformed/foreign checkpoint throws instead of being treated as missing. Read-only, so it may
 * bypass the fresh-registration saved-date equality (a multi-day loop's saveMeta lags the reached noon).
 */
export function verifiedExtensionCheckpointAt(save: SaveHandle, contractId: string, actor: { teamId: string; clock: ExtensionContinuityClock }): ContinuityCheckpoint | null {
  write(save); validClock(actor.clock);
  const existing = namespace(save).checkpoints[contractId];
  if (existing === undefined) return null;
  const proof = checkExtensionContinuity(save, contractId, actor.clock.evidenceAsOf);
  if (!proof.ok) return fail(proof.code, proof.reason);
  const cp = proof.checkpoint, c = save.sqlite.prepare('SELECT player_id,team_id,terminated_date FROM contract WHERE id=?').get(contractId) as { player_id: string; team_id: string; terminated_date: string | null } | undefined;
  if (cp.through !== actor.clock.evidenceAsOf) fail('EXTENSION_CONTINUITY_GAP', 'Tracked head is not exactly at the actor noon');
  // Generic proof is not team authorization: the actor must own the contract and have registered it.
  if (!c || c.terminated_date !== null || c.player_id !== cp.playerId || c.team_id !== actor.teamId || cp.teamId !== actor.teamId) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Tracked checkpoint does not belong to this actor team/contract/player');
  return cp;
}

/** A parent simulation writer supplies this only after actually reaching this boundary.
 * This is a trusted internal capability assertion, not an inference from rows or a client DTO. */
export interface ExtensionReachedDayReceipt {
  id: string; phase: 'DAY_BOUNDARY_REACHED'; fromClock: ExtensionContinuityClock; reachedClock: ExtensionContinuityClock;
  fromDayIndex: number; reachedDayIndex: number; eventIds: string[];
}
interface Transition { id: string; from: ExtensionContinuityClock; to: ExtensionContinuityClock; teamId: string; dayIndex: number; checkpoints: Record<string, ContinuityCheckpoint>; beforeHashes: Record<string, string>; marker: string }
export interface ExtensionTransitionToken { readonly __extensionTransitionToken: unique symbol }
const transitions = new WeakMap<ExtensionTransitionToken, { save: SaveHandle; transition: Transition; nonce: string; reached?: ExtensionReachedDayReceipt }>();
/** Authority that must roll back with the database lives in the database: `pending.nonce` binds a token to
 * one specific begin attempt (across handles), and `pending.reached` records complete's receipt hash. The
 * deterministic marker/receipt IDs stay logical so committed receipts remain idempotent. */
/** Callers must run begin→complete→advance inside ONE savepoint (see extensionLifecycle) so a failure can
 * never leave an orphaned committed pending marker that would refuse every later begin. */
export function beginExtensionDayTransitionInTransaction(save: SaveHandle, input: { from: ExtensionContinuityClock; to: ExtensionContinuityClock; teamId: string; dayReceiptId: string; fromDayIndex: number }): ExtensionTransitionToken {
  write(save); validClock(input.from); validClock(input.to);
  const next = new Date(`${input.from.executedOnET}T00:00:00.000Z`); next.setUTCDate(next.getUTCDate() + 1);
  if (next.toISOString().slice(0, 10) !== input.to.executedOnET || !input.teamId || !input.dayReceiptId || input.dayReceiptId.length > 128) fail('EXTENSION_CONTINUITY_GAP', 'One explicit adjacent-day transition and bounded identity required');
  const n = namespace(save), m = meta(save);
  if (n.pending || !Number.isSafeInteger(input.fromDayIndex) || input.fromDayIndex < m.day_index || m.current_date > input.to.executedOnET) fail('EXTENSION_CONTINUITY_GAP', 'Pending/contradictory parent transition');
  const checkpoints: Record<string, ContinuityCheckpoint> = {}, beforeHashes: Record<string, string> = {};
  for (const cp of Object.values(n.checkpoints).filter(c => c.state === 'TRACKED')) {
    const proof = checkExtensionContinuity(save, cp.contractId, input.from.evidenceAsOf);
    if (!proof.ok) fail(proof.code, proof.reason);
    if (cp.through !== input.from.evidenceAsOf) fail('EXTENSION_CONTINUITY_GAP', 'Transition does not start at tracked head');
    const expectedDayIndex = cp.historyHeadId === cp.baselineHistoryId ? cp.baselineDayIndex : parseReceipt(row(save, cp.historyHeadId)).reachedDayIndex;
    if (input.fromDayIndex !== expectedDayIndex) fail('EXTENSION_CONTINUITY_GAP', 'Transition day index does not start at tracked head');
    checkpoints[cp.contractId] = cp; beforeHashes[cp.contractId] = cp.relevantStateHash;
  }
  const transition: Transition = { id: input.dayReceiptId, from: input.from, to: input.to, teamId: input.teamId, dayIndex: input.fromDayIndex, checkpoints, beforeHashes, marker: '' };
  transition.marker = hash({ ...transition, marker: '' });
  const nonce = randomUUID();
  n.pending = { id: transition.id, hash: transition.marker, nonce, reached: null }; persist(save, n);
  const token = {} as ExtensionTransitionToken; transitions.set(token, { save, transition, nonce }); return token;
}
export function completeExtensionDayTransitionInTransaction(save: SaveHandle, token: ExtensionTransitionToken, reached: ExtensionReachedDayReceipt): void {
  write(save);
  const entry = transitions.get(token), n = namespace(save);
  if (!entry || entry.save !== save || !reached || n.pending?.hash !== entry.transition.marker) fail('EXTENSION_CONTINUITY_GAP', 'Missing active parent transition capability');
  if (n.pending.nonce !== entry.nonce) fail('EXTENSION_CONTINUITY_GAP', 'Transition capability is not the active begin attempt');
  const t = entry.transition;
  validClock(reached.fromClock); validClock(reached.reachedClock);
  if (reached.phase !== 'DAY_BOUNDARY_REACHED' || reached.id !== t.id || canonical(reached.fromClock) !== canonical(t.from) || canonical(reached.reachedClock) !== canonical(t.to) || reached.fromDayIndex !== t.dayIndex || reached.reachedDayIndex !== t.dayIndex + 1 || !Array.isArray(reached.eventIds) || reached.eventIds.length > 100 || reached.eventIds.some(id => typeof id !== 'string' || !id || id.length > 128) || new Set(reached.eventIds).size !== reached.eventIds.length) fail('EXTENSION_CONTINUITY_GAP', 'Stopped, wrong-clock, or incomplete reached-day receipt');
  const m = meta(save);
  if (m.current_date > t.to.executedOnET || m.day_index > t.dayIndex + 1) fail('EXTENSION_CONTINUITY_GAP', 'Parent save clock contradicts reached-day receipt');
  n.pending!.reached = hash(reached); persist(save, n);
  entry.reached = structuredClone(reached);
}
export function advanceExtensionCoverageInTransaction(save: SaveHandle, input: { from: string; to: string; dayReceiptId: string; teamId: string; token?: ExtensionTransitionToken }): void {
  write(save); instant(input.from); instant(input.to);
  const n = namespace(save);
  // Reopen/retry may verify an already applied immutable receipt, but cannot create coverage.
  const matching = Object.values(n.checkpoints).filter(cp => cp.lastReceipt.id === input.dayReceiptId);
  if (n.pending === null && matching.length && matching.every(cp => {
    if (cp.lastReceipt.from !== input.from || cp.through !== input.to || !checkExtensionContinuity(save, cp.contractId, input.to).ok) return false;
    const receipt = parseReceipt(row(save, cp.historyHeadId));
    return receipt.actorTeamId === input.teamId;
  })) return;
  const entry = input.token ? transitions.get(input.token) : undefined;
  if (!entry || entry.save !== save || !entry.reached) fail('EXTENSION_CONTINUITY_GAP', 'Actual reached parent receipt required before coverage advancement');
  const t = entry.transition;
  if (input.from !== t.from.evidenceAsOf || input.to !== t.to.evidenceAsOf || input.dayReceiptId !== t.id || input.teamId !== t.teamId) fail('EXTENSION_CONTINUITY_GAP', 'Advancement does not match reached receipt');
  if (n.pending === null && Object.keys(t.checkpoints).length > 0 && Object.keys(t.checkpoints).every(id => {
    const cp = n.checkpoints[id];
    return cp?.through === input.to && cp.lastReceipt.id === t.id && checkExtensionContinuity(save, id, input.to).ok;
  })) return;
  if (n.pending?.hash !== t.marker) fail('EXTENSION_CONTINUITY_GAP', 'Reached transition is not active');
  if (n.pending.nonce !== entry.nonce || n.pending.reached !== hash(entry.reached)) fail('EXTENSION_CONTINUITY_GAP', 'Reached receipt is not the active persisted attempt');
  for (const old of Object.values(t.checkpoints)) {
    const cp = n.checkpoints[old.contractId];
    if (!cp || cp.state === 'INVALID') continue; // An instrumented unsupported mutation invalidated it atomically.
    if (canonical(cp) !== canonical(old)) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Checkpoint changed during transition');
    const state = captureExtensionContinuityState(save, cp.contractId);
    if (epoch(state) !== cp.creditEpoch) fail('EXTENSION_SERVICE_CREDIT_REQUIRED', 'Annual gameplay YOS is not legal service authority');
    if (hash(state) !== t.beforeHashes[cp.contractId]) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Unreceipted relevant mutation during transition');
    const h = row(save, cp.historyHeadId), s = row(save, cp.serviceHeadId); head(save, h); head(save, s);
    const receipt: Receipt = { version: 1, id: t.id, contractId: cp.contractId, actorTeamId: t.teamId, from: input.from, to: input.to, fromDayIndex: entry.reached.fromDayIndex, reachedDayIndex: entry.reached.reachedDayIndex, beforeStateHash: cp.relevantStateHash, afterStateHash: hash(state), creditEpoch: cp.creditEpoch, previousHash: cp.chainHash, historyHeadId: h.id, serviceHeadId: s.id, eventIds: [...entry.reached.eventIds].sort(), writerPolicy: cp.writerPolicy };
    const digest = hash(receipt), sourceRef = PREFIX + canonical(receipt);
    const insert = (prior: Evidence, payload: Evidence['payload']) => {
      const revision: Evidence = { ...prior, id: `continuity:${prior.kind}:${digest}`, payload, supersedesId: prior.id, sourceKind: 'SIMULATION', sourceRef, sourceDigest: digest, recordedAt: input.to, effectiveAt: input.to };
      checkExtensionEvidenceIdentityAndCoverage(save, revision); save.db.insert(cbaEvidence).values(revision).run(); return revision.id;
    };
    cp.historyHeadId = insert(h, { ...(h.payload as any), coverage: { ...(h.payload as any).coverage, through: input.to } });
    cp.serviceHeadId = insert(s, { ...(s.payload as any), through: input.to });
    cp.through = input.to; cp.chainHash = digest; cp.lastReceipt = { id: t.id, from: input.from, to: input.to, hash: digest };
  }
  n.pending = null; persist(save, n);
}
export function invalidateExtensionContinuityInTransaction(save: SaveHandle, contractId: string, at: string, reason: string): void {
  write(save); instant(at);
  if (!reason || reason.length > 512) fail('EXTENSION_CONTINUITY_GAP', 'Bounded invalidation reason required');
  const n = namespace(save), cp = n.checkpoints[contractId];
  if (!cp) return;
  // A corrupt head instant must still be invalidatable (fail closed), so only order canonical instants.
  if (typeof cp.through === 'string' && Number.isFinite(Date.parse(cp.through)) && new Date(cp.through).toISOString() === cp.through && at < cp.through) fail('EXTENSION_CONTINUITY_GAP', 'Cannot invalidate before tracked head');
  cp.state = 'INVALID'; cp.reason = reason; persist(save, n);
}
export function recordExtensionMutationInTransaction(save: SaveHandle, input: { contractId: string; at: string; kind: string; sourceId: string; before: Snapshot; after: Snapshot }): void {
  write(save); instant(input.at);
  if (!input.sourceId || input.sourceId.length > 128 || !input.kind || input.kind.length > 128 || input.before.contract.id !== input.contractId || input.after.contract.id !== input.contractId || canonical(input.after) !== canonical(captureExtensionContinuityState(save, input.contractId))) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Mutation receipt identity/after state mismatch');
  const cp = namespace(save).checkpoints[input.contractId];
  if (!cp || cp.state === 'INVALID') return;
  if (hash(input.before) !== cp.relevantStateHash) fail('EXTENSION_CONTINUITY_STATE_CHANGED', 'Mutation before state does not match tracked head');
  invalidateExtensionContinuityInTransaction(save, input.contractId, input.at, epoch(input.before) !== epoch(input.after) ? 'EXTENSION_SERVICE_CREDIT_REQUIRED' : `Unsupported mutation ${input.kind}:${input.sourceId}`);
}
