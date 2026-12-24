import { cbaEvidence, type CbaEvidencePayloads, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { rolloverServicePopulation, rolloverYosFor } from '../offseason/simulatedYos.js';
import { extensionClock } from './extensionClock.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { NATIVE_MODEL, NATIVE_PROVENANCE, canonical, producerAuthority } from './extensionProducerAuthority.js';
import { captureProducerHeads, writeNativeDiagnosticPairInTransaction, writeNativeHistoryPairInTransaction, type NativeHeads } from './extensionHistoryProducer.js';

/**
 * 1C5b2 native signing producer. Called by every supported signing writer AFTER its last saved mutation, inside its
 * transaction. Reads only saved rows: the complete in-save term, the saved YOS and (for a returning player) the
 * player's previous NATIVE contract history. Imported-lineage veterans stay UNKNOWN with an explicit diagnostic:
 * their first-contract/movement history was never sourced, and a new signing does not make it so.
 */
export const NATIVE_SIGNING_DIAGNOSTICS = {
  SPECIAL_TERMS: 'EXTENSION_NATIVE_SIGNING_SPECIAL_TERMS_UNSUPPORTED',
  TERM: 'EXTENSION_NATIVE_SIGNING_TERM_UNSUPPORTED',
  OPTION: 'EXTENSION_NATIVE_SIGNING_OPTION_UNSUPPORTED',
  PRIOR_HISTORY: 'EXTENSION_NATIVE_PRIOR_HISTORY_UNAVAILABLE',
  INVALID: 'EXTENSION_NATIVE_SIGNING_INVALID',
} as const;
const SUPPORTED = ['STANDARD', 'ROOKIE_SCALE'];
type Raw = Record<string, any>;
type History = CbaEvidencePayloads['CONTRACT_HISTORY'];
const capYear = (date: string) => Number(date.slice(0, 4)) - (date.slice(5, 7) < '07' ? 1 : 0);

/**
 * 1C5b2 trade producer. `capture` runs BEFORE the trade mutates anything (the pair must still match saved facts);
 * `record` runs after every saved effect of the trade. A moved contract without a verified pair, or whose pair is
 * governed by a continuity checkpoint, records nothing: its old head then reads stale, never resurrected.
 */
export function captureNativeTradeHeads(save: SaveHandle, moves: { contractId: string; from: string; to: string }[], date: string) {
  return moves.map(m => ({ ...m, heads: captureProducerHeads(save, m.contractId, date) }));
}
export function recordNativeTradeInTransaction(save: SaveHandle, captured: ReturnType<typeof captureNativeTradeHeads>, tradeId: string, date: string): number {
  let written = 0;
  for (const m of captured) {
    const h: NativeHeads | null = m.heads;
    if (!h || h.history.value.teamId !== m.from || m.from === m.to) continue;
    const at = extensionClock(date).evidenceAsOf;
    const history: History = { ...h.history.value, teamId: m.to, movements: [...h.history.value.movements, { at, season: capYear(date), fromTeamId: m.from, toTeamId: m.to, kind: 'TRADE' }] };
    writeNativeHistoryPairInTransaction(save, { contractId: m.contractId, event: 'NATIVE_TRADE', eventId: `${tradeId}:${m.contractId}`, eventDate: date, history, service: h.service.value, predecessor: h });
    written++;
  }
  return written;
}

/**
 * 1C5b2 rollover service producer. `captureRolloverServiceHeads` runs after the rollover's earlier transitions and BEFORE
 * annualDevelopment, recording each verified pair plus the U2 expectation from pre-increment state. `record...` runs after
 * annualDevelopment: a pair is re-certified only when the saved YOS equals that expectation exactly (never recomputed after
 * the increment, so U2 credit is counted once). Anything else records nothing and reads stale.
 */
export function captureRolloverServiceHeads(save: SaveHandle, endingSeason: number, date: string) {
  const population = rolloverServicePopulation(save, endingSeason);
  const ids = save.sqlite.prepare(`SELECT DISTINCT e.contract_id id FROM cba_evidence e JOIN contract c ON c.id=e.contract_id
    WHERE e.kind='CONTRACT_HISTORY' AND e.source_kind='SIMULATION' AND c.terminated_date IS NULL ORDER BY e.contract_id`).pluck().all() as string[];
  const out: { contractId: string; playerId: string; expectedYos: number; ref: string; heads: NativeHeads }[] = [];
  for (const contractId of ids) {
    const heads = captureProducerHeads(save, contractId, date);
    if (!heads) continue;
    const expected = rolloverYosFor(save, endingSeason, heads.history.value.playerId, population);
    const now = (save.sqlite.prepare('SELECT yos FROM player WHERE person_id=?').get(heads.history.value.playerId) as { yos: number }).yos;
    // Only an actual increment changes saved facts; an unchanged player's pair stays valid without a new revision.
    if (expected.ok && expected.yos !== now) out.push({ contractId, playerId: heads.history.value.playerId, expectedYos: expected.yos, ref: expected.ref, heads });
  }
  return out;
}
export function recordRolloverServiceInTransaction(save: SaveHandle, captured: ReturnType<typeof captureRolloverServiceHeads>, endingSeason: number, date: string): number {
  let written = 0;
  for (const m of captured) {
    const yos = (save.sqlite.prepare('SELECT yos FROM player WHERE person_id=?').get(m.playerId) as { yos: number } | undefined)?.yos;
    if (yos !== m.expectedYos) continue;
    const service = { ...m.heads.service.value, creditPolicyRef: `${NATIVE_MODEL}: actual rollover service credit ${m.ref} (saved player.yos after the ${endingSeason} rollover)` };
    writeNativeHistoryPairInTransaction(save, { contractId: m.contractId, event: 'NATIVE_SERVICE', eventId: `rollover-${endingSeason}:${m.contractId}`, eventDate: date, history: m.heads.history.value, service, predecessor: m.heads });
    written++;
  }
  return written;
}

/**
 * 1C5b2 option producer. `heads` is captured before the option CAS; this runs after it. An exercised year becomes a
 * NATIVE_OPTION revision (the fourth-year exercise resolves the option; a third-year exercise stays pending). A real
 * decline or lapse is an explicit UNKNOWN diagnostic: it is not DECLINED_WITH_EXTENSION and grants nothing.
 */
export function recordNativeOptionInTransaction(save: SaveHandle, input: { contractId: string; season: number; exercised: boolean; decidedBy: string; date: string; heads: NativeHeads | null }): 'KNOWN' | 'UNKNOWN' | 'NONE' {
  const h = input.heads;
  if (!h) return 'NONE';
  const eventId = `${input.contractId}:${input.season}`;
  if (!input.exercised) {
    writeNativeDiagnosticPairInTransaction(save, { contractId: input.contractId, event: 'NATIVE_OPTION', eventId, eventDate: input.date,
      reason: `EXTENSION_NATIVE_OPTION_NOT_EXERCISED: the ${input.season} option was ${input.decidedBy === 'LAPSE' ? 'not exercised by its deadline' : 'declined'} (${input.decidedBy}); a standalone decline is not an extension event`, predecessor: h });
    return 'UNKNOWN';
  }
  const at = extensionClock(input.date).evidenceAsOf;
  const termYears = h.history.value.termYears.map(y => y.season === input.season ? { ...y, optionExercised: true } : y);
  const pending = termYears.some(y => y.optionType !== 'NONE' && y.optionExercised === null);
  const history: History = { ...h.history.value, termYears, optionResolution: pending ? h.history.value.optionResolution
    : { kind: 'EXERCISED', season: input.season, decidedAt: at, ref: `${NATIVE_MODEL}: ${input.decidedBy} exercised the ${input.season} option on ${input.date}` } };
  writeNativeHistoryPairInTransaction(save, { contractId: input.contractId, event: 'NATIVE_OPTION', eventId, eventDate: input.date, history, service: h.service.value, predecessor: h });
  return 'KNOWN';
}

export type NativeSigningOutcome = { status: 'OUT_OF_SCOPE' } | { status: 'KNOWN' } | { status: 'UNKNOWN'; reason: string };

export function produceNativeSigningInTransaction(save: SaveHandle, contractId: string, date: string): NativeSigningOutcome {
  const c = save.sqlite.prepare('SELECT * FROM contract WHERE id=?').get(contractId) as Raw | undefined;
  if (!c) throw new Error(`Native signing history for unknown contract ${contractId}`);
  if (!SUPPORTED.includes(c.type)) return { status: 'OUT_OF_SCOPE' };
  const eventId = `sign-${contractId}`;
  const diagnose = (reason: string): NativeSigningOutcome => {
    writeNativeDiagnosticPairInTransaction(save, { contractId, event: 'NATIVE_SIGNING', eventId, eventDate: date, reason: reason.slice(0, 512) });
    return { status: 'UNKNOWN', reason };
  };
  if (c.is_designated || c.conditional_max_clause || c.over38_adjust || c.offer_sheet_arenas_averaging || c.signed_via_sign_and_trade || c.poison_pill_active) return diagnose(NATIVE_SIGNING_DIAGNOSTICS.SPECIAL_TERMS);
  const live = save.sqlite.prepare('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season').all(contractId) as Raw[];
  const term = live.map(y => Number(y.season));
  if (!term.length || term.length > 6 || term[0] !== c.start_season || term.some((s, i) => i > 0 && s !== term[i - 1]! + 1)) return diagnose(NATIVE_SIGNING_DIAGNOSTICS.TERM);
  const termYears = live.map(y => ({ season: y.season, baseSalary: y.base_salary, capHit: y.cap_hit, taxHit: y.tax_hit, guaranteeType: y.guarantee_type, guaranteeAmount: y.guarantee_amount,
    optionType: y.option_type, optionExercised: y.option_exercised === null ? null : Boolean(y.option_exercised), likelyBonus: y.likely_bonus, unlikelyBonus: y.unlikely_bonus }));
  // Only an untouched native rookie-scale third/fourth-year team option is representable (pending, still ineligible).
  const optioned = termYears.filter(y => y.optionType !== 'NONE');
  const rookieOptions = c.type === 'ROOKIE_SCALE' && term.length === 4 && optioned.every(y => y.optionType === 'ROOKIE_TEAM_OPTION' && y.optionExercised === null && y.season - term[0]! >= 2);
  if (optioned.length && !rookieOptions) return diagnose(NATIVE_SIGNING_DIAGNOSTICS.OPTION);
  const yos = Number((save.sqlite.prepare('SELECT yos FROM player WHERE person_id=?').get(c.player_id) as Raw).yos);
  const others = save.sqlite.prepare('SELECT id FROM contract WHERE player_id=? AND id<>? ORDER BY start_season DESC, signed_date DESC, id DESC').all(c.player_id, contractId) as Raw[];
  const at = extensionClock(date).evidenceAsOf;
  let firstContractTeamId: string = c.team_id, firstContractSeason: number = c.start_season, movements: History['movements'] = [];
  if (yos !== 0 || others.length) {
    // A returning player's lineage comes only from his most recent previous contract's authentic, fully native history.
    const prior = others[0] ? readEffectiveExtensionEvidence(save, { kind: 'CONTRACT_HISTORY', subjectId: c.player_id, contractId: others[0].id, season: null }, at) : null;
    const row = prior?.status === 'KNOWN' ? save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, prior.ref)).get() : undefined;
    if (!prior || prior.status !== 'KNOWN' || !row || !producerAuthority(save, row) || canonical(prior.value.provenance) !== canonical(NATIVE_PROVENANCE)) return diagnose(NATIVE_SIGNING_DIAGNOSTICS.PRIOR_HISTORY);
    ({ firstContractTeamId, firstContractSeason } = prior.value);
    movements = [...prior.value.movements];
    if (prior.value.teamId !== c.team_id) movements.push({ at, season: capYear(date), fromTeamId: prior.value.teamId, toTeamId: c.team_id, kind: 'FREE_AGENT' });
  }
  const completionBird = term.length >= 3 ? 'FULL_BIRD' as const : 'NOT_FULL_BIRD' as const;
  const history: History = { playerId: c.player_id, teamId: c.team_id, originalExecutedOn: date, originalTermSeasons: term, latestExtension: null, latestRenegotiation: null, etoExercised: false,
    optionResolution: optioned.length ? { kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' } : { kind: 'NO_OPTION' },
    firstContractTeamId, firstContractSeason, movements, completionBird, isCurrentUnterminatedContract: c.terminated_date === null, priorSeasonOpeners: [],
    coverage: { firstSeason: Math.min(firstContractSeason, term[0]!), through: at, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true },
    termYears, provenance: { ...NATIVE_PROVENANCE } };
  const service: CbaEvidencePayloads['SERVICE_HISTORY'] = { playerId: c.player_id, yosAtSigning: yos, yosAtExtensionStart: null, completionBird, firstSeason: firstContractSeason, through: at,
    creditPolicyRef: `${NATIVE_MODEL}: saved player.yos when this contract was signed (U2 game counter); no future service asserted`, provenance: { ...NATIVE_PROVENANCE } };
  // A structurally unusable signing becomes an explicit diagnostic, never an aborted signing (same rule as the b1 seed).
  // The pair is written under a savepoint so a refused second row can never leave half a pair behind.
  try {
    save.sqlite.transaction(() => writeNativeHistoryPairInTransaction(save, { contractId, event: 'NATIVE_SIGNING', eventId, eventDate: date, history, service, predecessor: null }))();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Conflicting producer evidence ID/.test(message)) throw error;
    return diagnose(`${NATIVE_SIGNING_DIAGNOSTICS.INVALID}: ${message}`);
  }
  return { status: 'KNOWN' };
}
