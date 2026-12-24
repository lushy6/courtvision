import { createHash } from 'node:crypto';
import { validateDesignatedVeteranExtension, validateVeteranExtension, validateRookieScaleExtension, type Contract, type ExtensionContext, type ExtensionPlayerEvidence, type ExtensionProposal, type LeagueFinancials } from '@nba/cba';
import { contractYear, saveMeta, type CbaEvidencePayloads, type EvidenceContractYear, type SaveHandle } from '@nba/schema';
import { readAcceptedCommitments, type AcceptedCommitment } from '../save/extensionCommitments.js';
import { seasonFinancials, type SeasonFinancials } from '../save/financials.js';
import { GAME_SIMULATED_YOS_AUTHORITY_LABEL, rolloverServicePopulation, rolloverYosFor } from '../offseason/simulatedYos.js';
import { extensionClock } from './extensionClock.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { extensionRuleInstant } from './extensionReadService.js';
import { percentScheduleFromFirst } from './extensionForecast.js';
import { gatherAwardHistory } from '../awards/awardHistory.js';

/**
 * Start-year settlement of accepted fixed veteran extensions (internal; never routed).
 *
 * Authority (parent rulings G1-G3, user rulings U1/U2 2026-11-12):
 * - Settlement is ONLY the pure CBA start-year resolution (validateVeteranExtension derived.startYearResolution),
 *   replayed with the accepted execution-time inputs cited by the agreement plus start-year authority.
 * - Start-year cap: official (non-projection) saved financials, or U1 GAME_SIMULATED_CAP_AUTHORITY_V1 below.
 * - Start-year service: a TRUSTED_IMPORT SERVICE_HISTORY revision effective on/after the start season's offseason
 *   start, or U2 GAME_SIMULATED_YOS_AUTHORITY_V1 (the value the rollover writes). A pre-start forecast is never credit.
 * - Applicable minimum: the MINIMUM_SALARY cell cited by the agreement; when that cell is unavailable, inside the rollover
 *   only, U9 ROLLOVER_MINIMUM_AUTHORITY_V1 (locked minSalaryByYOS at the U2 rollover YOS). Never a forecast.
 * - No rebasing rule (G2): a resolved first-year salary different from the flat agreed salary BLOCKS.
 * Diagnostics are returned (no schema column fits them; the acceptance validation_snapshot stays immutable) and
 * surfaced as rollover readiness blockers. Only the BLOCKED/RESOLVED state transitions are persisted.
 */
export const GAME_SIMULATED_CAP_AUTHORITY_V1 = 'GAME_SIMULATED_CAP_AUTHORITY_V1';
export const GAME_SIMULATED_CAP_AUTHORITY_LABEL = 'GAME_SIMULATED_CAP_AUTHORITY_V1 (SECONDARY_USER_APPROVED / GAME_CONVENTION, user ruling 2026-11-12)';
export const EXTENSION_SETTLEMENT_POLICY = 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1';
/** U9 (user ruling 2026-11-13): applicable minimum from the U1-locked rollover table at the U2 rollover YOS. */
export const ROLLOVER_MINIMUM_AUTHORITY_V1 = 'ROLLOVER_MINIMUM_AUTHORITY_V1';
export const ROLLOVER_MINIMUM_AUTHORITY_LABEL = 'ROLLOVER_MINIMUM_AUTHORITY_V1 (SECONDARY_USER_APPROVED / GAME_CONVENTION, user ruling U9 2026-11-13)';

