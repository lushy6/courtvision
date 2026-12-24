import type { Contract } from '@nba/cba';
import { cbaEvidence, type ContractHistoryPayload, type DesignatedPercentExtensionAgreementV1, type EvidenceContractYear, type ExtensionAgreement, type FixedExtensionAgreement, type PercentExtensionAgreement, type RookiePercentExtensionAgreementV1, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { ACCEPTANCE_FORECAST_MODEL, ACCEPTANCE_FORECAST_POLICY, percentScheduleFromFirst, provisionalPercentSchedule, verifyForecastEnvelope, type ExtensionForecastFinancials } from '../contracts/extensionForecast.js';
import { IMPORT_BASELINE_MODEL, liveYearMatchesSourced, producerAuthority } from '../contracts/extensionProducerAuthority.js';
import { isDeepStrictEqual } from 'node:util';
import { extensionClock } from '../contracts/extensionClock.js';

export interface CommitmentBlocker { code: string; detail: string; extensionId: string; contractId: string }
export interface AcceptedCommitment {
  id: string; contractId: string; playerId: string; teamId: string; firstSeason: number;
  resolutionState: 'PENDING_START_YEAR' | 'RESOLVED' | 'BLOCKED';
  agreement: ExtensionAgreement; schedule: EvidenceContractYear[]; terminated: boolean;
  /** Whether `schedule` is settled authority or a labelled provisional book (never both). */
  scheduleBasis: 'RESOLVED' | 'AGREED_FIXED_PROVISIONAL' | 'ACCEPTANCE_FORECAST_PROVISIONAL';
  /** Percentage obligations only: the verified acceptance forecast receipt (provisional, never settlement authority). */
  forecast?: AcceptanceForecastReceipt;
  /** I3 (1C5c): the signing-year financials the acceptance saw; absent on rows accepted before the snapshot existed. */
  signingFinancials?: SigningFinancialsSnapshot;
}
export interface AcceptanceForecastReceipt {
  model: typeof ACCEPTANCE_FORECAST_MODEL; policy: typeof ACCEPTANCE_FORECAST_POLICY; provisional: true; label: string;
  startFinancials: ExtensionForecastFinancials; firstYearSalary: number; schedule: EvidenceContractYear[];
}
export interface PendingCommitment { extensionId: string; contractId: string; playerId: string; firstSeason: number; resolutionState: 'PENDING_START_YEAR' | 'BLOCKED'; provisional: true }
export class ExtensionCommitmentError extends Error {
  constructor(public readonly blockers: CommitmentBlocker[]) {
    super(`Extension commitment activation/books unavailable: ${blockers.map(b => `${b.code}: ${b.detail}`).join('; ')}`);
  }
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
function keys(v: unknown, expected: string[]): asserts v is Record<string, unknown> {
  if (!object(v) || Object.keys(v).sort().join('|') !== [...expected].sort().join('|')) throw new Error(`Expected fields ${expected.join(', ')}`);
}
function date(v: unknown): asserts v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) throw new Error('Invalid civil date');
}
function instant(v: unknown): asserts v is string {
  if (typeof v !== 'string' || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString() !== v) throw new Error('Expected canonical millisecond UTC instant');
}
/** `rookieTermStart`: the rookie original term's first season; option years are identified by term ordinal
 * (season - start >= 2), never by array index, so a verified sourced suffix keeps its Y3/Y4 identity. */
function years(value: unknown, rookieTermStart: number | null = null): EvidenceContractYear[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw new Error('Missing or unbounded complete year schedule');
  for (let i = 0; i < value.length; i++) {
    const y: unknown = value[i];
    keys(y, ['season','baseSalary','capHit','taxHit','guaranteeType','guaranteeAmount','optionType','optionExercised','likelyBonus','unlikelyBonus']);
    if (!integer(y.season) || !integer(y.baseSalary) || y.capHit !== y.baseSalary || y.taxHit !== y.baseSalary || y.guaranteeType !== 'FULL' || y.guaranteeAmount !== y.baseSalary || !((y.optionType === 'NONE' && y.optionExercised === null) || (rookieTermStart !== null && y.season - rookieTermStart >= 2 && y.optionType === 'ROOKIE_TEAM_OPTION' && y.optionExercised === true)) || y.likelyBonus !== 0 || y.unlikelyBonus !== 0 || (i > 0 && y.season !== value[i - 1].season + 1)) throw new Error('Year schedule must be contiguous positive integer, fully guaranteed, no option/bonus, and unadjusted cap/tax dollars');
  }
  return value as EvidenceContractYear[];
}
/** Rookie original term: four seasons, no latest extension, the retained years end at Y4, and both Y3/Y4 (where
 * present) are exercised rookie options by ordinal. Full trusted history must also carry all four years. */
function rookieOriginalValid(o: Record<string, any>, original: EvidenceContractYear[]): boolean {
  const term = o.originalTermSeasons as number[];
  return term.length === 4 && o.latestExtension === null && original.at(-1)!.season === term[3] && (o.sourcedTerm !== undefined || original.length === 4)
    && original.every(y => y.season - term[0]! >= 2 ? y.optionType === 'ROOKIE_TEAM_OPTION' : y.optionType === 'NONE');
}
/** One shared builder for every originalTerm snapshot (offer + all acceptance paths). The marker appears only for a
 * labelled baseline; the canonical reader then proves it against the cited immutable producer revision. */
