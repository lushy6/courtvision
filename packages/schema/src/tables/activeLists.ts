import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, money, ref, seasonCol } from '../columns.js';
import { game } from './games.js';
import { team } from './league.js';
import { player } from './people.js';

/**
 * Task 4A: official game Active Lists, two-way usage evidence and unilateral conversion receipts.
 * All tables are ADDITIVE (schema step `ACTIVE_LIST_SCHEMA_VERSION`). Receipts are immutable; caches
 * reconcile to opening evidence plus receipts. `roster_slot.two_way_active_games` stays a display cache.
 *
 * Integration: written as v8 with v7 reserved; v7 was unclaimed at integration, so renumbered to v7.
 */
export const ACTIVE_LIST_SCHEMA_VERSION = 7;

export const USAGE_EVIDENCE_STATES = ['COMPLETE', 'LOWER_BOUND', 'UNKNOWN'] as const;
export const OFFICIAL_PURPOSES = ['REGULAR_SEASON', 'PLAY_IN', 'PLAYOFFS'] as const;
export const LIST_DESIGNATIONS = ['ACTIVE', 'INACTIVE', 'TWO_WAY_LIST', 'NOT_WITH_TEAM'] as const;
export const GAME_LIFECYCLES = ['PRE_TIPOFF', 'IN_PROGRESS', 'FINAL'] as const;
export const GAME_CLOCK_SOURCES = ['OFFICIAL', 'SIMULATED_SCHEDULE'] as const;
export const LIST_SELECTION_SOURCES = ['STAFF', 'USER', 'LIVE'] as const;
export const USAGE_COVERAGE_SOURCES = ['SIMULATED_FROM_OPENING', 'GAME_CONVENTION'] as const;

/**
 * One row per season whose two-way usage is counted by this save's own receipts from `coverage_start`.
 * SIMULATED_FROM_OPENING: the save created the schedule and plays from the opener. GAME_CONVENTION
 * (ruling 4A5): a pre-4A / migrated save seeds every two-way at 0 used from the first processed day,
 * with the allowance prorated from that day. Membership before the import date is SIMULATED history,
 * never verified League actives.
 */
export const twoWayUsageCoverage = sqliteTable('two_way_usage_coverage', {
  season: seasonCol().primaryKey(),
  source: enumCol('source', USAGE_COVERAGE_SOURCES).notNull(),
  coverageStart: isoDate('coverage_start').notNull(),
  recordedOn: isoDate('recorded_on').notNull(),
});

/** Trusted opening evidence + signed-term allowance lineage per player-season (identity follows the player). */
export const playerTwoWaySeasonUsage = sqliteTable('player_two_way_season_usage', {
  season: seasonCol().notNull(),
  playerId: ref('player_id').notNull().references(() => player.personId),
  openingUsed: int('opening_used'),
  state: enumCol('state', USAGE_EVIDENCE_STATES).notNull(),
  source: ref('source').notNull(),
  /** Receipts after this date add to `opening_used`. */
  cutoffDate: isoDate('cutoff_date').notNull(),
  /** First two-way signing date this season that set the allowance (trade/re-sign never reset it). */
  signingDate: isoDate('signing_date'),
  allowance: int('allowance'),
  allowanceSource: ref('allowance_source'),
}, (t) => [primaryKey({ columns: [t.season, t.playerId] })]);

/** Trusted opening under-15 aggregate evidence per team-season (charges stay with the charged team). */
export const teamTwoWaySeasonUsage = sqliteTable('team_two_way_season_usage', {
  season: seasonCol().notNull(),
  teamId: ref('team_id').notNull().references(() => team.id),
  openingUsed: int('opening_used'),
  state: enumCol('state', USAGE_EVIDENCE_STATES).notNull(),
  source: ref('source').notNull(),
  cutoffDate: isoDate('cutoff_date').notNull(),
}, (t) => [primaryKey({ columns: [t.season, t.teamId] })]);

/** Immutable per-team list receipt written in the same transaction as the FINAL result. */
export const gameRosterCommit = sqliteTable('game_roster_commit', {
  gameId: ref('game_id').notNull().references(() => game.id),
  teamId: ref('team_id').notNull().references(() => team.id),
  season: seasonCol().notNull(),
  date: isoDate('date').notNull(),
  purpose: enumCol('purpose', OFFICIAL_PURPOSES).notNull(),
  ruleVersion: ref('rule_version').notNull(),
  /** sha256 of the plan fingerprint (the list's expectedVersion). */
  inputHash: ref('input_hash').notNull(),
  selection: enumCol('selection', LIST_SELECTION_SOURCES).notNull(),
  activeIds: json<string[]>('active_ids').notNull(),
  playingIds: json<string[]>('playing_ids').notNull(),
  designations: json<{ playerId: string; contractId: string; designation: string; canPlay: boolean; reasonCodes: string[] }[]>('designations').notNull(),
  standardContracts: int('standard_contracts').notNull(),
  twoWayCharges: json<{ playerId: string; playerBefore: number; playerLimit: number; under15Charge: number }[]>('two_way_charges').notNull(),
  teamUnder15Before: int('team_under15_before'),
  teamUnder15After: int('team_under15_after'),
  listReasonCodes: json<string[]>('list_reason_codes').notNull(),
  warnings: json<{ code: string; detail: string }[]>('warnings').notNull(),
  /** Coverage provenance of the charges (e.g. SIMULATED_FROM_OPENING); never official League history. */
  provenance: ref('provenance').notNull(),
}, (t) => [primaryKey({ columns: [t.gameId, t.teamId] }), index('game_roster_commit_team_season_idx').on(t.teamId, t.season)]);

