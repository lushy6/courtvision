import { createHash } from 'node:crypto';
import { cbaEvidence, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';

/**
 * 1C5b1 producer authority (internal; no route). A CONTRACT_HISTORY / SERVICE_HISTORY revision may use the narrow
 * labelled import-baseline accommodations ONLY when its immutable source row carries a canonical producer receipt
 * (sourceRef = `<MODEL>:` + canonical(receipt), sourceDigest = sha256 of that canonical receipt) whose model is
 * allow-listed and whose payload binding digest matches, or when it is an existing daily continuity revision that
 * changes nothing but the coverage instant of such a row. Payload metadata alone never grants authority; TRUSTED_IMPORT
 * and generic SIMULATION rows carrying a copied marker are refused. Verification proves consistency with this game's
 * own producer, never official historical truth.
 */
export const IMPORT_BASELINE_MODEL = 'GAME_IMPORT_BASELINE_ELIGIBILITY_V1' as const;
export const IMPORT_BASELINE_LABEL = 'SECONDARY_USER_APPROVED / GAME_CONVENTION (U5/U12/U13/U14 GAME_IMPORT_BASELINE_ELIGIBILITY_V1): derived from the imported contract, YOS and current-team tenure; elapsed-season salaries unsourced; not official source history';
export const IMPORT_BASELINE_PROVENANCE = Object.freeze({ model: IMPORT_BASELINE_MODEL, classification: 'SECONDARY_USER_APPROVED', convention: 'GAME_CONVENTION', label: IMPORT_BASELINE_LABEL } as const);
/**
 * 1C5b2 native producer: this save's own signing/option/trade/rollover writers, recorded at the event inside the event's
 * transaction. A native revision of an imported-baseline lineage keeps the baseline's provenance and marker (its
 * unsourced elapsed history is inherited, never relabelled native truth); only its receipt carries native event authority.
 */
export const NATIVE_MODEL = 'GAME_NATIVE_CONTRACT_HISTORY_V1' as const;
export const NATIVE_LABEL = "GAME_SIMULATION (GAME_NATIVE_CONTRACT_HISTORY_V1): recorded by this save's own signing, option, trade and rollover writers at the event; not official source history";
export const NATIVE_PROVENANCE = Object.freeze({ model: NATIVE_MODEL, classification: 'GAME_SIMULATION', convention: 'GAME_CONVENTION', label: NATIVE_LABEL } as const);
export type ProducerModel = typeof IMPORT_BASELINE_MODEL | typeof NATIVE_MODEL;
/** Explicit allow-list: model -> label and permitted events. Nothing else is producer authority. */
const MODELS: Readonly<Record<ProducerModel, { label: string; events: readonly string[] }>> = {
  [IMPORT_BASELINE_MODEL]: { label: IMPORT_BASELINE_LABEL, events: ['IMPORT_BASELINE', 'CONTINUITY_REFRESH'] },
  [NATIVE_MODEL]: { label: NATIVE_LABEL, events: ['NATIVE_SIGNING', 'NATIVE_OPTION', 'NATIVE_TRADE', 'NATIVE_SERVICE', 'CONTINUITY_REFRESH'] },
};
const EVENTS = ['IMPORT_BASELINE', 'NATIVE_SIGNING', 'NATIVE_OPTION', 'NATIVE_TRADE', 'NATIVE_SERVICE', 'CONTINUITY_REFRESH'] as const;
const ROOTS: readonly string[] = ['IMPORT_BASELINE', 'NATIVE_SIGNING'];
export type NativeEvent = 'NATIVE_OPTION' | 'NATIVE_TRADE' | 'NATIVE_SERVICE';
const CONTINUITY_PREFIX = 'extension-continuity:v1:';
const MAX_CHAIN = 20_000;

export type ProducerEvent = typeof EVENTS[number];
export interface ProducerReceipt {
  version: 1; model: ProducerModel; label: string; event: ProducerEvent; eventId: string; at: string;
  kind: 'CONTRACT_HISTORY' | 'SERVICE_HISTORY'; contractId: string; playerId: string; assertionDigest: string; payloadDigest: string;
}
type Row = Record<string, any>;

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical((value as Row)[k])).join(',') + '}';
  return JSON.stringify(value);
}
export const sha = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const hex = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const isInstant = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