export function originalTermSnapshot(historyRef: string, value: ContractHistoryPayload): FixedExtensionAgreement['data']['originalTerm'] {
  return { historyId: historyRef, originalExecutedOn: value.originalExecutedOn, originalTermSeasons: value.originalTermSeasons, latestExtension: value.latestExtension, years: value.termYears,
    ...(value.baseline ? { sourcedTerm: { model: value.baseline.model, firstSourcedSeason: value.baseline.firstSourcedSeason, elapsedTermYears: value.baseline.elapsedTermYears, conventionExercisedOptionSeasons: [...value.baseline.conventionExercisedOptionSeasons] } } : {}) };
}
/** Strict, shared persisted-envelope boundary. This establishes provenance, never new history. */
export function parseFixedExtensionAgreement(value: unknown): FixedExtensionAgreement {
  keys(value, ['version','data']);
  const d = value.data;
  keys(d, ['kind','playerId','contractId','negotiatingTeamId','firstSeason','execution','originalTerm','firstYearTerms','agreedYears','adjustmentPolicy','evidenceIds','validationInputHash']);
  if (value.version !== 1 || !['STANDARD_VETERAN_FIXED', 'ROOKIE_FIXED'].includes(String(d.kind)) || ![d.playerId,d.contractId,d.negotiatingTeamId].every(text) || !integer(d.firstSeason) || d.adjustmentPolicy !== 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1' || typeof d.validationInputHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.validationInputHash) || !Array.isArray(d.evidenceIds) || !d.evidenceIds.length || !d.evidenceIds.every(text) || new Set(d.evidenceIds).size !== d.evidenceIds.length) throw new Error('Invalid agreement identity/version/policy/evidence authority');
  const rookie = d.kind === 'ROOKIE_FIXED';
  const original = executionAndOriginal(d, rookie), agreed = years(d.agreedYears);
  if (rookie && !rookieOriginalValid(d.originalTerm as Record<string, any>, original)) throw new Error('Rookie agreement requires its initial four-year exercised-option term');
  if (agreed[0]!.season !== d.firstSeason) throw new Error('Original/accepted schedule overlap, gap or identity conflict');
  keys(d.firstYearTerms, ['kind','amount']);
  if (d.firstYearTerms.kind !== 'FIXED' || d.firstYearTerms.amount !== agreed[0]!.baseSalary) throw new Error('Fixed first-year amount conflicts with schedule');
  return value as unknown as FixedExtensionAgreement;
}
export const DV_PERCENT_ADJUSTMENT_POLICY = 'CBA_2023_DV_PERCENT_START_RESOLUTION_V1';
/** Strict 1C3 percentage envelope: percentage + ratios + execution award snapshot; never a dollar schedule. */
export function parseDesignatedPercentExtensionAgreement(value: unknown): DesignatedPercentExtensionAgreementV1 {
  keys(value, ['version','data']);
  const d = value.data;
  keys(d, ['kind','playerId','contractId','negotiatingTeamId','firstSeason','execution','originalTerm','firstYearTerms','percentageYears','qualifyingAwardIds','awardSnapshot','adjustmentPolicy','evidenceIds','validationInputHash']);
  if (value.version !== 1 || d.kind !== 'DESIGNATED_VETERAN_PERCENT' || ![d.playerId,d.contractId,d.negotiatingTeamId].every(text) || !integer(d.firstSeason) || d.adjustmentPolicy !== DV_PERCENT_ADJUSTMENT_POLICY || typeof d.validationInputHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.validationInputHash) || !Array.isArray(d.evidenceIds) || !d.evidenceIds.length || !d.evidenceIds.every(text) || new Set(d.evidenceIds).size !== d.evidenceIds.length) throw new Error('Invalid percentage agreement identity/version/policy/evidence authority');
  executionAndOriginal(d, false);
  keys(d.firstYearTerms, ['kind','basisPoints']);
  if (d.firstYearTerms.kind !== 'DV_PERCENT' || !integer(d.firstYearTerms.basisPoints) || d.firstYearTerms.basisPoints < 3000 || d.firstYearTerms.basisPoints > 3500) throw new Error('Designated veteran clause must be DV_PERCENT 3000-3500 basis points');
  percentageYears(d.percentageYears, d.firstSeason as number);
  const s = d.awardSnapshot;
  keys(s, ['asOf','coverageId','completeSeasons','awards']); instant(s.asOf);
  if (s.asOf !== (d.execution as { at: string }).at || !text(s.coverageId) || !d.evidenceIds.includes(s.coverageId) || !Array.isArray(s.completeSeasons) || !s.completeSeasons.every(integer) || new Set(s.completeSeasons).size !== s.completeSeasons.length || !Array.isArray(s.awards) || s.awards.length > 64) throw new Error('Malformed execution award-history snapshot');
  for (const a of s.awards as unknown[]) {
    keys(a, ['id','playerId','season','type','awardedAt','recognition','evidenceId','sourceRef','eligibility','supersedesId']); instant(a.awardedAt);
    if (!text(a.id) || a.playerId !== d.playerId || !integer(a.season) || !['MVP','DPOY','ALL_NBA_1','ALL_NBA_2','ALL_NBA_3'].includes(String(a.type)) || !['OFFICIAL_FINAL','SIMULATED_FINAL','PENDING','REVOKED'].includes(String(a.recognition)) || !text(a.evidenceId) || !d.evidenceIds.includes(a.evidenceId) || !text(a.sourceRef) || !object(a.eligibility) || !(a.supersedesId === null || text(a.supersedesId)) || !((a.awardedAt as string) <= s.asOf)) throw new Error('Malformed or post-execution award snapshot entry');
  }
  const ids = (s.awards as { id: string }[]).map(a => a.id);
  if (new Set(ids).size !== ids.length || !Array.isArray(d.qualifyingAwardIds) || !d.qualifyingAwardIds.length || new Set(d.qualifyingAwardIds).size !== d.qualifyingAwardIds.length || !d.qualifyingAwardIds.every(id => text(id) && ids.includes(id))) throw new Error('Qualifying award ids must cite the execution award snapshot');
  return value as unknown as DesignatedPercentExtensionAgreementV1;
}
/** Contiguous, fully guaranteed, option-free ratios starting at 10000 with at most 8% annual change (R14). */
function percentageYears(p: unknown, firstSeason: number): void {
  if (!Array.isArray(p) || p.length < 1 || p.length > 5) throw new Error('Missing or unbounded percentage year schedule');
  p.forEach((y: unknown, i: number) => {
    keys(y, ['season','relativeToFirstYearBasisPoints','option','guarantee']);
    const r = y.relativeToFirstYearBasisPoints as number;
    if (y.season !== firstSeason + i || !integer(r) || r > 20000 || (i === 0 && r !== 10000) || (i > 0 && Math.abs(r - (p[i - 1] as { relativeToFirstYearBasisPoints: number }).relativeToFirstYearBasisPoints) > 800) || y.option !== 'NONE' || y.guarantee !== 'FULL') throw new Error('Percentage years must be contiguous, fully guaranteed, option-free ratios starting at 10000 with at most 8% annual change');
  });
}
export const ROOKIE_PERCENT_ADJUSTMENT_POLICY = 'CBA_2023_ROOKIE_PERCENT_START_RESOLUTION_V1';
export const ROOKIE_AWARD_RESOLUTION_POLICY = 'ROLLOVER_AWARD_HISTORY_AT_START_YEAR_V1';
/** Strict 1C4 rookie percentage envelope: 25% base with one higher branch <=30%; never a dollar schedule. */
export function parseRookiePercentExtensionAgreement(value: unknown): RookiePercentExtensionAgreementV1 {
  keys(value, ['version','data']);
  const d = value.data;
  keys(d, ['kind','playerId','contractId','negotiatingTeamId','firstSeason','execution','originalTerm','firstYearTerms','percentageYears','awardResolutionPolicy','adjustmentPolicy','evidenceIds','validationInputHash']);
  if (value.version !== 1 || d.kind !== 'ROOKIE_SCALE_PERCENT' || ![d.playerId,d.contractId,d.negotiatingTeamId].every(text) || !integer(d.firstSeason) || d.adjustmentPolicy !== ROOKIE_PERCENT_ADJUSTMENT_POLICY || d.awardResolutionPolicy !== ROOKIE_AWARD_RESOLUTION_POLICY || typeof d.validationInputHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.validationInputHash) || !Array.isArray(d.evidenceIds) || !d.evidenceIds.length || !d.evidenceIds.every(text) || new Set(d.evidenceIds).size !== d.evidenceIds.length) throw new Error('Invalid rookie percentage agreement identity/version/policy/evidence authority');
  const original = executionAndOriginal(d, true);
  if (!rookieOriginalValid(d.originalTerm as Record<string, any>, original)) throw new Error('Rookie agreement requires its initial four-year exercised-option term');
  keys(d.firstYearTerms, ['kind','baseBasisPoints','higherBasisPoints','qualification']);
  const t = d.firstYearTerms;
  if (t.kind !== 'ROOKIE_PERCENT' || t.baseBasisPoints !== 2500 || !integer(t.higherBasisPoints) || t.higherBasisPoints < 2500 || t.higherBasisPoints > 3000 || t.qualification !== 'ANY_HIGHER_MAX_CRITERION') throw new Error('Rookie clause must be 25% with one conditional higher-max branch up to 30%');
  percentageYears(d.percentageYears, d.firstSeason as number);
  // A higher-than-25% branch needs at least four new non-option seasons (all accepted years are option-free).
  if ((t.higherBasisPoints as number) > 2500 && (d.percentageYears as unknown[]).length < 4) throw new Error('A higher-than-25% rookie clause requires at least four new nonoption seasons');
  return value as unknown as RookiePercentExtensionAgreementV1;
}
/** Dispatch on the persisted kind; each parser stays strict about its own envelope. */
export function parseExtensionAgreement(value: unknown): ExtensionAgreement {
  const kind = object(value) && object(value.data) ? value.data.kind : undefined;
  return kind === 'DESIGNATED_VETERAN_PERCENT' ? parseDesignatedPercentExtensionAgreement(value) : kind === 'ROOKIE_SCALE_PERCENT' ? parseRookiePercentExtensionAgreement(value) : parseFixedExtensionAgreement(value);
}
/** Forecast/R9 basis points: DV agreed percentage; rookie higher branch (labelled provisional). */
export const percentForecastBasisPoints = (d: PercentExtensionAgreement['data']) => d.firstYearTerms.kind === 'DV_PERCENT' ? d.firstYearTerms.basisPoints : d.firstYearTerms.higherBasisPoints;
export const isPercentAgreement = (d: ExtensionAgreement['data']): d is PercentExtensionAgreement['data'] => d.kind === 'DESIGNATED_VETERAN_PERCENT' || d.kind === 'ROOKIE_SCALE_PERCENT';
/** Shared execution clock + complete original-term provenance checks; returns the original year schedule. */
function executionAndOriginal(d: Record<string, any>, rookie: boolean): EvidenceContractYear[] {
  keys(d.execution, ['at','onET','clockPolicy']); instant(d.execution.at); date(d.execution.onET);
  const et = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(d.execution.at));
  const part = (p: string) => et.find(x => x.type === p)?.value;
  // EXTENSION_NOON_ET_V1 fixes the game transition at 12:01 ET (extensionClock), including DST.
  if (d.execution.clockPolicy !== 'EXTENSION_NOON_ET_V1' || `${part('year')}-${part('month')}-${part('day')}` !== d.execution.onET || part('hour') !== '12' || part('minute') !== '01' || part('second') !== '00' || new Date(d.execution.at).getUTCMilliseconds() !== 0 || d.execution.onET >= `${d.firstSeason}-07-01`) throw new Error('Execution does not match pre-start noon ET clock policy');
  // Two explicit variants: the strict complete-history snapshot, or (1C5b1) the same plus an exact sourcedTerm marker.
  const marked = object(d.originalTerm) && Object.hasOwn(d.originalTerm, 'sourcedTerm');
  keys(d.originalTerm, ['historyId','originalExecutedOn','originalTermSeasons','latestExtension','years', ...(marked ? ['sourcedTerm'] : [])]);
  const o = d.originalTerm; date(o.originalExecutedOn);
  if (marked) {
    keys(o.sourcedTerm, ['model','firstSourcedSeason','elapsedTermYears','conventionExercisedOptionSeasons']);
    const m = o.sourcedTerm, conv = m.conventionExercisedOptionSeasons;
    if (m.model !== IMPORT_BASELINE_MODEL || !integer(m.firstSourcedSeason) || m.elapsedTermYears !== 'UNSOURCED' || !Array.isArray(conv) || conv.length > 2 || !conv.every(integer) || new Set(conv).size !== conv.length) throw new Error('Malformed sourced-term baseline marker');
  }
  if (!text(o.historyId) || !d.evidenceIds.includes(o.historyId) || !Array.isArray(o.originalTermSeasons) || !o.originalTermSeasons.length || o.originalTermSeasons.length > 10 || !o.originalTermSeasons.every((s, i, all) => integer(s) && (i === 0 || s === all[i - 1] + 1))) throw new Error('Missing or malformed original contract source identity/term');
  let term = [...o.originalTermSeasons];
  if (o.latestExtension !== null) {
    keys(o.latestExtension, ['executedOn','termSeasons']); date(o.latestExtension.executedOn);
    if (!Array.isArray(o.latestExtension.termSeasons) || !o.latestExtension.termSeasons.length || !o.latestExtension.termSeasons.every(integer)) throw new Error('Invalid original latest extension term');
    term = [...o.latestExtension.termSeasons];
    if (o.latestExtension.executedOn < o.originalExecutedOn || o.latestExtension.executedOn > d.execution.onET) throw new Error('Invalid latest extension execution chronology');
  }
  const original = years(o.years, rookie ? o.originalTermSeasons[0] : null);
  // Ordinary: years == the full term. Marked baseline: years == the nonempty sourced suffix from firstSourcedSeason
  // (inside the term, so the final season is present); missing binding/final salaries are never excused.
  const sourcedFrom = marked ? (o.sourcedTerm as { firstSourcedSeason: number }).firstSourcedSeason : null;
  const expected = sourcedFrom !== null ? (term.includes(sourcedFrom) ? term.filter(s => s >= sourcedFrom) : null) : term;
  if (!expected || !isDeepStrictEqual(expected, original.map(y => y.season)) || original.at(-1)!.season + 1 !== d.firstSeason || o.originalExecutedOn > d.execution.onET) throw new Error('Original/accepted schedule overlap, gap or identity conflict');
  return original;
}
/**
 * Resolve the agreement's cited immutable CONTRACT_HISTORY revision by ID and prove it says what the
 * accepted snapshot claims. Deliberately validates the historical revision itself, not the current
 * effective head: a later immutable revision (e.g. after a trade) must not invalidate a legitimate
 * agreement, and the current contract owner may differ from the source's negotiating-time team.
 */
