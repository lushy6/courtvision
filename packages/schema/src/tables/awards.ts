import { sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { enumCol, idPk, isoDate, json, ref, seasonCol } from '../columns.js';

/** Season-award run status. NOT_RECOGNIZED_PARTIAL_SEASON: save created after the opener (R4, PROVISIONAL). */
/** NOT_RECOGNIZED_PARTIAL_SEASON is legacy only (R4); U11 votes partial seasons as RECOGNIZED with a GAME partial label. */
export const SEASON_AWARD_RUN_STATUSES = ['RECOGNIZED', 'NOT_RECOGNIZED_PARTIAL_SEASON'] as const;
export type SeasonAwardRunStatus = (typeof SEASON_AWARD_RUN_STATUSES)[number];

/** One compact pool entry per player with a REGULAR_SEASON FINAL log in the season (R6). */
export interface SeasonAwardPoolEntry {
  playerId: string;
  /** Team with most of his regular-season deciseconds (ties: lowest team id). */
  primaryTeamId: string;
  loggedGames: number;
  fullGames: number;
  nearMissGames: number;
  nearMissUsed: number;
  status: 'ELIGIBLE' | 'INELIGIBLE' | 'INSUFFICIENT_EVIDENCE' | 'NOT_FINAL';
  route: string | null;
  /** Integer milli-points (GAME_SEASON_AWARD_VOTING_V1, PROVISIONAL). Recorded for every pool entry; only ELIGIBLE players rank. */
  mvpScore: number;
  dpoyScore: number;
  /** Seeded tie keys (sha256 hex); present only for ELIGIBLE players. */
  tieKeys: { MVP: string; DPOY: string; ALL_NBA: string } | null;
  participationEvidenceId: string | null;
  /** Sum of 100 integer micro-point score ballots; divide by 100 for the mean. U8. */
  ballots?: Partial<Record<'MVP'|'DPOY'|'ALL_NBA', {scoreMicroPointSum:number;voterCount:number;priorWinStreak:number;fatigueBasisPoints:number}>>;
}
export interface SeasonAwardResults {
  [type: string]: { playerIds: string[]; accoladeIds: string[]; skipped: { playerId: string; reason: string }[] };
}

/** Immutable season-award run receipt (schema v6). Never a ballot store; the legacy `award` table stays unused. */
export const seasonAwardRun = sqliteTable('season_award_run', {
  /** Deterministic `award-run:v1:<season>:<model>`. */
  id: idPk(),
  /** Historical seasons allowed: no FK. */
  season: seasonCol().notNull(),
  modelVersion: ref('model_version').notNull(),
  label: ref('label').notNull(),
  seedKey: ref('seed_key').notNull(),
  inputDigest: ref('input_digest').notNull(),
  status: enumCol('status', SEASON_AWARD_RUN_STATUSES).notNull(),
  effectiveAt: isoDate('effective_at').notNull(),
  pool: json<SeasonAwardPoolEntry[]>('pool').notNull(),
  results: json<SeasonAwardResults>('results').notNull(),
  coverageEvidenceIds: json<string[]>('coverage_evidence_ids').notNull(),
}, t => [uniqueIndex('season_award_run_season_model_uq').on(t.season, t.modelVersion)]);

/** Immutability triggers; IF NOT EXISTS so fresh creation (migration 0) and the v6 step agree. */
export const SEASON_AWARD_RUN_DDL = `
${['UPDATE', 'DELETE'].map(operation => `CREATE TRIGGER IF NOT EXISTS season_award_run_immutable_${operation.toLowerCase()} BEFORE ${operation} ON season_award_run BEGIN SELECT RAISE(ABORT, 'immutable season award run'); END;`).join('\n')}
`;
