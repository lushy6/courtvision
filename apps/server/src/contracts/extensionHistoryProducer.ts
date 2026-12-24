import { buildLeagueCalendar } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { cbaEvidence, type CbaEvidencePayloads, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { isVerifiedNbaImportProfile } from '../awards/officialAwardHistory.js';
import { extensionClock } from './extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage, readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { IMPORT_BASELINE_LABEL, IMPORT_BASELINE_MODEL, IMPORT_BASELINE_PROVENANCE, NATIVE_LABEL, NATIVE_MODEL, canonical, parseProducerReceipt, payloadBindingDigest, producerAssertionDigest, producerAuthority, producerSourceRef, sha, type NativeEvent, type ProducerEvent, type ProducerModel, type ProducerReceipt } from './extensionProducerAuthority.js';

/**
 * 1C5b1 CONTRACT_HISTORY / SERVICE_HISTORY producer core (internal; never routed; never reads client input).
 * - U5/U12 labelled import baseline for STANDARD / ROOKIE_SCALE / VETERAN_EXTENSION, written once at seed.
 * - Read-only projection of a verified producer head through a later noon while its asserted saved facts are unchanged.
 * - Noon refresh materialized only inside the caller's write transaction, immediately before continuity registration.
 * Every writer requires the caller's existing transaction and never opens its own (.immediate() is never nested).
 * PROVISIONAL (fail closed): imported rookie option outcomes are applied in the labelled baseline only; saved
 * contract_year rows are never rewritten (the historical-option ruling feature keeps its OUTCOME_NOT_RECORDED rows).
 */
type Row = typeof cbaEvidence.$inferSelect;
type Kind = 'CONTRACT_HISTORY' | 'SERVICE_HISTORY';
type Clock = ReturnType<typeof extensionClock>;
type Raw = Record<string, any>;
const KINDS: readonly Kind[] = ['CONTRACT_HISTORY', 'SERVICE_HISTORY'];
export const BASELINE_DIAGNOSTICS = {
  ROOKIE_TERM: 'EXTENSION_IMPORT_ROOKIE_TERM_ANOMALY',
  ROOKIE_OPTION: 'EXTENSION_IMPORT_ROOKIE_OPTION_ANOMALY',
  ROOKIE_DECLINED: 'EXTENSION_IMPORT_ROOKIE_OPTION_DECLINED',
  VETERAN_OPTION: 'EXTENSION_IMPORT_VETERAN_OPTION_UNSOURCED',
  TERM: 'EXTENSION_IMPORT_TERM_ANOMALY',
  INVALID: 'EXTENSION_IMPORT_BASELINE_INVALID',
} as const;
const SUPPORTED = ['STANDARD', 'ROOKIE_SCALE', 'VETERAN_EXTENSION'];
const requireTransaction = (what: string) => (save: SaveHandle) => { if (!save.sqlite.inTransaction) throw new Error(`${what} requires the caller's outer write transaction`); };
const capYear = (date: string) => Number(date.slice(0, 4)) - (date.slice(5, 7) < '07' ? 1 : 0);
const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);
const baselineId = (kind: Kind, contractId: string) => `hist:v1:${kind}:${contractId}:import-baseline`;
const refreshId = (kind: Kind, contractId: string, at: string) => `hist:v1:${kind}:${contractId}:refresh:${at}`;

export { producerAssertionDigest };