function verifyOriginalTermSource(save: SaveHandle, d: ExtensionAgreement['data']): void {
  const o = d.originalTerm;
  const ids = [...new Set(d.evidenceIds)];
  const present = new Set((save.sqlite.prepare(`SELECT id FROM cba_evidence WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: string }[]).map(r => r.id));
  const absent = ids.filter(id => !present.has(id));
  if (absent.length) throw new Error(`Referenced source evidence does not exist: ${absent.join(', ')}`);
  const src = save.sqlite.prepare('SELECT kind,subject_id,contract_id,season,status,payload_version,payload,effective_at,recorded_at FROM cba_evidence WHERE id=?').get(o.historyId) as Record<string, any>;
  // 1C5b1: a sourced-term marker (and only a marker) must be proven by the cited immutable revision's own verified
  // producer authority (source kind/ref/digest + payload binding), with identical baseline facts. A labelled source
  // cited without the marker, or a marker on any other source, is rejected.
  const cited = save.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, o.historyId)).get();
  const authority = cited ? producerAuthority(save, cited) : null, baseline = (cited?.payload as ContractHistoryPayload | null)?.baseline;
  if ((o.sourcedTerm !== undefined || baseline !== undefined) && (!authority || !baseline || !o.sourcedTerm || baseline.model !== o.sourcedTerm.model || baseline.firstSourcedSeason !== o.sourcedTerm.firstSourcedSeason || baseline.elapsedTermYears !== o.sourcedTerm.elapsedTermYears || !isDeepStrictEqual(baseline.conventionExercisedOptionSeasons, o.sourcedTerm.conventionExercisedOptionSeasons)))
    throw new Error('Sourced-term marker is not proven by its cited verified producer revision');
  if (src.kind !== 'CONTRACT_HISTORY' || src.payload_version !== 1) throw new Error('Original-term source must be a version 1 CONTRACT_HISTORY revision');
  if (src.subject_id !== d.playerId || src.contract_id !== d.contractId || src.season !== null) throw new Error('Original-term source belongs to a different player/contract identity');
  if (src.status !== 'KNOWN' || src.payload === null) throw new Error('Original-term source is not KNOWN authority');
  if (!(src.effective_at <= d.execution.at) || !(src.recorded_at <= d.execution.at)) throw new Error('Original-term source was not effective and recorded before execution');
  const p = JSON.parse(src.payload);
  const c = p?.coverage;
  if (!object(c) || !['originalTerm', 'latestExtendedTerm', 'movements', 'renegotiations', 'options'].every(k => c[k] === true) || typeof c.through !== 'string' || !(c.through >= d.execution.at)) throw new Error('Original-term source coverage does not extend through execution');
  if (p.playerId !== d.playerId || p.teamId !== d.negotiatingTeamId || p.originalExecutedOn !== o.originalExecutedOn || !isDeepStrictEqual(p.originalTermSeasons, o.originalTermSeasons) || !isDeepStrictEqual(p.latestExtension, o.latestExtension) || !isDeepStrictEqual(p.termYears, o.years)) throw new Error('Original-term snapshot contradicts its cited source revision');
}
function rawYear(y: Record<string, unknown>): EvidenceContractYear {
  return { season: y.season as number, baseSalary: y.base_salary as number, capHit: y.cap_hit as number, taxHit: y.tax_hit as number, guaranteeType: y.guarantee_type as EvidenceContractYear['guaranteeType'], guaranteeAmount: y.guarantee_amount as number, optionType: y.option_type as EvidenceContractYear['optionType'], optionExercised: y.option_exercised === null ? null : Boolean(y.option_exercised), likelyBonus: y.likely_bonus as number, unlikelyBonus: y.unlikely_bonus as number };
}
/**
 * The execution award snapshot must cite immutable coverage/accolade rows exactly as persisted, each effective and
 * recorded by the execution instant. Validates the cited historical rows, not the current effective head, so a later
 * revision cannot rewrite (or rescue) an executed agreement.
 */
function verifyAwardSnapshot(save: SaveHandle, d: DesignatedPercentExtensionAgreementV1['data']): void {
  const s = d.awardSnapshot, at = d.execution.at;
  const cov = save.sqlite.prepare('SELECT kind,subject_id,contract_id,season,status,payload,effective_at,recorded_at FROM cba_evidence WHERE id=?').get(s.coverageId) as Record<string, any> | undefined;
  if (!cov || cov.kind !== 'AWARD_HISTORY_COVERAGE' || cov.subject_id !== d.playerId || cov.contract_id !== null || cov.season !== null || cov.status !== 'KNOWN' || !(cov.effective_at <= at) || !(cov.recorded_at <= at)
    || !isDeepStrictEqual(JSON.parse(cov.payload)?.completeSeasons, s.completeSeasons)) throw new Error('Award coverage snapshot contradicts its cited execution-time evidence');
  for (const a of s.awards) {
    const row = save.sqlite.prepare(`SELECT a.player_id,a.season,a.type,a.awarded_at,a.recognition,a.evidence_id,a.eligibility,a.supersedes_id,e.source_ref,e.effective_at,e.recorded_at
      FROM player_accolade a JOIN cba_evidence e ON e.id=a.evidence_id WHERE a.id=?`).get(a.id) as Record<string, any> | undefined;
    if (!row || row.player_id !== a.playerId || row.season !== a.season || row.type !== a.type || row.awarded_at !== a.awardedAt || row.recognition !== a.recognition || row.evidence_id !== a.evidenceId
      || row.supersedes_id !== a.supersedesId || row.source_ref !== a.sourceRef || !isDeepStrictEqual(JSON.parse(row.eligibility), a.eligibility) || !(row.effective_at <= at) || !(row.recorded_at <= at) || !(row.awarded_at <= at))
      throw new Error('Award snapshot entry contradicts its cited immutable accolade revision');
  }
  for (const id of d.qualifyingAwardIds) {
    const a = s.awards.find(x => x.id === id)!;
    const evaluated = a.eligibility as { kind: string; result?: { eligible?: boolean; status?: string } };
    if (!(a.recognition === 'OFFICIAL_FINAL' || (a.recognition === 'SIMULATED_FINAL' && evaluated.kind === 'EVALUATED' && evaluated.result?.eligible === true && evaluated.result.status === 'ELIGIBLE'))) throw new Error('Qualifying award is not an authoritative final award');
  }
}
export type SigningFinancialsSnapshot = { status: 'KNOWN'; value: Record<string, unknown> & { season: number; cap: number; isProjection: boolean }; ref: string } | { status: 'UNKNOWN'; reason: string };
/** I3: strict execution signing-financials snapshot (validation_snapshot.data.signingFinancials); absent = legacy row. */
function verifySigningSnapshot(raw: unknown, signingCapYear: number): SigningFinancialsSnapshot | undefined {
  const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const s = object(v) && object(v.data) ? v.data.signingFinancials : undefined;
  if (s === undefined) return undefined;
  if (object(s) && s.status === 'UNKNOWN' && text(s.reason) && Object.keys(s).length === 2) return s as SigningFinancialsSnapshot;
  if (!object(s) || s.status !== 'KNOWN' || !text(s.ref) || Object.keys(s).length !== 3 || !object(s.value) || s.value.season !== signingCapYear || !Number.isSafeInteger(s.value.cap) || typeof s.value.isProjection !== 'boolean')
    throw new Error('Execution signing-financials snapshot is malformed or for another season');
  return s as SigningFinancialsSnapshot;
}
/** Strict acceptance-forecast receipt (validation_snapshot.data.acceptanceForecast): recomputed, never trusted. */
function verifyAcceptanceForecast(raw: unknown, d: PercentExtensionAgreement['data']): AcceptanceForecastReceipt {
  const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!object(v) || v.version !== 1 || !object(v.data)) throw new Error('Missing acceptance validation snapshot');
  const f = v.data.acceptanceForecast;
  keys(f, ['model','policy','provisional','label','startFinancials','firstYearSalary','schedule']);
  if (f.model !== ACCEPTANCE_FORECAST_MODEL || f.policy !== ACCEPTANCE_FORECAST_POLICY || f.provisional !== true || !text(f.label)) throw new Error('Acceptance forecast receipt has an unsupported model/policy/label');
  const env = verifyForecastEnvelope(f.startFinancials, d.firstSeason);
  const expected = provisionalPercentSchedule(env.lf.cap, percentForecastBasisPoints(d), d.firstSeason, d.percentageYears.map(y => y.relativeToFirstYearBasisPoints));
  if (!isDeepStrictEqual(years(f.schedule), expected) || f.firstYearSalary !== expected[0]!.baseSalary) throw new Error('Acceptance forecast schedule does not recompute from its envelope, percentage and ratios');
  return f as unknown as AcceptanceForecastReceipt;
}
/** All contract_extension rows are accepted obligations, including malformed ones surfaced as blockers. */
export function readAcceptedCommitments(save: SaveHandle, filter: { teamId?: string; contractId?: string } = {}): { commitments: AcceptedCommitment[]; blockers: CommitmentBlocker[] } {
  const commitments: AcceptedCommitment[] = [], blockers: CommitmentBlocker[] = [];
  const clauses: string[] = [], bindings: string[] = [];
  if (filter.contractId) { clauses.push('e.contract_id=?'); bindings.push(filter.contractId); }
  if (filter.teamId) { clauses.push('(c.team_id=? OR c.id IS NULL)'); bindings.push(filter.teamId); }
  const rows = save.sqlite.prepare(`SELECT e.*, c.player_id AS current_player_id,c.team_id AS current_team_id,c.terminated_date,c.type AS current_type,
    o.status AS offer_status,o.contract_id AS offer_contract_id,o.player_id AS offer_player_id,o.team_id AS offer_team_id
    FROM contract_extension e LEFT JOIN contract c ON c.id=e.contract_id LEFT JOIN extension_offer o ON o.id=e.offer_id ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY e.id`).all(...bindings) as Record<string, any>[];
  // Qualify the column: bare CURRENT_DATE is SQLite's wall-clock keyword.
  const currentDate = rows.length ? (save.sqlite.prepare('SELECT m.current_date FROM save_meta m LIMIT 1').get() as { current_date: unknown } | undefined)?.current_date : undefined;
  for (const r of rows) {
    if (filter.contractId && r.contract_id !== filter.contractId) continue;
    // Missing owner is unsafe for every team; never filter away an orphaned accepted obligation.
    if (filter.teamId && r.current_team_id && r.current_team_id !== filter.teamId) continue;
    const block = (code: string, detail: string) => blockers.push({ code, detail, extensionId: r.id, contractId: r.contract_id });
    try {
      const agreement = parseExtensionAgreement(JSON.parse(r.agreed_terms)), d = agreement.data;
      const percent = isPercentAgreement(d), rookie = d.kind === 'ROOKIE_FIXED' || d.kind === 'ROOKIE_SCALE_PERCENT';
      const termSeasons = isPercentAgreement(d) ? d.percentageYears.map(y => y.season) : d.agreedYears.map(y => y.season);
      // U12: a VETERAN_EXTENSION base contract is accepted only with a sourced-term marker, which
      // verifyOriginalTermSource below proves against the cited verified producer revision (never a bare type widening).
      const expectedType = rookie ? r.current_type === 'ROOKIE_SCALE' : r.current_type === 'STANDARD' || (r.current_type === 'VETERAN_EXTENSION' && d.originalTerm.sourcedTerm !== undefined);
      if (!r.current_player_id || d.contractId !== r.contract_id || d.playerId !== r.current_player_id || !expectedType || r.kind !== (rookie ? 'ROOKIE' : percent ? 'DESIGNATED' : 'VETERAN') || r.offer_status !== 'ACCEPTED' || r.offer_contract_id !== r.contract_id || r.offer_player_id !== d.playerId || r.offer_team_id !== d.negotiatingTeamId || r.first_season !== d.firstSeason || r.executed_at !== d.execution.at || r.executed_on_et !== d.execution.onET) throw new Error('Accepted row, offer and current contract identity/owner do not match');
      const original = JSON.parse(r.original_term_snapshot);
      keys(original, ['version','data']); keys(original.data, ['playerId','contractId','originalTerm']);
      if (original.version !== 1 || original.data.playerId !== d.playerId || original.data.contractId !== d.contractId || !isDeepStrictEqual(original.data.originalTerm, d.originalTerm) || !isDeepStrictEqual(JSON.parse(r.evidence_ids), d.evidenceIds)) throw new Error('Original snapshot/evidence identity conflicts with agreement');
      verifyOriginalTermSource(save, d);
      if (d.kind === 'DESIGNATED_VETERAN_PERCENT') verifyAwardSnapshot(save, d);
      const forecast = isPercentAgreement(d) ? verifyAcceptanceForecast(r.validation_snapshot, d) : undefined;
      const signing = verifySigningSnapshot(r.validation_snapshot, extensionClock(d.execution.onET).signingCapYear);
      const stored = save.sqlite.prepare('SELECT * FROM contract_year WHERE contract_id=? ORDER BY season').all(r.contract_id) as Record<string, any>[];
      date(currentDate);
      const capSeason = Number(currentDate.slice(0, 4)) - (currentDate.slice(5) < '07-01' ? 1 : 0);
      if (stored.some(y => y.season >= capSeason && y.team_id !== r.current_team_id)) throw new Error('Current or future contract year ownership conflicts with current contract owner');
      const old = stored.filter(y => y.season < d.firstSeason), future = stored.filter(y => y.season >= d.firstSeason);
      const convention = d.originalTerm.sourcedTerm?.conventionExercisedOptionSeasons ?? [];
      if (!old.some(y => y.season === d.firstSeason - 1) || old.some(y => y.is_reimbursed_min || (convention.includes(y.season) ? !liveYearMatchesSourced(y, d.originalTerm.years.find(s => s.season === y.season), convention) : !isDeepStrictEqual(rawYear(y), d.originalTerm.years.find(s => s.season === y.season))))) throw new Error('Original contract rows missing or conflict with sourced original schedule');
      const duplicate = save.sqlite.prepare(`SELECT y.season FROM contract c JOIN contract_year y ON y.contract_id=c.id
        WHERE c.player_id=? AND c.id<>? AND c.terminated_date IS NULL AND y.season BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM contract_year declined WHERE declined.contract_id=c.id AND declined.option_exercised=0 AND declined.season<=y.season) LIMIT 1`).get(d.playerId, r.contract_id, d.firstSeason, termSeasons.at(-1)!);
      const otherAccepted = save.sqlite.prepare('SELECT e.id FROM contract_extension e JOIN contract c ON c.id=e.contract_id WHERE c.player_id=? AND e.contract_id<>? AND c.terminated_date IS NULL LIMIT 1').get(d.playerId, r.contract_id);
      if (duplicate || otherAccepted) throw new Error('Accepted future book overlaps another contract for the same player');
      let schedule = isPercentAgreement(d) ? forecast!.schedule : d.agreedYears;
      if (r.resolution_state === 'RESOLVED') {
        schedule = years(JSON.parse(r.resolved_schedule));
        if (!text(r.financial_authority_hash) || !/^[a-f0-9]{64}$/.test(r.financial_authority_hash) || !text(r.resolved_at)) throw new Error('Resolved schedule lacks settlement authority');
        instant(r.resolved_at);
        // U4: trades move current/future years; historical salary rows retain the paying team's owner.
        // Current/future ownership is checked above; full salary/schedule equality remains required here.
        if (!isDeepStrictEqual(schedule.map(y => y.season), termSeasons) || future.length !== schedule.length || future.some((y, i) => y.is_reimbursed_min || !isDeepStrictEqual(rawYear(y), schedule[i]))) throw new Error('Persisted materialized schedule must exactly match authoritative full resolvedSchedule');
        // R8: later percentage years are exactly floor(first * ratio / 10000) of the resolved first year.
        if (isPercentAgreement(d) && !isDeepStrictEqual(percentScheduleFromFirst(schedule[0]!.baseSalary, d.firstSeason, d.percentageYears.map(y => y.relativeToFirstYearBasisPoints)), schedule)) throw new Error('Resolved percentage schedule does not follow its accepted ratios');
      } else {
        if (!['PENDING_START_YEAR','BLOCKED'].includes(r.resolution_state) || r.resolved_schedule !== null || r.resolved_at !== null || r.financial_authority_hash !== null || future.length || (!isPercentAgreement(d) && d.agreedYears.some(y => y.baseSalary !== d.firstYearTerms.amount))) throw new Error('Unresolved schedule requires flat agreed dollars and no premature materialization or settlement authority');
      }
      commitments.push({ id: r.id, contractId: r.contract_id, playerId: d.playerId, teamId: r.current_team_id, firstSeason: d.firstSeason, resolutionState: r.resolution_state, agreement, schedule, terminated: r.terminated_date !== null,
        scheduleBasis: r.resolution_state === 'RESOLVED' ? 'RESOLVED' : percent ? 'ACCEPTANCE_FORECAST_PROVISIONAL' : 'AGREED_FIXED_PROVISIONAL', ...(forecast ? { forecast } : {}), ...(signing ? { signingFinancials: signing } : {}) });
      // Only fully elapsed RESOLVED salary rows can remain history after normal termination.
      // Date passage never proves that an unresolved accepted schedule was fulfilled.
      // Missing/malformed historical authority still fails the integrity checks above.
      if (r.terminated_date !== null && (r.resolution_state !== 'RESOLVED' || schedule.some(y => y.season >= capSeason))) block('EXTENSION_TERMINATED_OBLIGATION', 'Terminated contract has remaining or unsettled accepted guaranteed obligations; reconcile termination before consuming books');
    } catch (error) { block('EXTENSION_COMMITMENT_INVALID', error instanceof Error ? error.message : String(error)); }
  }
  const seen = new Set<string>();
  for (const c of commitments) {
    if (seen.has(c.contractId)) blockers.push({ code: 'EXTENSION_COMMITMENT_CONFLICT', detail: 'Multiple accepted obligations for one contract; reconcile identity without array-order precedence', extensionId: c.id, contractId: c.contractId });
    seen.add(c.contractId);
  }
  return { commitments, blockers };
}
export function overlayAcceptedExtensionYears(save: SaveHandle, contracts: readonly Contract[], opts: { mode: 'FORECAST' | 'ACTIVE'; season?: number; teamId?: string }) {
  const read = readAcceptedCommitments(save, opts.teamId ? { teamId: opts.teamId } : {}), blockers = [...read.blockers], pending: PendingCommitment[] = [];
  const result = structuredClone(contracts) as Contract[];
  const conflictIds = new Set(blockers.map(b => b.contractId));
  for (const c of read.commitments) {
    if (c.resolutionState !== 'RESOLVED') pending.push({ extensionId: c.id, contractId: c.contractId, playerId: c.playerId, firstSeason: c.firstSeason, resolutionState: c.resolutionState, provisional: true });
    const block = (code: string, detail: string) => blockers.push({ code, detail, extensionId: c.id, contractId: c.contractId });
    if (opts.mode === 'ACTIVE' && (opts.season === undefined || !integer(opts.season))) block('EXTENSION_ACTIVATION_SEASON_REQUIRED', 'Active books require an explicit positive integer season');
    if (opts.mode === 'ACTIVE' && opts.season !== undefined && c.firstSeason <= opts.season && c.resolutionState !== 'RESOLVED') block('EXTENSION_ACTIVATION_UNRESOLVED', 'Accepted extension first season has arrived; authoritative full schedule settlement is required before activation');
    if (conflictIds.has(c.contractId) || c.terminated) continue;
    const matches = result.filter(k => k.id === c.contractId);
    if (matches.length !== 1 || matches[0]!.playerId !== c.playerId || matches[0]!.teamId !== c.teamId) { block('EXTENSION_BASE_CONTRACT_REQUIRED', 'Exactly one matching existing contract model and current owner is required'); continue; }
    const k = matches[0]!;
    for (const y of c.schedule) {
      const mapped: Contract['years'][number] = { season: y.season, baseSalary: y.baseSalary, guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount }, option: y.optionType, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus };
      const existing = k.years.filter(s => s.season === y.season);
      if (existing.length > 1 || (existing.length === 1 && (c.resolutionState !== 'RESOLVED' || !isDeepStrictEqual(existing[0], mapped)))) { block('EXTENSION_BOOK_OVERLAP', 'Overlay schedule overlaps or conflicts with existing contract years'); continue; }
      if (!existing.length) {
        if (c.resolutionState === 'RESOLVED') block('EXTENSION_RESOLVED_MODEL_MISSING', 'Resolved persisted year is missing from supplied contract model');
        else k.years = [...k.years, mapped];
      }
    }
    k.years = [...k.years].sort((a,b) => a.season - b.season);
  }
  return { contracts: result, pending, blockers };
}
export function hasAcceptedFutureSeason(save: SaveHandle, contractId: string, season: number): boolean {
  const read = readAcceptedCommitments(save, { contractId });
  if (read.blockers.length) throw new ExtensionCommitmentError(read.blockers);
  return read.commitments.some(c => !c.terminated && c.schedule.some(y => y.season === season));
}
export function assertActivationResolved(save: SaveHandle, season: number): void {
  const read = readAcceptedCommitments(save), blockers = [...read.blockers];
  if (!integer(season)) throw new Error('Extension activation requires a positive integer season');
  for (const c of read.commitments) if (!c.terminated && c.firstSeason <= season && c.resolutionState !== 'RESOLVED') blockers.push({ code: 'EXTENSION_ACTIVATION_UNRESOLVED', detail: 'Accepted extension activation requires authoritative full schedule settlement', extensionId: c.id, contractId: c.contractId });
  if (blockers.length) throw new ExtensionCommitmentError(blockers);
}
export const assertExtensionActivationResolved = assertActivationResolved;