/** Payload content apart from the projectable coverage instant. */
export function payloadBindingDigest(kind: string, payload: unknown): string {
  const p = (payload ?? {}) as Row;
  if (kind === 'CONTRACT_HISTORY') { const { coverage, ...rest } = p; const { through: _t, ...cov } = (coverage ?? {}) as Row; return sha({ ...rest, coverage: cov }); }
  const { through: _t, ...rest } = p; return sha(rest);
}
export function producerSourceRef(receipt: ProducerReceipt): string { return `${receipt.model}:${canonical(receipt)}`; }

/** Strict parse of a row's own producer receipt; null when the row is not an authentic producer revision. */
export function parseProducerReceipt(row: Row): ProducerReceipt | null {
  try {
    if (!row || row.sourceKind !== 'SIMULATION' || typeof row.sourceRef !== 'string' || row.status !== 'KNOWN') return null;
    const model = (Object.keys(MODELS) as ProducerModel[]).find(m => row.sourceRef.startsWith(`${m}:`));
    if (!model) return null;
    const spec = MODELS[model];
    const text = row.sourceRef.slice(model.length + 1), receipt = JSON.parse(text) as ProducerReceipt;
    const keys = ['version', 'model', 'label', 'event', 'eventId', 'at', 'kind', 'contractId', 'playerId', 'assertionDigest', 'payloadDigest'];
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).sort().join('|') !== [...keys].sort().join('|')) return null;
    if (canonical(receipt) !== text || sha(receipt) !== row.sourceDigest) return null;
    if (receipt.version !== 1 || receipt.model !== model || receipt.label !== spec.label || !spec.events.includes(receipt.event) || typeof receipt.eventId !== 'string' || !receipt.eventId || receipt.eventId.length > 256) return null;
    if (!isInstant(receipt.at) || receipt.at !== row.effectiveAt || receipt.at !== row.recordedAt || receipt.kind !== row.kind || receipt.contractId !== row.contractId || receipt.playerId !== row.subjectId || row.season !== null) return null;
    if (!hex(receipt.assertionDigest) || !hex(receipt.payloadDigest) || receipt.payloadDigest !== payloadBindingDigest(row.kind, row.payload)) return null;
    const p = row.payload as Row;
    const inherited = canonical(p?.provenance) === canonical(IMPORT_BASELINE_PROVENANCE), native = canonical(p?.provenance) === canonical(NATIVE_PROVENANCE);
    if (model === IMPORT_BASELINE_MODEL ? !inherited : !(inherited || native)) return null;
    // Contract history: imported lineage <=> baseline marker. Native roots are complete native terms (no marker).
    if (row.kind === 'CONTRACT_HISTORY' && (inherited ? p.baseline?.model !== IMPORT_BASELINE_MODEL : Object.hasOwn(p, 'baseline'))) return null;
    if (receipt.event === 'NATIVE_SIGNING' && !native) return null;
    if (ROOTS.includes(receipt.event) ? row.supersedesId !== null : !row.supersedesId) return null;
    return receipt;
  } catch { return null; }
}

function evidenceRow(save: SaveHandle, id: string): Row | undefined { return save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, id)).get() as Row | undefined; }

/**
 * Producer authority for a (persisted or candidate) row: its own receipt, or a chain of daily continuity revisions that
 * only advance `through` back to an authentic producer receipt. Refresh receipts must themselves descend from an
 * authentic producer predecessor with identical payload binding.
 */
