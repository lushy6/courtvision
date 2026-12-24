import { index, sqliteTable, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { enumCol, idPk, int, isoDate, json, ref, seasonCol } from '../columns.js';
import { contract } from './contracts.js';
import { player } from './people.js';
import { team } from './league.js';

/** Persistence contracts live here; schema never imports the CBA runtime. */
export type ExtensionJson = null | boolean | number | string | ExtensionJson[] | { [key: string]: ExtensionJson };
export type ExtensionSnapshot = { version: 1; data: { [key: string]: ExtensionJson } };
export const CBA_EVIDENCE_KINDS = ['CONTRACT_HISTORY', 'SERVICE_HISTORY', 'ESTIMATED_AVERAGE', 'EXTENSION_WINDOWS', 'AWARD_HISTORY_COVERAGE', 'AWARD_PARTICIPATION', 'AWARD_EXCEPTION', 'MINIMUM_SALARY'] as const;
export type CbaEvidenceKind = typeof CBA_EVIDENCE_KINDS[number];
export interface EvidenceCoverage {
  firstSeason: number;
  through: string;
  originalTerm: boolean;
  latestExtendedTerm: boolean;
  movements: boolean;
  renegotiations: boolean;
  options: boolean;
}
export type EvidenceContractYear = {
  season: number;
  baseSalary: number;
  capHit: number;
  taxHit: number;
  guaranteeType: 'FULL' | 'PARTIAL' | 'NONE';
  guaranteeAmount: number;
  optionType: 'NONE' | 'PLAYER' | 'TEAM' | 'ETO' | 'ROOKIE_TEAM_OPTION';
  optionExercised: boolean | null;
  likelyBonus: number;
  unlikelyBonus: number;
};
/** Immutable accepted dollars and source provenance; ownership follows contract.teamId. */
export type FixedExtensionAgreementV1 = {
  version: 1;
  data: {
    kind: 'STANDARD_VETERAN_FIXED'; playerId: string; contractId: string;
    negotiatingTeamId: string; firstSeason: number;
    execution: { at: string; onET: string; clockPolicy: 'EXTENSION_NOON_ET_V1' };
    originalTerm: { historyId: string; originalExecutedOn: string; originalTermSeasons: number[];
      latestExtension: null | { executedOn: string; termSeasons: number[] }; years: EvidenceContractYear[];
      /** 1C5b1: present only when the cited source is a verified labelled import baseline (years = sourced suffix). */
      sourcedTerm?: ExtensionSourcedTermMarker };
    firstYearTerms: { kind: 'FIXED'; amount: number };
    agreedYears: EvidenceContractYear[];
    adjustmentPolicy: 'CBA_2023_FIXED_EXTENSION_START_RECONCILIATION_V1';
    evidenceIds: string[]; validationInputHash: string;
  };
};
/** Fixed rookie acceptance uses the same dollars/provenance envelope, with its own original-option rules. */
export type RookieFixedExtensionAgreementV1 = Omit<FixedExtensionAgreementV1, 'data'> & { data: Omit<FixedExtensionAgreementV1['data'], 'kind'> & { kind: 'ROOKIE_FIXED' } };
export type FixedExtensionAgreement = FixedExtensionAgreementV1 | RookieFixedExtensionAgreementV1;
/** One immutable accolade row exactly as cited at execution (persisted millisecond instants). */
export type ExtensionAwardSnapshotEntry = {
  id: string; playerId: string; season: number; type: typeof MAX_AWARD_TYPES[number]; awardedAt: string;
  recognition: 'OFFICIAL_FINAL' | 'SIMULATED_FINAL' | 'PENDING' | 'REVOKED'; evidenceId: string; sourceRef: string;
  eligibility: AccoladeEligibility; supersedesId: string | null;
};
/**
 * 1C3 designated-veteran percentage agreement (no migration: v6 DESIGNATED/DESIGNATED_ONE_YEAR). The legal
 * promise is the cap percentage plus ratios; it carries NO dollar schedule. Provisional dollars live only in the
 * separately typed acceptance-forecast receipt (contract_extension.validation_snapshot.data.acceptanceForecast).
 */
export type DesignatedPercentExtensionAgreementV1 = {
  version: 1;
  data: Omit<FixedExtensionAgreementV1['data'], 'kind' | 'firstYearTerms' | 'agreedYears' | 'adjustmentPolicy'> & {
    kind: 'DESIGNATED_VETERAN_PERCENT';
    firstYearTerms: { kind: 'DV_PERCENT'; basisPoints: number };
    percentageYears: { season: number; relativeToFirstYearBasisPoints: number; option: 'NONE'; guarantee: 'FULL' }[];
    qualifyingAwardIds: string[];
    awardSnapshot: { asOf: string; coverageId: string; completeSeasons: number[]; awards: ExtensionAwardSnapshotEntry[] };
    adjustmentPolicy: 'CBA_2023_DV_PERCENT_START_RESOLUTION_V1';
  };
};
/**
 * 1C4 rookie-scale percentage agreement (no migration: v5/v6 ROOKIE kind already exists). The promise is 25% of
 * the start cap, or `higherBasisPoints` (<=30%) if the player meets a higher-max criterion established from the
 * award history gathered at the rollover into the first season. No dollar schedule and no award snapshot: the
 * contingency is resolved once, at settlement. Provisional dollars live only in the acceptance-forecast receipt.
 */
export type RookiePercentExtensionAgreementV1 = {
  version: 1;
  data: Omit<FixedExtensionAgreementV1['data'], 'kind' | 'firstYearTerms' | 'agreedYears' | 'adjustmentPolicy'> & {
    kind: 'ROOKIE_SCALE_PERCENT';
    firstYearTerms: { kind: 'ROOKIE_PERCENT'; baseBasisPoints: 2500; higherBasisPoints: number; qualification: 'ANY_HIGHER_MAX_CRITERION' };
    percentageYears: { season: number; relativeToFirstYearBasisPoints: number; option: 'NONE'; guarantee: 'FULL' }[];
    awardResolutionPolicy: 'ROLLOVER_AWARD_HISTORY_AT_START_YEAR_V1';
    adjustmentPolicy: 'CBA_2023_ROOKIE_PERCENT_START_RESOLUTION_V1';
  };
};
export type PercentExtensionAgreement = DesignatedPercentExtensionAgreementV1 | RookiePercentExtensionAgreementV1;
export type ExtensionAgreement = FixedExtensionAgreement | PercentExtensionAgreement;
export type FixedExtensionOriginalTermSnapshotV1 = {
  version: 1; data: { playerId: string; contractId: string; originalTerm: FixedExtensionAgreementV1['data']['originalTerm'] };
};
/** 1C5b1 producer provenance (JSON payload only; no DDL). Metadata alone grants no authority: the row's receipt does. */
export type ExtensionProducerProvenance =
  | { model: 'GAME_IMPORT_BASELINE_ELIGIBILITY_V1'; classification: 'SECONDARY_USER_APPROVED'; convention: 'GAME_CONVENTION'; label: string }
  | { model: 'GAME_NATIVE_CONTRACT_HISTORY_V1'; classification: 'GAME_SIMULATION'; convention: 'GAME_CONVENTION'; label: string };
export type ExtensionImportBaseline = {
  model: 'GAME_IMPORT_BASELINE_ELIGIBILITY_V1'; firstSourcedSeason: number; elapsedTermYears: 'UNSOURCED';
  executionDateBasis: 'IMPORTED_MOST_RECENT_DATE' | 'GAME_FALLBACK_JULY_1'; originalTermBasis: 'GAME_IMPORTED_CURRENT_TERM_V1';
  dvTeamHistory: 'SOURCED_CONVENTION' | 'UNSOURCED';
  /** U5 current-season / U13 pre-save-deadline rookie option years treated as EXERCISED while the saved outcome is unrecorded. */
  conventionExercisedOptionSeasons: number[];
};
export type ExtensionSourcedTermMarker = { model: 'GAME_IMPORT_BASELINE_ELIGIBILITY_V1'; firstSourcedSeason: number; elapsedTermYears: 'UNSOURCED'; conventionExercisedOptionSeasons: number[] };
export interface ContractHistoryPayload {
  playerId: string;
  teamId: string;
  originalExecutedOn: string;
  originalTermSeasons: number[];
  latestExtension: null | { executedOn: string; termSeasons: number[] };
  latestRenegotiation: null | { executedOn: string; maxSalaryIncreaseBasisPoints: number };
  etoExercised: boolean;
  optionResolution: { kind: 'NO_OPTION' } | { kind: 'EXERCISED' | 'DECLINED_WITH_EXTENSION'; season: number; decidedAt: string; ref: string } | { kind: 'UNKNOWN'; reason: string };
  firstContractTeamId: string;
  firstContractSeason: number;
  movements: { at: string; season: number; fromTeamId: string; toTeamId: string; kind: 'TRADE' | 'WAIVER_CLAIM' | 'FREE_AGENT' | 'OTHER' }[];
  completionBird: 'FULL_BIRD' | 'NOT_FULL_BIRD';
  isCurrentUnterminatedContract: boolean;
  priorSeasonOpeners: { season: number; date: string; ref: string }[];
  coverage: EvidenceCoverage;
  /** Complete current original/latest-extended term, including elapsed seasons (a verified baseline: its sourced suffix only). */
  termYears: EvidenceContractYear[];
  provenance?: ExtensionProducerProvenance;
  baseline?: ExtensionImportBaseline;
}
export interface CbaEvidencePayloads {
  MINIMUM_SALARY: { contractFirstSeason: number; payableSeason: number; contractYear: number; yos: number; amount: number; scaleRef: string };
  CONTRACT_HISTORY: ContractHistoryPayload;
  SERVICE_HISTORY: { playerId: string; yosAtSigning: number; yosAtExtensionStart: number | null; completionBird: 'FULL_BIRD' | 'NOT_FULL_BIRD' | 'UNKNOWN'; firstSeason: number; through: string; creditPolicyRef: string; provenance?: ExtensionProducerProvenance };
  ESTIMATED_AVERAGE: { season: number; amount: number };
  EXTENSION_WINDOWS: { offseasonStartAt: string; regularSeasonStartAt: string; rookieExtensionOpenAt: string; rookieExtensionCloseAt: string; lastCompletedRegularSeason: number; calendarVersion: string };
  AWARD_HISTORY_COVERAGE: { playerId: string; completeSeasons: number[] };
  AWARD_PARTICIPATION: { playerId: string; season: number; completeThrough: string; regularSeasonComplete: boolean; games: { gameId: string; season: number; completedAt: string; seasonType: 'REGULAR_SEASON'; playerMinutesDs: number }[] };
  AWARD_EXCEPTION: { playerId: string; season: number; kind: 'SEASON_ENDING_INJURY' | 'GRIEVANCE' | 'EXTRAORDINARY'; status: 'PENDING' | 'UPHELD' | 'DENIED'; decidedAt: string | null; decisionRef: string; occurredAt: string | null; jointlySelectedPhysicianConfirmedUnableThroughMay31: boolean | null; qualifyingGamesBeforeInjury: number | null; teamGamesBeforeInjury: number | null };
}
export type CbaEvidencePayload = CbaEvidencePayloads[CbaEvidenceKind];
export const EXTENSION_KINDS = ['VETERAN', 'DESIGNATED', 'ROOKIE'] as const;
export const MAX_AWARD_TYPES = ['MVP', 'DPOY', 'ALL_NBA_1', 'ALL_NBA_2', 'ALL_NBA_3'] as const;
export type AccoladeEligibility = { kind: 'LEGACY_PRE_2023' | 'OFFICIAL_FINAL_AWARD' } | { kind: 'EVALUATED'; result: { eligible: boolean; status: 'ELIGIBLE' | 'INELIGIBLE' | 'INSUFFICIENT_EVIDENCE' | 'NOT_FINAL'; route: string | null; qualifyingGames: number | null; fullMinutesGames: number | null; nearMissGamesUsed: number | null; violations: { code: string; kind: string; detail: string }[] } };

export const cbaEvidence = sqliteTable('cba_evidence', {
  id: idPk(), kind: enumCol('kind', CBA_EVIDENCE_KINDS).notNull(), subjectId: ref('subject_id').notNull(),
  contractId: ref('contract_id').references(() => contract.id), season: seasonCol(),
  status: enumCol('status', ['KNOWN', 'UNKNOWN']).notNull(), payloadVersion: int('payload_version').notNull().default(1),
  payload: json<CbaEvidencePayload | null>('payload'), reason: ref('reason'),
  sourceKind: enumCol('source_kind', ['TRUSTED_IMPORT', 'SIMULATION', 'RULE_CALENDAR']).notNull(),
  sourceRef: ref('source_ref').notNull(), sourceDigest: ref('source_digest').notNull(),
  recordedAt: isoDate('recorded_at').notNull(), effectiveAt: isoDate('effective_at').notNull(),
  supersedesId: ref('supersedes_id').references((): AnySQLiteColumn => cbaEvidence.id),
}, t => [index('cba_evidence_identity_effective_idx').on(t.kind,t.subjectId,t.season,t.effectiveAt), uniqueIndex('cba_evidence_supersedes_uq').on(t.supersedesId)]);

export const playerAccolade = sqliteTable('player_accolade', {
  id: idPk(), playerId: ref('player_id').notNull().references(() => player.personId), season: seasonCol().notNull(),
  type: enumCol('type', MAX_AWARD_TYPES).notNull(), awardedAt: isoDate('awarded_at').notNull(),
  recognition: enumCol('recognition', ['OFFICIAL_FINAL', 'SIMULATED_FINAL', 'PENDING', 'REVOKED']).notNull(),
  evidenceId: ref('evidence_id').notNull().references(() => cbaEvidence.id), eligibility: json<AccoladeEligibility>('eligibility').notNull(),
  supersedesId: ref('supersedes_id').references((): AnySQLiteColumn => playerAccolade.id),
}, t => [index('player_accolade_player_season_idx').on(t.playerId,t.season), uniqueIndex('player_accolade_supersedes_uq').on(t.supersedesId)]);

export const extensionOffer = sqliteTable('extension_offer', {
  id: idPk(), teamId: ref('team_id').notNull().references(() => team.id), playerId: ref('player_id').notNull().references(() => player.personId), contractId: ref('contract_id').notNull().references(() => contract.id),
  kind: enumCol('kind', EXTENSION_KINDS).notNull(), status: enumCol('status', ['PENDING', 'ACCEPTED', 'REJECTED', 'WITHDRAWN', 'VOID', 'LAPSED']).notNull(),
  createdAt: isoDate('created_at').notNull(), respondOn: isoDate('respond_on').notNull(), expiresAt: isoDate('expires_at').notNull(),
  idempotencyKey: ref('idempotency_key').notNull(), requestHash: ref('request_hash').notNull(), stateVersion: ref('state_version').notNull(),
  proposal: json<ExtensionSnapshot>('proposal').notNull(), evidenceIds: json<string[]>('evidence_ids').notNull(), inputHash: ref('input_hash').notNull(), ruleVersion: ref('rule_version').notNull(), modelVersion: ref('model_version').notNull(),
  originalTermSnapshot: json<ExtensionSnapshot>('original_term_snapshot').notNull(), responseSnapshot: json<ExtensionSnapshot>('response_snapshot'), validationSnapshot: json<ExtensionSnapshot>('validation_snapshot'), acceptanceReceipt: json<ExtensionSnapshot>('acceptance_receipt'),
}, t => [uniqueIndex('extension_offer_team_idempotency_uq').on(t.teamId,t.idempotencyKey), index('extension_offer_contract_status_idx').on(t.contractId,t.status)]);

export const contractExtension = sqliteTable('contract_extension', {
  id: idPk(), offerId: ref('offer_id').notNull().unique().references(() => extensionOffer.id), contractId: ref('contract_id').notNull().references(() => contract.id), kind: enumCol('kind', EXTENSION_KINDS).notNull(),
  executedAt: isoDate('executed_at').notNull(), executedOnET: isoDate('executed_on_et').notNull(), firstSeason: seasonCol('first_season').notNull(),
  agreedTerms: json<ExtensionSnapshot>('agreed_terms').notNull(), originalTermSnapshot: json<ExtensionSnapshot>('original_term_snapshot').notNull(), validationSnapshot: json<ExtensionSnapshot>('validation_snapshot').notNull(), evidenceIds: json<string[]>('evidence_ids').notNull(),
  resolutionState: enumCol('resolution_state', ['PENDING_START_YEAR', 'RESOLVED', 'BLOCKED']).notNull(), resolvedSchedule: json<EvidenceContractYear[]>('resolved_schedule'), financialAuthorityHash: ref('financial_authority_hash'), resolvedAt: isoDate('resolved_at'),
}, t => [index('contract_extension_contract_first_season_idx').on(t.contractId,t.firstSeason)]);

export const contractTradeRestriction = sqliteTable('contract_trade_restriction', {
  id: idPk(), contractId: ref('contract_id').notNull().references(() => contract.id), playerId: ref('player_id').notNull().references(() => player.personId),
  kind: enumCol('kind', ['EXTENSION_SIX_MONTHS', 'DESIGNATED_ONE_YEAR']).notNull(), effectiveAt: isoDate('effective_at').notNull(), eligibleOnET: isoDate('eligible_on_et').notNull(),
  sourceExtensionId: ref('source_extension_id').notNull().references(() => contractExtension.id), evidenceIds: json<string[]>('evidence_ids').notNull(), ruleVersion: ref('rule_version').notNull(),
}, t => [uniqueIndex('contract_trade_restriction_source_kind_uq').on(t.sourceExtensionId,t.kind), index('contract_trade_restriction_contract_idx').on(t.contractId)]);

export const extensionDecision = sqliteTable('extension_decision', {
  id: idPk(), playerId: ref('player_id').notNull().references(() => player.personId), teamId: ref('team_id').notNull().references(() => team.id), contractId: ref('contract_id').notNull().references(() => contract.id),
  decisionDate: isoDate('decision_date').notNull(), modelVersion: ref('model_version').notNull(), seedKey: ref('seed_key').notNull(), inputHash: ref('input_hash').notNull(),
  willingnessInputs: json<ExtensionSnapshot>('willingness_inputs').notNull(), draw: json<ExtensionSnapshot>('draw').notNull(), decision: enumCol('decision', ['ACCEPT', 'REJECT', 'NO_OFFER']).notNull(),
  offerId: ref('offer_id').references(() => extensionOffer.id), responseReasons: json<string[]>('response_reasons').notNull(),
}, t => [uniqueIndex('extension_decision_epoch_uq').on(t.playerId,t.contractId,t.decisionDate,t.modelVersion)]);

/** Narrow SQLite invariants not supported by tableDdl's index serializer. Reused by fresh/v5 creation. */
export const EXTENSION_AUTHORITY_DDL = `
CREATE UNIQUE INDEX IF NOT EXISTS extension_offer_pending_contract_uq ON extension_offer(contract_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS player_accolade_root_uq ON player_accolade(player_id, season, type) WHERE supersedes_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cba_evidence_root_uq ON cba_evidence(kind, subject_id, COALESCE(contract_id,''), COALESCE(season,-1)) WHERE supersedes_id IS NULL;
${['cba_evidence','player_accolade'].flatMap(name => ['UPDATE','DELETE'].map(operation => `CREATE TRIGGER IF NOT EXISTS ${name}_immutable_${operation.toLowerCase()} BEFORE ${operation} ON ${name} BEGIN SELECT RAISE(ABORT, 'immutable authority revision'); END;`)).join('\n')}
CREATE TRIGGER IF NOT EXISTS cba_evidence_shape BEFORE INSERT ON cba_evidence BEGIN
 SELECT CASE WHEN NEW.payload_version != 1 OR (NEW.status = 'KNOWN' AND (NEW.payload IS NULL OR NOT json_valid(NEW.payload) OR NEW.payload = 'null' OR NEW.reason IS NOT NULL)) OR (NEW.status = 'UNKNOWN' AND (NEW.payload IS NOT NULL AND NEW.payload != 'null' OR NEW.reason IS NULL OR length(trim(NEW.reason)) = 0)) THEN RAISE(ABORT,'invalid evidence status/payload') END;
 SELECT CASE WHEN NEW.supersedes_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cba_evidence p WHERE p.id = NEW.supersedes_id AND p.kind = NEW.kind AND p.subject_id = NEW.subject_id AND p.contract_id IS NEW.contract_id AND p.season IS NEW.season AND p.effective_at <= NEW.effective_at) THEN RAISE(ABORT,'invalid evidence revision identity') END;
END;
CREATE TRIGGER IF NOT EXISTS player_accolade_authority_chronology BEFORE INSERT ON player_accolade WHEN NEW.supersedes_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM player_accolade p JOIN cba_evidence pe ON pe.id = p.evidence_id JOIN cba_evidence ne ON ne.id = NEW.evidence_id WHERE p.id = NEW.supersedes_id AND pe.effective_at <= ne.effective_at AND pe.recorded_at <= ne.recorded_at) THEN RAISE(ABORT,'invalid accolade authority chronology') END;
END;
CREATE TRIGGER IF NOT EXISTS player_accolade_revision BEFORE INSERT ON player_accolade WHEN NEW.supersedes_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM player_accolade p WHERE p.id = NEW.supersedes_id AND p.player_id = NEW.player_id AND p.season = NEW.season AND p.type = NEW.type AND p.awarded_at <= NEW.awarded_at) THEN RAISE(ABORT,'invalid accolade revision identity') END;
END;
`;