export interface SettlementDiagnostic { code: string; detail: string }
export type SettlementOutcome = 'RESOLVED' | 'ALREADY_RESOLVED' | 'UNRESOLVED' | 'BLOCKED' | 'ERROR';
export interface ExtensionSettlementResult {
  extensionId: string; contractId: string; playerId: string; firstSeason: number;
  before: AcceptedCommitment['resolutionState']; after: AcceptedCommitment['resolutionState'];
  outcome: SettlementOutcome; diagnostics: SettlementDiagnostic[];
}
export interface SettlementOptions {
  /** Simulation instant evidence must be effective by; default = noon ET of the saved current date. */
  asOf?: string;
  /** Present only inside the rollover transition out of `endingSeason` into `endingSeason + 1`. */
  rollover?: { endingSeason: number; lockedFinancials?: Extract<SeasonFinancials, { ok: true }> };
}

type Row = { id: string; kind: string; subject_id: string; contract_id: string | null; season: number | null; status: string; payload: string | null; reason: string | null; source_kind: string; effective_at: string };
type Ev<T> = { status: 'KNOWN'; value: T; ref: string } | { status: 'UNKNOWN'; reason: string };
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const evidence = <T>(row: Row | undefined, missing: string): Ev<T> => !row ? { status: 'UNKNOWN', reason: missing }
  : row.status === 'KNOWN' && row.payload !== null ? { status: 'KNOWN', value: JSON.parse(row.payload) as T, ref: row.id } : { status: 'UNKNOWN', reason: row.reason ?? 'Cited evidence is UNKNOWN' };
const toModelYear = (y: EvidenceContractYear) => ({ season: y.season, baseSalary: y.baseSalary, guarantee: { type: y.guaranteeType, amount: y.guaranteeAmount }, option: y.optionType, likelyBonus: y.likelyBonus, unlikelyBonus: y.unlikelyBonus });

class SettlementBlocked extends Error { constructor(public readonly diagnostics: SettlementDiagnostic[]) { super(diagnostics.map(d => `${d.code}: ${d.detail}`).join('; ')); } }

interface Authority { resolution: NonNullable<ReturnType<typeof validateVeteranExtension>['derived']>['startYearResolution'] | null; hash: string | null; diagnostics: SettlementDiagnostic[];
  /** 1C4: the rookie higher-max contingency cannot be decided from the award coverage gathered at the rollover. */
  blocked?: boolean }
/** 1C4: the award window/instant for a rookie higher-max contingency is the rollover into the first season. */
export const ROOKIE_ROLLOVER_AWARD_RESOLUTION_V1 = 'ROOKIE_ROLLOVER_AWARD_RESOLUTION_V1';