export function producerAuthority(save: SaveHandle, row: Row): { model: ProducerModel; receipt: ProducerReceipt; head: ProducerReceipt | null } | null {
  let current: Row | undefined = row, own: ProducerReceipt | null = null;
  for (let i = 0; i < MAX_CHAIN && current; i++) {
    const receipt = parseProducerReceipt(current);
    if (receipt) {
      if (i === 0) own = receipt;
      if (ROOTS.includes(receipt.event)) return { model: (own ?? receipt).model, receipt, head: own };
      const prior = evidenceRow(save, current.supersedesId);
      const priorReceipt = prior ? parseProducerReceipt(prior) : null;
      if (!prior || !priorReceipt || prior.kind !== current.kind || prior.subjectId !== current.subjectId || prior.contractId !== current.contractId || canonical(prior.payload?.provenance) !== canonical(current.payload?.provenance)) return null;
      if (receipt.event === 'CONTINUITY_REFRESH') {
        if (priorReceipt.payloadDigest !== receipt.payloadDigest || !(prior.effectiveAt < current.effectiveAt)) return null;
      } else if (!(prior.effectiveAt <= current.effectiveAt) || !nativeTransitionAllowed(current.kind, receipt.event as NativeEvent, prior.payload, current.payload)) return null;
      current = prior; continue;
    }
    if (current.sourceKind !== 'SIMULATION' || typeof current.sourceRef !== 'string' || !current.sourceRef.startsWith(CONTINUITY_PREFIX) || !current.supersedesId || current.status !== 'KNOWN') return null;
    const prior = evidenceRow(save, current.supersedesId);
    if (!prior || prior.kind !== current.kind || prior.subjectId !== current.subjectId || prior.contractId !== current.contractId || prior.status !== 'KNOWN' || payloadBindingDigest(prior.kind, prior.payload) !== payloadBindingDigest(current.kind, current.payload)) return null;
    current = prior;
  }
  return null;
}

const same = (a: Row, b: Row, keys: string[]) => keys.every(k => canonical(a?.[k]) === canonical(b?.[k]));
/**
 * The only payload changes a native event may make to its predecessor (same contract identity). Lineage facts (original
 * execution/term, first-contract team/season, baseline marker, provenance) are immutable; movements only append; a service
 * event changes only its credit record. The counterpart kind an event does not touch carries forward unchanged.
 */
export function nativeTransitionAllowed(kind: string, event: NativeEvent, prior: Row, next: Row): boolean {
  if (!prior || !next) return false;
  if (kind === 'SERVICE_HISTORY') {
    if (event !== 'NATIVE_SERVICE') return payloadBindingDigest(kind, prior) === payloadBindingDigest(kind, next);
    // Rollover re-certifies the pair after the actual U2 increment: only the credit record changes. Start-year service
    // stays as it was (a pre-start yosAtExtensionStart would be a forecast, which settlement refuses as credit).
    return same(prior, next, ['playerId', 'yosAtSigning', 'yosAtExtensionStart', 'completionBird', 'firstSeason', 'provenance'])
      && typeof next.creditPolicyRef === 'string' && next.creditPolicyRef !== prior.creditPolicyRef;
  }
  if (kind !== 'CONTRACT_HISTORY') return false;
  const fixed = ['playerId', 'originalExecutedOn', 'originalTermSeasons', 'latestExtension', 'latestRenegotiation', 'etoExercised', 'firstContractTeamId', 'firstContractSeason', 'completionBird', 'isCurrentUnterminatedContract', 'priorSeasonOpeners', 'provenance', 'baseline'];
  const { through: _a, ...pc } = prior.coverage ?? {}, { through: _b, ...nc } = next.coverage ?? {};
  if (!same(prior, next, fixed) || canonical(pc) !== canonical(nc)) return false;
  const pm: Row[] = prior.movements ?? [], nm: Row[] = next.movements ?? [];
  if (canonical(nm.slice(0, pm.length)) !== canonical(pm)) return false;
  if (event === 'NATIVE_TRADE') {
    const m = nm[pm.length];
    return nm.length === pm.length + 1 && m?.kind === 'TRADE' && m.fromTeamId === prior.teamId && m.toTeamId === next.teamId && prior.teamId !== next.teamId
      && same(prior, next, ['termYears', 'optionResolution']);
  }
  if (nm.length !== pm.length || prior.teamId !== next.teamId) return false;
  if (event === 'NATIVE_SERVICE') return same(prior, next, ['termYears', 'optionResolution']);
  // NATIVE_OPTION: exactly one pending option year's outcome (null -> boolean) plus the resolution may change.
  const py: Row[] = prior.termYears ?? [], ny: Row[] = next.termYears ?? [];
  if (py.length !== ny.length) return false;
  let changed = 0;
  for (let i = 0; i < py.length; i++) {
    const { optionExercised: a, ...pr } = py[i]!, { optionExercised: b, ...nr } = ny[i]!;
    if (canonical(pr) !== canonical(nr)) return false;
    if (a !== b) { if (a !== null || typeof b !== 'boolean' || pr.optionType === 'NONE') return false; changed++; }
  }
  return changed === 1;
}