const LABELS: Record<ProducerModel, string> = { [IMPORT_BASELINE_MODEL]: IMPORT_BASELINE_LABEL, [NATIVE_MODEL]: NATIVE_LABEL };
function receiptRow(kind: Kind, input: { id: string; contractId: string; playerId: string; at: string; event: ProducerEvent; eventId: string; assertionDigest: string; payload: unknown; supersedesId: string | null; model?: ProducerModel }): Row {
  const model = input.model ?? IMPORT_BASELINE_MODEL;
  const receipt: ProducerReceipt = { version: 1, model, label: LABELS[model], event: input.event, eventId: input.eventId, at: input.at, kind, contractId: input.contractId, playerId: input.playerId, assertionDigest: input.assertionDigest, payloadDigest: payloadBindingDigest(kind, input.payload) };
  return { id: input.id, kind, subjectId: input.playerId, contractId: input.contractId, season: null, status: 'KNOWN', payloadVersion: 1, payload: input.payload as Row['payload'], reason: null,
    sourceKind: 'SIMULATION', sourceRef: producerSourceRef(receipt), sourceDigest: sha(receipt), recordedAt: input.at, effectiveAt: input.at, supersedesId: input.supersedesId };
}
function diagnosticRow(kind: Kind, contractId: string, playerId: string, at: string, reason: string): Row {
  const receipt = { version: 1, model: IMPORT_BASELINE_MODEL, label: IMPORT_BASELINE_LABEL, event: 'IMPORT_BASELINE_DIAGNOSTIC', at, kind, contractId, playerId, reason };
  return { id: baselineId(kind, contractId), kind, subjectId: playerId, contractId, season: null, status: 'UNKNOWN', payloadVersion: 1, payload: null, reason,
    sourceKind: 'SIMULATION', sourceRef: `${IMPORT_BASELINE_MODEL}:${canonical(receipt)}`, sourceDigest: sha(receipt), recordedAt: at, effectiveAt: at, supersedesId: null };
}
/** Same-ID replay must be canonically equal (immutable revision); otherwise the caller's transaction aborts. */
function put(save: SaveHandle, row: Row): boolean {
  const prior = save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, row.id)).get();
  if (prior) { if (canonical(prior) !== canonical(row)) throw new Error(`Conflicting producer evidence ID revision ${row.id}`); return false; }
  if (row.status === 'KNOWN') checkExtensionEvidenceIdentityAndCoverage(save, row);
  save.db.insert(cbaEvidence).values(row).run();
  return true;
}