/** Gather start-year authority and replay the pure CBA resolution. Read-only. */
function authorityFor(save: SaveHandle, c: AcceptedCommitment, asOf: string, opts: SettlementOptions): Authority {
  const d = c.agreement.data, diagnostics: SettlementDiagnostic[] = [];
  const diag = (code: string, detail: string) => diagnostics.push({ code, detail });
  const ids = d.evidenceIds;
  const cited = save.sqlite.prepare(`SELECT * FROM cba_evidence WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Row[];
  const execClock = extensionClock(d.execution.onET);
  const one = (kind: string, season: number | null, contractId: string | null) => {
    const m = cited.filter(r => r.kind === kind && r.season === season && r.contract_id === contractId);
    return m.length === 1 ? m[0] : undefined;
  };
  const rolling = opts.rollover && opts.rollover.endingSeason + 1 === d.firstSeason ? opts.rollover : undefined;

  // Start-year financials.
  let startFinancials: Ev<LeagueFinancials> = { status: 'UNKNOWN', reason: 'unavailable' }, financialInput: unknown = null;
  if (rolling?.lockedFinancials) {
    const f = rolling.lockedFinancials;
    if (f.lf.season !== d.firstSeason) {
      diag('EXTENSION_START_YEAR_FINANCIALS_SEASON_MISMATCH', `Locked rollover financials are for ${f.lf.season}; expected ${d.firstSeason}. Lock the incoming extension start year's financials`);
      return { resolution: null, hash: null, diagnostics };
    }
    // U1: the cap the rollover locks for the incoming league year counts as official inside the save (label kept).
    startFinancials = { status: 'KNOWN', value: { ...f.lf, isProjection: false }, ref: `${GAME_SIMULATED_CAP_AUTHORITY_V1}:${f.source}:${d.firstSeason}` };
    financialInput = { authority: GAME_SIMULATED_CAP_AUTHORITY_LABEL, source: f.source, savedIsProjection: f.projected, lf: f.lf };
  } else {
    const f = seasonFinancials(save, d.firstSeason);
    if (!f.ok) diag('EXTENSION_START_YEAR_FINANCIALS_UNAVAILABLE', `Saved ${d.firstSeason} financial authority is ${f.reason}; settle at the rollover into ${d.firstSeason} (${GAME_SIMULATED_CAP_AUTHORITY_V1}) or import official ${d.firstSeason} financials`);
    else if (f.projected) diag('EXTENSION_START_YEAR_FINANCIALS_PROJECTION', `Saved ${d.firstSeason} financials are a projection; only the rollover into ${d.firstSeason} locks them as settlement authority (${GAME_SIMULATED_CAP_AUTHORITY_V1}), or import official figures`);
    else { startFinancials = { status: 'KNOWN', value: { ...f.lf, isProjection: false }, ref: `saved:${f.source}:${d.firstSeason}` }; financialInput = { authority: 'OFFICIAL_SAVED_FINANCIALS', source: f.source, lf: f.lf }; }
  }

  // Start-year service.
  const startWindows = readEffectiveExtensionEvidence(save, { kind: 'EXTENSION_WINDOWS', subjectId: 'LEAGUE', contractId: null, season: d.firstSeason }, asOf);
  const offseasonStart = startWindows.status === 'KNOWN' ? startWindows.value.offseasonStartAt : extensionClock(`${d.firstSeason}-07-01`).evidenceAsOf;
  const head = readEffectiveExtensionEvidence(save, { kind: 'SERVICE_HISTORY', subjectId: d.playerId, contractId: d.contractId, season: null }, asOf);
  const headRow = head.status === 'KNOWN' ? save.sqlite.prepare('SELECT source_kind,effective_at FROM cba_evidence WHERE id=?').get(head.ref) as { source_kind: string; effective_at: string } : undefined;
  const trusted = head.status === 'KNOWN' && headRow?.source_kind === 'TRUSTED_IMPORT' && headRow.effective_at >= offseasonStart && Number.isSafeInteger(head.value.yosAtExtensionStart)
    ? { yos: head.value.yosAtExtensionStart as number, ref: head.ref, authority: 'TRUSTED_IMPORT_POST_START_SERVICE_HISTORY' } : null;
  let simulated: { yos: number; ref: string; authority: string } | null = null, simulatedReason: string | null = null;
  if (rolling) {
    const s = rolloverYosFor(save, rolling.endingSeason, d.playerId, rolloverServicePopulation(save, rolling.endingSeason));
    if (s.ok) simulated = { yos: s.yos, ref: s.ref, authority: GAME_SIMULATED_YOS_AUTHORITY_LABEL };
    else simulatedReason = s.reason;
  }
  let service = trusted ?? simulated;
  if (trusted && simulated && trusted.yos !== simulated.yos) {
    diag('EXTENSION_START_YEAR_SERVICE_CONFLICT', `Trusted post-start SERVICE_HISTORY ${trusted.ref} says ${trusted.yos} YOS but the rollover writes ${simulated.yos}; reconcile service authority`);
    service = null;
  } else if (!service) diag('EXTENSION_START_YEAR_SERVICE_UNAVAILABLE', `No start-year service credit for ${d.firstSeason}: import a TRUSTED_IMPORT SERVICE_HISTORY revision effective on/after ${offseasonStart}${simulatedReason ? `; ${simulatedReason}` : rolling ? '' : `, or settle at the rollover into ${d.firstSeason} (GAME_SIMULATED_YOS_AUTHORITY_V1)`}. A pre-start yosAtExtensionStart forecast is not credit.`);

  // Applicable minimum: the cell cited by the agreement governs; U9 replaces it only when unavailable, at the rollover.
  const minRow = one('MINIMUM_SALARY', d.firstSeason, d.contractId);
  let minimum = evidence<CbaEvidencePayloads['MINIMUM_SALARY']>(minRow, 'The agreement cites no applicable MINIMUM_SALARY cell');
  if (minimum.status !== 'KNOWN' && rolling?.lockedFinancials && service) {
    const table = rolling.lockedFinancials.lf.minSalaryByYOS, first = d.originalTerm.originalTermSeasons[0]!;
    const amount = table[Math.min(service.yos, table.length - 1)];
    if (Number.isSafeInteger(amount)) minimum = { status: 'KNOWN', ref: `${ROLLOVER_MINIMUM_AUTHORITY_V1}:${d.firstSeason}:${service.yos}`,
      value: { contractFirstSeason: first, payableSeason: d.firstSeason, contractYear: d.firstSeason - first + 1, yos: service.yos, amount: amount!, scaleRef: ROLLOVER_MINIMUM_AUTHORITY_LABEL } };
  }
  if (minimum.status !== 'KNOWN') diag('EXTENSION_START_YEAR_MINIMUM_UNAVAILABLE', `${minimum.reason}; settlement never invents a minimum${rolling ? '' : ` (U9 ${ROLLOVER_MINIMUM_AUTHORITY_V1} applies only at the rollover into ${d.firstSeason})`}`);
  else if (service && (minimum.value.yos !== service.yos || minimum.value.payableSeason !== d.firstSeason || minimum.value.contractFirstSeason !== d.originalTerm.originalTermSeasons[0]))
    diag('EXTENSION_START_YEAR_MINIMUM_MISMATCH', `Cited minimum cell ${minimum.ref} (contract first season ${minimum.value.contractFirstSeason}, payable ${minimum.value.payableSeason}, ${minimum.value.yos} YOS) does not match the original contract first season ${d.originalTerm.originalTermSeasons[0]}, payable season ${d.firstSeason} and start-year ${service.yos} YOS; import the applicable cell`);
  if (diagnostics.length) return { resolution: null, hash: null, diagnostics };

  // Replay the pure rule with the accepted execution-time inputs cited by the agreement.
  const historyRow = save.sqlite.prepare('SELECT * FROM cba_evidence WHERE id=?').get(d.originalTerm.historyId) as Row;
  const history = evidence<CbaEvidencePayloads['CONTRACT_HISTORY']>(historyRow, 'Cited contract history missing');
  const execService = evidence<CbaEvidencePayloads['SERVICE_HISTORY']>(one('SERVICE_HISTORY', null, d.contractId), 'Cited execution service history missing');
  const average = evidence<{ season: number; amount: number }>(one('ESTIMATED_AVERAGE', execClock.signingCapYear, null), 'Cited estimated average missing');
  const windows = evidence<CbaEvidencePayloads['EXTENSION_WINDOWS']>(one('EXTENSION_WINDOWS', execClock.signingCapYear, null), 'Cited extension windows missing');
  // I3: replay the signing-year financials the acceptance actually saw (immutable execution snapshot); rows accepted
  // before the snapshot existed fall back to the saved figures.
  const signing: ExtensionContext['signingFinancials'] = (c.signingFinancials as ExtensionContext['signingFinancials'] | undefined) ?? (() => { const f = seasonFinancials(save, execClock.signingCapYear);
    return f.ok ? { status: 'KNOWN' as const, value: { ...f.lf, isProjection: f.projected }, ref: `saved:${f.source}:${execClock.signingCapYear}` } : { status: 'UNKNOWN' as const, reason: `Signing-year financials ${f.reason}` }; })();
  const k = save.sqlite.prepare('SELECT mechanism,trade_kicker_pct FROM contract WHERE id=?').get(d.contractId) as { mechanism: Contract['mechanism']; trade_kicker_pct: number | null } | undefined;
  if (history.status !== 'KNOWN' || execService.status !== 'KNOWN' || !k || execClock.evidenceAsOf !== d.execution.at) {
    diag('EXTENSION_SETTLEMENT_EXECUTION_INPUTS_UNAVAILABLE', 'Cited execution-time history/service/contract inputs cannot be replayed');
    return { resolution: null, hash: null, diagnostics };
  }
  const rookie = d.kind === 'ROOKIE_FIXED' || d.kind === 'ROOKIE_SCALE_PERCENT';
  const current: Contract = { id: d.contractId, playerId: d.playerId, teamId: d.negotiatingTeamId, type: rookie ? 'ROOKIE_SCALE' : 'STANDARD', mechanism: k.mechanism, years: d.originalTerm.years.map(toModelYear), ...(k.trade_kicker_pct === null ? {} : { tradeKickerPct: k.trade_kicker_pct }) };
  const proposal: ExtensionProposal = d.kind === 'DESIGNATED_VETERAN_PERCENT'
    ? { playerId: d.playerId, teamId: d.negotiatingTeamId, currentContractId: d.contractId, firstSeason: d.firstSeason, firstYearTerms: { kind: 'DV_PERCENT', basisPoints: d.firstYearTerms.basisPoints }, percentageYears: d.percentageYears.map(y => ({ ...y })) }
    : d.kind === 'ROOKIE_SCALE_PERCENT'
      ? { playerId: d.playerId, teamId: d.negotiatingTeamId, currentContractId: d.contractId, firstSeason: d.firstSeason, firstYearTerms: { ...d.firstYearTerms }, percentageYears: d.percentageYears.map(y => ({ ...y })) }
      : { playerId: d.playerId, teamId: d.negotiatingTeamId, currentContractId: d.contractId, firstSeason: d.firstSeason, firstYearTerms: { kind: 'FIXED', amount: d.firstYearTerms.amount }, years: d.agreedYears.map(toModelYear) };
  // 1C4: a rookie higher-max contingency is resolved ONLY at the rollover into its first season, from award history
  // gathered at that instant (U1 locked cap, persisted imported + simulated awards). Outside it nothing is guessed.
  const contingent = d.kind === 'ROOKIE_SCALE_PERCENT' && d.firstYearTerms.higherBasisPoints > d.firstYearTerms.baseBasisPoints;
  if (contingent && !rolling) {
    diag('EXTENSION_START_YEAR_AWARD_RESOLUTION_REQUIRES_ROLLOVER', `The ${d.firstSeason} higher-max contingency resolves only at the rollover into ${d.firstSeason}, from award history gathered at that instant`);
    return { resolution: null, hash: null, diagnostics };
  }
  const rolloverAwards = contingent ? gatherAwardHistory(save, d.playerId, asOf) : null;
  // 1C3: designated-veteran settlement replays the IMMUTABLE execution-time award snapshot (never the current
  // accolade/coverage heads, so a later revocation or late award cannot reopen or rewrite the accepted legality).
  const player: ExtensionPlayerEvidence = { playerId: d.playerId, teamId: d.negotiatingTeamId, yosAtSigning: execService.value.yosAtSigning,
    yosAtExtensionStart: { status: 'KNOWN', value: service!.yos, ref: service!.ref },
    contractHistory: { status: 'KNOWN', ref: history.ref, value: { ...history.value, optionResolution: history.value.optionResolution.kind === 'EXERCISED' || history.value.optionResolution.kind === 'DECLINED_WITH_EXTENSION' ? {...history.value.optionResolution,decidedAt:extensionRuleInstant(history.value.optionResolution.decidedAt)} : history.value.optionResolution, movements: history.value.movements.map(m => ({ ...m, at: extensionRuleInstant(m.at) })) } },
    awardHistory: d.kind === 'DESIGNATED_VETERAN_PERCENT'
      ? { status: 'KNOWN', ref: d.awardSnapshot.coverageId, value: { completeSeasons: [...d.awardSnapshot.completeSeasons], awards: d.awardSnapshot.awards.map(a => ({ id: a.id, playerId: a.playerId, season: a.season, type: a.type, awardedAt: a.awardedAt.replace(/\.\d{3}Z$/, 'Z'), recognition: a.recognition, sourceRef: a.sourceRef, eligibility: a.eligibility as never })) } }
      : rolloverAwards ?? { status: 'UNKNOWN', reason: 'Fixed and 25%-only settlement does not establish award history' } };
  const context: ExtensionContext = { executedAt: extensionRuleInstant(d.execution.at), executedOnET: d.execution.onET, signingCapYear: execClock.signingCapYear, sourceRuleVersion: 'NBA_CBA_2023',
    signingFinancials: signing,
    estimatedAveragePlayerSalary: average,
    windows: windows.status === 'KNOWN' ? { ...windows, value: { ...windows.value, offseasonStartAt: extensionRuleInstant(windows.value.offseasonStartAt), regularSeasonStartAt: extensionRuleInstant(windows.value.regularSeasonStartAt), rookieExtensionOpenAt: extensionRuleInstant(windows.value.rookieExtensionOpenAt), rookieExtensionCloseAt: extensionRuleInstant(windows.value.rookieExtensionCloseAt) } } : windows,
    startYearFinancials: startFinancials, applicableMinimumSalary: minimum,
    ...(contingent ? { startYearAwardResolution: { status: 'KNOWN' as const, ref: `${ROOKIE_ROLLOVER_AWARD_RESOLUTION_V1}:${rolling!.endingSeason}:${asOf}`, value: { lastCompletedRegularSeason: d.firstSeason - 1, asOf: extensionRuleInstant(asOf) } } } : {}) };
  const validation = (rookie ? validateRookieScaleExtension : d.kind === 'DESIGNATED_VETERAN_PERCENT' ? validateDesignatedVeteranExtension : validateVeteranExtension)(current, proposal, player, context);
  // 1C4: award coverage unavailable at the rollover is the ONLY contingency failure; it BLOCKS (no 25% guess).
  const coverageGap = contingent ? validation.violations.filter(v => v.code === 'EXTENSION_AWARD_EVIDENCE_REQUIRED') : [];
  const replay = validation.violations.filter(v => v.code !== 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED' && !coverageGap.includes(v));
  if (replay.length) diag('EXTENSION_SETTLEMENT_REPLAY_ILLEGAL', `Accepted execution inputs no longer replay legally: ${replay.map(v => `${v.code}: ${v.detail}`).join('; ')}`);
  for (const v of validation.violations.filter(v => v.code === 'EXTENSION_START_YEAR_EVIDENCE_REQUIRED')) diag(v.code, v.detail);
  const resolution = validation.derived?.startYearResolution ?? null;
  if (!diagnostics.length && coverageGap.length) {
    for (const v of coverageGap) diag(v.code, `${v.detail} (award history gathered at ${asOf} for the ${d.firstSeason - 3}-${d.firstSeason - 1} window${rolloverAwards?.status === 'UNKNOWN' ? `: ${rolloverAwards.reason}` : ''})`);
    return { resolution, hash: null, diagnostics, blocked: true };
  }
  if (!diagnostics.length && resolution?.state !== 'RESOLVED') diag('EXTENSION_START_YEAR_UNRESOLVED', 'The CBA start-year resolution remains pending with the available authority');
  if (diagnostics.length) return { resolution, hash: null, diagnostics };
  // The forecast receipt is deliberately absent: a forecast is never settlement authority.
  const hash = sha({ policy: d.kind === 'DESIGNATED_VETERAN_PERCENT' || d.kind === 'ROOKIE_SCALE_PERCENT' ? d.adjustmentPolicy : EXTENSION_SETTLEMENT_POLICY, extensionId: c.id, financial: financialInput, service, minimumEvidenceId: minimum.status === 'KNOWN' ? minimum.ref : null, resolution,
    ...(d.kind === 'DESIGNATED_VETERAN_PERCENT' ? { percent: { basisPoints: d.firstYearTerms.basisPoints, ratios: d.percentageYears.map(y => y.relativeToFirstYearBasisPoints), coverageId: d.awardSnapshot.coverageId, qualifyingAwardIds: d.qualifyingAwardIds } } : {}),
    ...(d.kind === 'ROOKIE_SCALE_PERCENT' ? { rookiePercent: { terms: d.firstYearTerms, ratios: d.percentageYears.map(y => y.relativeToFirstYearBasisPoints), awardResolution: contingent ? { asOf, coverageId: rolloverAwards?.status === 'KNOWN' ? rolloverAwards.ref : null, completeSeasons: rolloverAwards?.status === 'KNOWN' ? rolloverAwards.value.completeSeasons : null, qualifyingAwardIds: validation.derived?.higherMaxAwardIds ?? [] } : null } } : {}) });
  return { resolution, hash, diagnostics };
}