/** Digest of exactly the saved facts a producer revision asserts (contract identity/terms/termination/special flags,
 * every saved salary row incl. options and reimbursement, roster identity, YOS/Bird/retirement, the player's other
 * contracts and accepted extensions). Targeted reads only; never a whole-save fingerprint. */
export function producerAssertionDigest(save: SaveHandle, contractId: string): string {
  const one = (sql: string, ...a: unknown[]) => save.sqlite.prepare(sql).get(...a) ?? null;
  const all = (sql: string, ...a: unknown[]) => save.sqlite.prepare(sql).all(...a);
  const contract = one('SELECT * FROM contract WHERE id=?', contractId) as Row | null;
  if (!contract) return sha({ version: 1, missingContract: contractId });
  return sha({ version: 1, contract,
    years: all('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season,id', contractId),
    roster: all('SELECT id,team_id,slot_type FROM roster_slot WHERE player_id=? ORDER BY id', contract.player_id),
    player: one('SELECT yos,bird_clock,retired_season FROM player WHERE person_id=?', contract.player_id),
    otherContracts: all('SELECT id,team_id,type,terminated_date FROM contract WHERE player_id=? AND id<>? ORDER BY id', contract.player_id, contractId),
    accepted: all('SELECT e.id,e.contract_id,e.first_season,e.resolution_state FROM contract_extension e JOIN contract c ON c.id=e.contract_id WHERE c.player_id=? ORDER BY e.id', contract.player_id) });
}

/** Full original/latest term; the baseline's sourced suffix starts at firstSourcedSeason. */
export function sourcedTermSeasons(p: { originalTermSeasons: number[]; latestExtension: null | { termSeasons: number[] }; baseline?: { firstSourcedSeason: number } }): number[] {
  const term = p.latestExtension?.termSeasons ?? p.originalTermSeasons;
  return p.baseline ? term.filter(s => s >= p.baseline!.firstSourcedSeason) : [...term];
}

/**
 * Saved row equals sourced evidence year. The only tolerated divergence: a verified baseline's U5/U13 convention season,
 * whose saved rookie option outcome is unrecorded (NULL; current-season import type NONE) while the labelled baseline
 * treats it as an exercised ROOKIE_TEAM_OPTION. Every dollar/guarantee/bonus field must still match exactly.
 */
export function liveYearMatchesSourced(live: Row, sourced: EvidenceContractYear | undefined, conventionSeasons: readonly number[] = []): boolean {
  if (!sourced || live.is_reimbursed_min === 1 || live.is_reimbursed_min === true) return false;
  const money = sourced.baseSalary === live.base_salary && sourced.capHit === live.cap_hit && sourced.taxHit === live.tax_hit && sourced.guaranteeType === live.guarantee_type && sourced.guaranteeAmount === live.guarantee_amount && sourced.likelyBonus === live.likely_bonus && sourced.unlikelyBonus === live.unlikely_bonus;
  if (!money) return false;
  const exercised = live.option_exercised === null ? null : Boolean(live.option_exercised);
  if (conventionSeasons.includes(sourced.season))
    return sourced.optionType === 'ROOKIE_TEAM_OPTION' && sourced.optionExercised === true && exercised === null && (live.option_type === 'NONE' || live.option_type === 'ROOKIE_TEAM_OPTION');
  return sourced.optionType === live.option_type && sourced.optionExercised === exercised;
}