type Derived = { status: 'KNOWN'; history: CbaEvidencePayloads['CONTRACT_HISTORY']; service: CbaEvidencePayloads['SERVICE_HISTORY'] } | { status: 'UNKNOWN'; reason: string };
function derive(c: Raw, live: Raw[], yos: number, input: { startDate: string; season: number; at: string; dated: boolean }): Derived {
  const unknown = (reason: string): Derived => ({ status: 'UNKNOWN', reason });
  const seasons = live.map(y => Number(y.season)), first = seasons[0], last = seasons.at(-1);
  if (first === undefined || last === undefined || seasons.some((s, i) => i > 0 && s !== seasons[i - 1]! + 1)) return unknown(BASELINE_DIAGNOSTICS.TERM);
  const rookie = c.type === 'ROOKIE_SCALE';
  let term: number[], originalExecutedOn: string, latestExtension: null | { executedOn: string; termSeasons: number[] } = null;
  let optionResolution: CbaEvidencePayloads['CONTRACT_HISTORY']['optionResolution'] = { kind: 'NO_OPTION' };
  const convention: number[] = [];
  const termYears: EvidenceContractYear[] = live.map(y => ({ season: y.season, baseSalary: y.base_salary, capHit: y.cap_hit, taxHit: y.tax_hit, guaranteeType: y.guarantee_type, guaranteeAmount: y.guarantee_amount,
    optionType: y.option_type, optionExercised: y.option_exercised === null ? null : Boolean(y.option_exercised), likelyBonus: y.likely_bonus, unlikelyBonus: y.unlikely_bonus }));
  if (rookie) {
    term = range(input.season - yos, input.season - yos + 3);
    // Retained rows must be an exact suffix of the four-season rookie term; never normalize extra years.
    if (yos < 0 || yos > 3 || seasons.some(s => !term.includes(s)) || last !== term[3]) return unknown(BASELINE_DIAGNOSTICS.ROOKIE_TERM);
    originalExecutedOn = `${term[0]}-07-01`;
    let pending = false;
    for (const y of termYears) {
      const ordinal = y.season - term[0]!, row = live.find(r => r.season === y.season)!;
      if (ordinal < 2) { if (y.optionType !== 'NONE' || y.optionExercised !== null) return unknown(BASELINE_DIAGNOSTICS.ROOKIE_OPTION); continue; }
      if (y.optionExercised === false) return unknown(BASELINE_DIAGNOSTICS.ROOKIE_DECLINED);
      if (y.optionExercised === true) { if (y.optionType !== 'ROOKIE_TEAM_OPTION') return unknown(BASELINE_DIAGNOSTICS.ROOKIE_OPTION); continue; }
      const deadline: string = row.option_deadline ?? buildLeagueCalendar(y.season - 1).keyDates.rookieOptionDeadline;
      // U5: a current/elapsed option year still on the books was exercised. U13: an option whose deadline predates the
      // save is treated as EXERCISED in this labelled baseline. Later deadlines stay pending (truthfully ineligible).
      if (y.season <= input.season ? (y.optionType === 'NONE' || y.optionType === 'ROOKIE_TEAM_OPTION') : y.optionType === 'ROOKIE_TEAM_OPTION' && deadline < input.startDate) {
        y.optionType = 'ROOKIE_TEAM_OPTION'; y.optionExercised = true; convention.push(y.season);
      } else if (y.optionType === 'ROOKIE_TEAM_OPTION') pending = true;
      else return unknown(BASELINE_DIAGNOSTICS.ROOKIE_OPTION);
    }
    const y4 = termYears.find(y => y.season === term[3]);
    optionResolution = !pending && y4?.optionExercised === true
      ? { kind: 'EXERCISED', season: term[3]!, decidedAt: input.at, ref: `${IMPORT_BASELINE_MODEL} U5/U13 convention: fourth-year rookie option treated as exercised; actual decision instant unsourced (recorded at save start)` }
      : { kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' };
  } else {
    if (termYears.some(y => y.optionType !== 'NONE' || y.optionExercised !== null)) return unknown(BASELINE_DIAGNOSTICS.VETERAN_OPTION);
    // Conservative labelled surrogate: term = cap year of the imported most-recent signing/extension date (or the
    // labelled July-1 fallback) through the last retained season. Never backdated or clamped to unlock eligibility.
    originalExecutedOn = c.signed_date;
    const start = capYear(originalExecutedOn);
    if (originalExecutedOn > input.startDate || start > first) return unknown(BASELINE_DIAGNOSTICS.TERM);
    term = range(start, last);
    if (term.length > 10) return unknown(BASELINE_DIAGNOSTICS.TERM);
    if (c.type === 'VETERAN_EXTENSION') latestExtension = { executedOn: originalExecutedOn, termSeasons: term };
  }
  const firstContractSeason = input.season - yos, completionBird = term.length >= 3 ? 'FULL_BIRD' as const : 'NOT_FULL_BIRD' as const;
  // U14: only rookie-scale / ROOKIE_EXCEPTION / FULL_BIRD tenure establishes the first-contract-team convention.
  // P10-6: a sourced draft team other than the current team breaks that convention for non-rookie deals
  // (traded or draft-night-traded player): the move is not sourced, so DV history stays UNSOURCED.
  const otherDraftTeam = c.player_draft_team_id != null && c.player_draft_team_id !== c.team_id;
  const dvTeamHistory = rookie || (!otherDraftTeam && (c.mechanism === 'ROOKIE_EXCEPTION' || c.mechanism === 'FULL_BIRD')) ? 'SOURCED_CONVENTION' as const : 'UNSOURCED' as const;
  const history: CbaEvidencePayloads['CONTRACT_HISTORY'] = { playerId: c.player_id, teamId: c.team_id, originalExecutedOn, originalTermSeasons: term, latestExtension, latestRenegotiation: null, etoExercised: false, optionResolution,
    firstContractTeamId: c.team_id, firstContractSeason, movements: [], completionBird, isCurrentUnterminatedContract: true, priorSeasonOpeners: [],
    coverage: { firstSeason: Math.min(firstContractSeason, term[0]!), through: input.at, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true },
    termYears, provenance: { ...IMPORT_BASELINE_PROVENANCE },
    baseline: { model: IMPORT_BASELINE_MODEL, firstSourcedSeason: first, elapsedTermYears: 'UNSOURCED', executionDateBasis: input.dated ? 'IMPORTED_MOST_RECENT_DATE' : 'GAME_FALLBACK_JULY_1', originalTermBasis: 'GAME_IMPORTED_CURRENT_TERM_V1', dvTeamHistory, conventionExercisedOptionSeasons: convention } };
  // Start-year service is never forecast here (null): no calendar arithmetic establishes future credit (U2 rollover does).
  const service: CbaEvidencePayloads['SERVICE_HISTORY'] = { playerId: c.player_id, yosAtSigning: yos, yosAtExtensionStart: null, completionBird, firstSeason: firstContractSeason, through: input.at,
    creditPolicyRef: `${IMPORT_BASELINE_MODEL}: saved player.yos at save start (U2 game counter, pre-rollover); no future service asserted`, provenance: { ...IMPORT_BASELINE_PROVENANCE } };
  return { status: 'KNOWN', history, service };
}

/** Internal labelled U5/U12 baseline writer. Explicit internal calls may target fictional fixtures; automatic seeding
 * uses the verified League profile wrapper below. Never overwrites any existing (e.g. trusted) history/service identity. */
export function seedImportBaselineEligibilityInTransaction(save: SaveHandle, input: { startDate: string; season: number; importedSignedDateContractIds: ReadonlySet<string> }): { known: number; unknown: number } {
  requireTransaction('Import baseline seeding')(save);
  const at = extensionClock(input.startDate).evidenceAsOf;
  const contracts = save.sqlite.prepare(`SELECT c.*, p.yos AS player_yos, p.draft_team_id AS player_draft_team_id FROM contract c JOIN player p ON p.person_id=c.player_id
    WHERE c.terminated_date IS NULL AND c.type IN (${SUPPORTED.map(() => '?').join(',')}) ORDER BY c.id`).all(...SUPPORTED) as Raw[];
  let known = 0, unknown = 0;
  for (const c of contracts) {
    const ours = KINDS.map(k => baselineId(k, c.id));
    const foreign = (save.sqlite.prepare("SELECT id FROM cba_evidence WHERE kind IN ('CONTRACT_HISTORY','SERVICE_HISTORY') AND subject_id=? AND contract_id=? AND season IS NULL").all(c.player_id, c.id) as { id: string }[]).some(r => !ours.includes(r.id));
    if (foreign) continue;
    const live = save.sqlite.prepare('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season').all(c.id) as Raw[];
    let d = derive(c, live, Number(c.player_yos), { startDate: input.startDate, season: input.season, at, dated: input.importedSignedDateContractIds.has(c.id) });
    const digest = producerAssertionDigest(save, c.id);
    let rows: Row[] = d.status === 'KNOWN' ? KINDS.map(kind => receiptRow(kind, { id: baselineId(kind, c.id), contractId: c.id, playerId: c.player_id, at, event: 'IMPORT_BASELINE', eventId: `import-baseline:${c.id}`, assertionDigest: digest, payload: kind === 'CONTRACT_HISTORY' ? (d as any).history : (d as any).service, supersedesId: null })) : [];
    if (d.status === 'KNOWN') {
      // A structurally unusable imported row becomes an explicit diagnostic, never an aborted league seed.
      try { for (const r of rows) if (!save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, r.id)).get()) checkExtensionEvidenceIdentityAndCoverage(save, r); }
      catch (error) { d = { status: 'UNKNOWN', reason: `${BASELINE_DIAGNOSTICS.INVALID}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 512) }; }
    }
    if (d.status === 'UNKNOWN') rows = KINDS.map(kind => diagnosticRow(kind, c.id, c.player_id, at, (d as { reason: string }).reason));
    let inserted = false;
    for (const r of rows) inserted = put(save, r) || inserted;
    if (inserted) d.status === 'KNOWN' ? known++ : unknown++;
  }
  return { known, unknown };
}

/** seedSave hook: same verified League import profile as the approved 1C5a award import; fictional leagues are untouched. */
export function seedImportBaselineForLeagueInTransaction(save: SaveHandle, league: LeagueFile, startDate: string): void {
  requireTransaction('Import baseline seeding')(save);
  if (!isVerifiedNbaImportProfile(league)) return;
  seedImportBaselineEligibilityInTransaction(save, { startDate, season: league.meta.season, importedSignedDateContractIds: new Set(league.contracts.filter(c => c.signedDate).map(c => c.contract.id)) });
}

function checkpointExists(save: SaveHandle, contractId: string): boolean {
  const raw = save.sqlite.prepare("SELECT json_extract(settings,'$.extensionContinuityV1.checkpoints') v FROM save_meta WHERE id='save'").get() as { v: string | null } | undefined;
  if (!raw?.v) return false;
  try { const v = JSON.parse(raw.v); return !v || typeof v !== 'object' || Object.hasOwn(v, contractId); } catch { return true; }
}
const evidence = (save: SaveHandle, id: string) => save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, id)).get();

export type ProducerProjection =
  | { status: 'NOT_PRODUCER' }
  | { status: 'STALE'; reason: string }
  | { status: 'KNOWN'; history: { ref: string; value: CbaEvidencePayloads['CONTRACT_HISTORY'] }; service: { ref: string; value: CbaEvidencePayloads['SERVICE_HISTORY'] }; model: ProducerModel; label: string; projected: boolean };
/**
 * Pure read (no write, no RNG, no repair). Projects a genuine allow-listed producer head pair through `asOf` only while
 * the saved facts it asserted are unchanged. Arbitrary trusted/simulation heads are NOT_PRODUCER (ordinary rules apply).
 * A registered continuity checkpoint is never bypassed: with one, only its exact-noon head is usable, unprojected.
 */
export function projectProducerHistoryAt(save: SaveHandle, contractId: string, asOf: string): ProducerProjection {
  const c = save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(contractId) as { player_id: string } | undefined;
  if (!c) return { status: 'NOT_PRODUCER' };
  const id = { subjectId: c.player_id, contractId, season: null };
  const h = readEffectiveExtensionEvidence(save, { ...id, kind: 'CONTRACT_HISTORY' }, asOf), s = readEffectiveExtensionEvidence(save, { ...id, kind: 'SERVICE_HISTORY' }, asOf);
  const hRow = h.ref ? evidence(save, h.ref) : undefined, sRow = s.ref ? evidence(save, s.ref) : undefined;
  const hr = hRow ? parseProducerReceipt(hRow) : null, sr = sRow ? parseProducerReceipt(sRow) : null;
  if (!hr && !sr) return { status: 'NOT_PRODUCER' };
  const stale = (why: string) => ({ status: 'STALE' as const, reason: `EXTENSION_HISTORY_STALE: ${why}` });
  const reached = save.sqlite.prepare("SELECT save_meta.current_date FROM save_meta WHERE id='save'").get() as { current_date: string } | undefined;
  if (!Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString() !== asOf || !reached || asOf > extensionClock(reached.current_date).evidenceAsOf)
    return stale('requested instant exceeds the reached save noon or is not canonical');
  if (!hr || !sr || h.status !== 'KNOWN' || s.status !== 'KNOWN' || hr.eventId !== sr.eventId || hr.at !== sr.at) return stale('producer history and service heads are not one verified pair');
  if (hr.at > asOf) return stale('producer revision is later than the requested instant');
  const digest = producerAssertionDigest(save, contractId);
  if (hr.assertionDigest !== digest || sr.assertionDigest !== digest) return stale('saved contract, roster or service facts changed after the producer revision and no producer recorded the change');
  const authority = producerAuthority(save, hRow!);
  if (!authority || !producerAuthority(save, sRow!) || hr.model !== sr.model) return stale('producer authority chain could not be verified');
  const projected = hr.at !== asOf;
  if (projected && checkpointExists(save, contractId)) return stale('a continuity checkpoint governs this contract; projection never bypasses it');
  return { status: 'KNOWN', model: hr.model, label: LABELS[hr.model], projected,
    history: { ref: h.ref!, value: { ...h.value, coverage: { ...h.value.coverage, through: asOf } } },
    service: { ref: s.ref!, value: { ...s.value, through: asOf } } };
}

/**
 * POST-only materialization (caller's write transaction; never GET/preview/CPU inspection): when no checkpoint exists and
 * the verified producer pair projects to this exact noon, write a CONTINUITY_REFRESH revision pair effective at the noon,
 * superseding the heads, so registration and the offer's evidence cite real immutable revisions. Idempotent per noon.
 */
export function refreshProducerHeadsInTransaction(save: SaveHandle, contractId: string, clock: Clock): { refreshed: boolean } {
  requireTransaction('Producer refresh')(save);
  if (!clock || canonical(clock) !== canonical(extensionClock(clock.executedOnET))) throw new Error('Explicit canonical extension clock required');
  if (checkpointExists(save, contractId)) return { refreshed: false };
  const at = clock.evidenceAsOf, p = projectProducerHistoryAt(save, contractId, at);
  if (p.status !== 'KNOWN' || !p.projected) return { refreshed: false };
  const digest = producerAssertionDigest(save, contractId), c = save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(contractId) as { player_id: string };
  for (const [kind, head] of [['CONTRACT_HISTORY', p.history], ['SERVICE_HISTORY', p.service]] as const)
    put(save, receiptRow(kind, { id: refreshId(kind, contractId, at), contractId, playerId: c.player_id, at, event: 'CONTINUITY_REFRESH', eventId: `refresh:${contractId}:${at}`, assertionDigest: digest, payload: head.value, supersedesId: head.ref, model: p.model }));
  return { refreshed: true };
}

/** Exposed provenance for read DTOs: the verified producer model/label of a head, or null for ordinary evidence. */
export function producerProvenanceOf(save: SaveHandle, historyRef: string | undefined): { model: ProducerModel; label: string } | null {
  const row = historyRef ? evidence(save, historyRef) : undefined;
  const authority = row ? producerAuthority(save, row) : null;
  return authority ? { model: authority.model, label: LABELS[authority.model] } : null;
}

export type NativeHeads = { history: { ref: string; value: CbaEvidencePayloads['CONTRACT_HISTORY'] }; service: { ref: string; value: CbaEvidencePayloads['SERVICE_HISTORY'] } };
/**
 * 1C5b2: capture a contract's verified producer pair at the event noon BEFORE the event mutates saved state (afterwards the
 * assertion digest no longer matches). Null when there is no usable producer pair: the event then records nothing and the
 * contract stays unavailable (never inferred).
 */
export function captureProducerHeads(save: SaveHandle, contractId: string, eventDate: string): NativeHeads | null {
  const p = projectProducerHistoryAt(save, contractId, extensionClock(eventDate).evidenceAsOf);
  return p.status === 'KNOWN' ? { history: p.history, service: p.service } : null;
}
const nativeId = (kind: Kind, contractId: string, event: string, eventId: string) => `hist:v1:${kind}:${contractId}:native:${event}:${eventId}`;

/**
 * 1C5b2: an explicit UNKNOWN pair at the event noon (unsupported or unsourced input); never eligibility. Idempotent.
 * With `predecessor` it supersedes that verified pair (an event that ends the native lineage), otherwise it is a root.
 */
export function writeNativeDiagnosticPairInTransaction(save: SaveHandle, input: { contractId: string; event: string; eventId: string; eventDate: string; reason: string; predecessor?: NativeHeads | null }): void {
  requireTransaction('Native history diagnostic')(save);
  const c = save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(input.contractId) as { player_id: string } | undefined;
  if (!c) throw new Error(`Native history for unknown contract ${input.contractId}`);
  const at = extensionClock(input.eventDate).evidenceAsOf;
  for (const kind of KINDS) {
    const receipt = { version: 1, model: NATIVE_MODEL, label: NATIVE_LABEL, event: `${input.event}_DIAGNOSTIC`, eventId: input.eventId, at, kind, contractId: input.contractId, playerId: c.player_id, reason: input.reason };
    put(save, { id: nativeId(kind, input.contractId, input.event, input.eventId), kind, subjectId: c.player_id, contractId: input.contractId, season: null, status: 'UNKNOWN', payloadVersion: 1, payload: null, reason: input.reason,
      sourceKind: 'SIMULATION', sourceRef: `${NATIVE_MODEL}:${canonical(receipt)}`, sourceDigest: sha(receipt), recordedAt: at, effectiveAt: at,
      supersedesId: input.predecessor ? (kind === 'CONTRACT_HISTORY' ? input.predecessor.history.ref : input.predecessor.service.ref) : null });
  }
}

/**
 * 1C5b2 native writer (caller's transaction; call AFTER every saved mutation of the event). Writes one paired
 * CONTRACT_HISTORY/SERVICE_HISTORY revision at the event noon. NATIVE_SIGNING is a root (no predecessor); every other
 * event supersedes the pair captured before the mutation. Equal replay is a no-op; unequal replay aborts the caller.
 */
export function writeNativeHistoryPairInTransaction(save: SaveHandle, input: {
  contractId: string; event: 'NATIVE_SIGNING' | NativeEvent; eventId: string; eventDate: string;
  history: CbaEvidencePayloads['CONTRACT_HISTORY']; service: CbaEvidencePayloads['SERVICE_HISTORY']; predecessor: NativeHeads | null;
}): { written: boolean } {
  requireTransaction('Native history production')(save);
  if ((input.event === 'NATIVE_SIGNING') !== (input.predecessor === null)) throw new Error('Native signing is the only predecessor-free native event');
  const c = save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(input.contractId) as { player_id: string } | undefined;
  if (!c) throw new Error(`Native history for unknown contract ${input.contractId}`);
  const at = extensionClock(input.eventDate).evidenceAsOf, digest = producerAssertionDigest(save, input.contractId);
  const reached = save.sqlite.prepare("SELECT save_meta.current_date d FROM save_meta WHERE id='save'").get() as { d: string } | undefined;
  if (!reached || at > extensionClock(reached.d).evidenceAsOf) throw new Error('Native history cannot be recorded after the reached save noon');
  let written = false;
  for (const kind of KINDS) {
    const payload = kind === 'CONTRACT_HISTORY' ? { ...input.history, coverage: { ...input.history.coverage, through: at } } : { ...input.service, through: at };
    const prior = input.predecessor ? (kind === 'CONTRACT_HISTORY' ? input.predecessor.history.ref : input.predecessor.service.ref) : null;
    const row = receiptRow(kind, { id: nativeId(kind, input.contractId, input.event, input.eventId), contractId: input.contractId, playerId: c.player_id, at, event: input.event, eventId: `${input.event}:${input.eventId}`, assertionDigest: digest, payload, supersedesId: prior, model: NATIVE_MODEL });
    if (!parseProducerReceipt(row) || !producerAuthority(save, row)) throw new Error(`Native ${input.event} revision for ${input.contractId} is not a permitted producer transition`);
    written = put(save, row) || written;
  }
  return { written };
}