function settleOne(save: SaveHandle, c: AcceptedCommitment, asOf: string, opts: SettlementOptions): ExtensionSettlementResult {
  const d = c.agreement.data;
  const base = { extensionId: c.id, contractId: c.contractId, playerId: c.playerId, firstSeason: c.firstSeason, before: c.resolutionState };
  const done = (outcome: SettlementOutcome, after: AcceptedCommitment['resolutionState'], diagnostics: SettlementDiagnostic[] = []): ExtensionSettlementResult => ({ ...base, after, outcome, diagnostics });
  if (c.resolutionState === 'RESOLVED') {
    // U3 SETTLEMENT_FINAL_V1: final after settlement. The reader already checked persisted row integrity;
    // changed/missing financial or service authority must never reopen the agreement at a later rollover.
    return done('ALREADY_RESOLVED', 'RESOLVED');
  }
  const a = authorityFor(save, c, asOf, opts);
  const setBlocked = (diagnostics: SettlementDiagnostic[]) => {
    if (c.resolutionState !== 'BLOCKED') {
      const r = save.sqlite.prepare("UPDATE contract_extension SET resolution_state='BLOCKED' WHERE id=? AND resolution_state=?").run(c.id, c.resolutionState);
      if (r.changes !== 1) throw new Error('Extension settlement compare-and-set failed');
    }
    return done('BLOCKED', 'BLOCKED', diagnostics);
  };
  // 1C4: missing award coverage at the rollover BLOCKS the rookie contingency (retryable; never a 25% guess or FA).
  if (a.blocked) return save.sqlite.transaction(() => setBlocked(a.diagnostics))();
  if (!a.hash || a.resolution?.state !== 'RESOLVED') return done('UNRESOLVED', c.resolutionState, a.diagnostics);
  let schedule: EvidenceContractYear[];
  if (d.kind === 'DESIGNATED_VETERAN_PERCENT' || d.kind === 'ROOKIE_SCALE_PERCENT') {
    // 1C3: the percentage agreement IS the rebasing rule. The official first year is the pure resolution; later
    // years are R8 floor(first*ratio/10000). The acceptance forecast is ignored here by construction.
    schedule = percentScheduleFromFirst(a.resolution.firstYearSalary!, d.firstSeason, d.percentageYears.map(y => y.relativeToFirstYearBasisPoints));
  } else {
    const amount = d.firstYearTerms.amount;
    // G2: no rebasing rule for a statutory first-year change.
    if (a.resolution.firstYearSalary !== amount)
      return save.sqlite.transaction(() => setBlocked([{ code: 'EXTENSION_SCHEDULE_REBASE_RULE_REQUIRED', detail: `Official ${d.firstSeason} first-year salary ${a.resolution!.firstYearSalary} differs from the agreed flat ${amount}; no sourced rebasing rule exists, so later guaranteed years are never lowered` }]))();
    schedule = d.agreedYears.map(y => ({ ...y }));
  }
  // G3: materialize once, atomically, then prove the canonical books accept it.
  const team = (save.sqlite.prepare('SELECT team_id FROM contract WHERE id=?').get(c.contractId) as { team_id: string }).team_id;
  try {
    save.sqlite.transaction(() => {
      for (const y of schedule) save.db.insert(contractYear).values({ id: `${c.id}:year:${y.season}`, contractId: c.contractId, teamId: team, season: y.season, baseSalary: y.baseSalary, capHit: y.baseSalary, taxHit: y.baseSalary,
        guaranteeType: 'FULL', guaranteeAmount: y.baseSalary, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
      const r = save.sqlite.prepare("UPDATE contract_extension SET resolution_state='RESOLVED', resolved_schedule=?, financial_authority_hash=?, resolved_at=? WHERE id=? AND resolution_state=?")
        .run(JSON.stringify(schedule), a.hash, asOf, c.id, c.resolutionState);
      if (r.changes !== 1) throw new Error('Extension settlement compare-and-set failed');
      const check = readAcceptedCommitments(save, { contractId: c.contractId });
      if (check.blockers.length || !check.commitments.some(x => x.id === c.id && x.resolutionState === 'RESOLVED'))
        throw new SettlementBlocked(check.blockers.length ? check.blockers.map(b => ({ code: b.code, detail: b.detail })) : [{ code: 'EXTENSION_COMMITMENT_INVALID', detail: 'Settled obligation not readable' }]);
    })();
  } catch (error) {
    // The savepoint rolled back every row. A transaction-level rollback must abort the caller.
    if (!save.sqlite.inTransaction) throw error;
    if (error instanceof SettlementBlocked) return save.sqlite.transaction(() => setBlocked([{ code: 'EXTENSION_SETTLEMENT_REJECTED_BY_BOOKS', detail: error.message }]))();
    return done('ERROR', c.resolutionState, [{ code: 'EXTENSION_SETTLEMENT_ERROR', detail: (error instanceof Error ? error.message : String(error)).slice(0, 512) }]);
  }
  return done('RESOLVED', 'RESOLVED');
}

/**
 * Settle every accepted, unterminated extension whose first season has arrived (firstSeason <= season), each in
 * its own savepoint. Must run inside the caller's write transaction. Never throws for one commitment's failure.
 */
export function reconcileAcceptedExtensionsInTransaction(save: SaveHandle, season: number, opts: SettlementOptions = {}): ExtensionSettlementResult[] {
  if (!save.sqlite.inTransaction) throw new Error('Extension settlement must run inside a write transaction');
  if (!Number.isSafeInteger(season) || season <= 0) throw new Error('Extension settlement requires a positive integer season');
  const read = readAcceptedCommitments(save);
  if (!read.commitments.length) return [];
  const asOf = opts.asOf ?? extensionClock(save.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()!.d).evidenceAsOf;
  const invalid = new Set(read.blockers.map(b => b.extensionId));
  const out: ExtensionSettlementResult[] = [];
  for (const c of read.commitments) {
    if (c.terminated || c.firstSeason > season || invalid.has(c.id)) continue;
    try { out.push(settleOne(save, c, asOf, opts)); }
    catch (error) {
      if (!save.sqlite.inTransaction) throw error;
      out.push({ extensionId: c.id, contractId: c.contractId, playerId: c.playerId, firstSeason: c.firstSeason, before: c.resolutionState, after: c.resolutionState, outcome: 'ERROR',
        diagnostics: [{ code: 'EXTENSION_SETTLEMENT_ERROR', detail: (error instanceof Error ? error.message : String(error)).slice(0, 512) }] });
    }
  }
  return out;
}