/** One row per listed roster player per game; PK prevents one player on both sides. */
export const gameRosterMember = sqliteTable('game_roster_member', {
  gameId: ref('game_id').notNull().references(() => game.id),
  playerId: ref('player_id').notNull().references(() => player.personId),
  teamId: ref('team_id').notNull().references(() => team.id),
  season: seasonCol().notNull(),
  designation: enumCol('designation', LIST_DESIGNATIONS).notNull(),
  contractId: ref('contract_id').notNull(),
  contractKind: ref('contract_kind').notNull(),
  canPlay: bool('can_play').notNull(),
  /** 1 when this ACTIVE two-way appearance counts toward the player's ceiling. */
  playerCharge: int('player_charge').notNull(),
  under15Charge: int('under15_charge').notNull(),
}, (t) => [
  primaryKey({ columns: [t.gameId, t.playerId] }),
  index('game_roster_member_player_season_idx').on(t.playerId, t.season),
  index('game_roster_member_team_season_idx').on(t.teamId, t.season),
]);

/** Duty-list evidence for temporary-11 limits, including game-free dates (rows only for short days). */
export const teamActiveListDay = sqliteTable('team_active_list_day', {
  season: seasonCol().notNull(),
  teamId: ref('team_id').notNull().references(() => team.id),
  date: isoDate('date').notNull(),
  eligibleMembers: int('eligible_members').notNull(),
  shortfall: bool('shortfall').notNull(),
  source: ref('source').notNull(),
}, (t) => [primaryKey({ columns: [t.season, t.teamId, t.date] })]);

/** Official start/lifecycle evidence; absent row = PRE_TIPOFF on the stored schedule date. */
export const gameClock = sqliteTable('game_clock', {
  gameId: ref('game_id').primaryKey().references(() => game.id),
  season: seasonCol().notNull(),
  purpose: enumCol('purpose', OFFICIAL_PURPOSES).notNull(),
  scheduledStartAt: isoDate('scheduled_start_at'),
  lifecycle: enumCol('lifecycle', GAME_LIFECYCLES).notNull(),
  clockSource: enumCol('clock_source', GAME_CLOCK_SOURCES).notNull(),
  /** Simulation date the game tipped off (live start or simulated tipoff); never a wall clock. */
  tipoffDate: isoDate('tipoff_date'),
  finalDate: isoDate('final_date'),
});

/** The owner's saved list choice for a PRE_TIPOFF game (no charges until the game is final). */
export const activeListChoice = sqliteTable('active_list_choice', {
  gameId: ref('game_id').notNull().references(() => game.id),
  teamId: ref('team_id').notNull().references(() => team.id),
  activeIds: json<string[]>('active_ids').notNull(),
  /** sha256 of the resolved plan fingerprint when saved. */
  planHash: ref('plan_hash').notNull(),
  idempotencyKey: ref('idempotency_key').notNull(),
  requestHash: ref('request_hash').notNull(),
  savedOn: isoDate('saved_on').notNull(),
}, (t) => [primaryKey({ columns: [t.gameId, t.teamId] })]);

/** Immutable unilateral conversion receipt (II §11(f)). */
export const twoWayConversion = sqliteTable('two_way_conversion', {
  id: idPk(),
  season: seasonCol().notNull(),
  teamId: ref('team_id').notNull().references(() => team.id),
  playerId: ref('player_id').notNull().references(() => player.personId),
  predecessorContractId: ref('predecessor_contract_id').notNull(),
  successorContractId: ref('successor_contract_id').notNull(),
  mode: ref('mode').notNull(),
  idempotencyKey: ref('idempotency_key').notNull(),
  requestHash: ref('request_hash').notNull(),
  quoteHash: ref('quote_hash').notNull(),
  quote: json<Record<string, unknown>>('quote').notNull(),
  originalTerm: json<{ season: number; baseSalary: number; guaranteeType: string; guaranteeAmount: number }[]>('original_term').notNull(),
  effectiveDate: isoDate('effective_date').notNull(),
  noticeClockSource: enumCol('notice_clock_source', GAME_CLOCK_SOURCES).notNull(),
  currentSeasonStandardPay: money('current_season_standard_pay').notNull(),
  currentSeasonTwoWayPay: money('current_season_two_way_pay').notNull(),
  ruleVersion: ref('rule_version').notNull(),
  ledgerId: ref('ledger_id').notNull(),
}, (t) => [
  uniqueIndex('two_way_conversion_idempotency_uq').on(t.idempotencyKey),
  uniqueIndex('two_way_conversion_predecessor_uq').on(t.predecessorContractId),
]);

export const ACTIVE_LIST_TABLES = [
  twoWayUsageCoverage, playerTwoWaySeasonUsage, teamTwoWaySeasonUsage, gameRosterCommit, gameRosterMember,
  teamActiveListDay, gameClock, activeListChoice, twoWayConversion,
] as const;

/** Receipt immutability; IF NOT EXISTS so migration 0 and the additive step agree. */
export const ACTIVE_LIST_DDL = `
${['game_roster_commit', 'game_roster_member', 'two_way_conversion'].flatMap((table) => ['UPDATE', 'DELETE'].map((operation) =>
  `CREATE TRIGGER IF NOT EXISTS ${table}_immutable_${operation.toLowerCase()} BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'immutable ${table} receipt'); END;`)).join('\n')}
`;
