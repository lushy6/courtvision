import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, money, num, ref, seasonCol } from '../columns.js';
import {
  APRON_STATUSES,
  BIRD_RIGHTS_LEVELS,
  CAP_HOLD_KINDS,
  CONTRACT_TYPES,
  DEAD_MONEY_SOURCES,
  EXCEPTION_TYPES,
  FREE_AGENT_TYPES,
  GUARANTEE_TYPES,
  HARD_CAP_LEVELS,
  OFFER_SHEET_STATUSES,
  OPTION_TYPES,
  SIGNING_MECHANISMS,
  TEAM_CAP_STATUSES,
  WAIVER_RESULTS,
  type DataQualityMap,
  type SigningMechanism,
} from '../enums.js';
import { team } from './league.js';
import { player } from './people.js';
import { draftPick } from './picks.js';
import { trade } from './trades.js';

/** `cba` contract & cap tables (R2 Data Model, MASTER_SPEC §6.2). */

export const contract = sqliteTable(
  'contract',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    type: enumCol('type', CONTRACT_TYPES).notNull(),
    mechanism: enumCol('mechanism', SIGNING_MECHANISMS).notNull(),
    signedDate: isoDate('signed_date').notNull(),
    startSeason: seasonCol('start_season').notNull(),
    tradeKickerPct: num('trade_kicker_pct'),
    tradeKickerMaxAmount: money('trade_kicker_max_amount'),
    tradeKickerWaived: bool('trade_kicker_waived').notNull(),
    isDesignated: bool('is_designated').notNull(),
    conditionalMaxClause: bool('conditional_max_clause').notNull(),
    poisonPillActive: bool('poison_pill_active').notNull(),
    over38Adjust: bool('over38_adjust').notNull(),
    signedViaSignAndTrade: bool('signed_via_sign_and_trade').notNull(),
    offerSheetArenasAveraging: bool('offer_sheet_arenas_averaging').notNull(),
    /** Set when the contract ends early (waive, buyout, trade-and-release...). */
    terminatedDate: isoDate('terminated_date'),
    /** Last day of a dated term (10-day contracts signed in-game, CBA II §9(a)/(e)); null when the save has no sourced term. */
    termEnd: isoDate('term_end'),
    dataQuality: json<DataQualityMap>('data_quality'),
  },
  (t) => [index('contract_player_idx').on(t.playerId), index('contract_team_idx').on(t.teamId)],
);

/**
 * One row per contract season. `team_id` is denormalized from the contract so the
 * §6.3 hot path `contract_year(season, teamId)` is a single index scan.
 */
export const contractYear = sqliteTable(
  'contract_year',
  {
    id: idPk(),
    contractId: ref('contract_id')
      .notNull()
      .references(() => contract.id, { onDelete: 'cascade' }),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    baseSalary: money('base_salary').notNull(),
    capHit: money('cap_hit').notNull(),
    taxHit: money('tax_hit').notNull(),
    guaranteeType: enumCol('guarantee_type', GUARANTEE_TYPES).notNull(),
    guaranteeAmount: money('guarantee_amount').notNull(),
    guaranteeTriggerDates: json<string[]>('guarantee_trigger_dates'),
    optionType: enumCol('option_type', OPTION_TYPES).notNull(),
    optionDeadline: isoDate('option_deadline'),
    /** null = undecided */
    optionExercised: bool('option_exercised'),
    likelyBonus: money('likely_bonus').notNull(),
    unlikelyBonus: money('unlikely_bonus').notNull(),
    isReimbursedMin: bool('is_reimbursed_min').notNull(),
    leagueReimbursement: money('league_reimbursement'),
  },
  (t) => [
    uniqueIndex('contract_year_contract_season_uq').on(t.contractId, t.season),
    index('contract_year_season_team_idx').on(t.season, t.teamId),
  ],
);

export const capHold = sqliteTable(
  'cap_hold',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    /** Exactly one of playerId / pickId is set (CHECK not enforced; see README). */
    playerId: ref('player_id').references(() => player.personId),
    pickId: ref('pick_id').references(() => draftPick.id),
    kind: enumCol('kind', CAP_HOLD_KINDS).notNull(),
    amount: money('amount').notNull(),
    season: seasonCol().notNull(),
    renounced: bool('renounced').notNull(),
    renounceDate: isoDate('renounce_date'),
  },
  (t) => [index('cap_hold_team_season_idx').on(t.teamId, t.season)],
);

/** Exceptions incl. TPE and DPE subtypes as nullable columns (§6.2). */
export const capException = sqliteTable(
  'cap_exception',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    type: enumCol('type', EXCEPTION_TYPES).notNull(),
    season: seasonCol().notNull(),
    originalAmount: money('original_amount').notNull(),
    remainingAmount: money('remaining_amount').notNull(),
    createdDate: isoDate('created_date').notNull(),
    expiryDate: isoDate('expiry_date'),
    maxYears: int('max_years'),
    raisePct: num('raise_pct'),
    hardCapOnUse: enumCol('hard_cap_on_use', HARD_CAP_LEVELS).notNull(),
    /** Contract ids signed with this exception. */
    usedBy: json<string[]>('used_by').notNull(),
    // TPE
    sourceTradeId: ref('source_trade_id').references(() => trade.id),
    sourcePlayerId: ref('source_player_id').references(() => player.personId),
    isAggregated: bool('is_aggregated'),
    // DPE
    injuredPlayerId: ref('injured_player_id').references(() => player.personId),
    approvedDate: isoDate('approved_date'),
  },
  (t) => [index('cap_exception_team_season_idx').on(t.teamId, t.season)],
);

export const deadMoney = sqliteTable(
  'dead_money',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    contractId: ref('contract_id').references(() => contract.id),
    season: seasonCol().notNull(),
    amount: money('amount').notNull(),
    isStretched: bool('is_stretched').notNull(),
    source: enumCol('source', DEAD_MONEY_SOURCES).notNull(),
    setOffApplied: money('set_off_applied').notNull(),
  },
  (t) => [index('dead_money_team_season_idx').on(t.teamId, t.season)],
);

export const freeAgent = sqliteTable(
  'free_agent',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    season: seasonCol().notNull(),
    type: enumCol('type', FREE_AGENT_TYPES).notNull(),
    priorTeamId: ref('prior_team_id').references(() => team.id),
    birdLevel: enumCol('bird_level', BIRD_RIGHTS_LEVELS).notNull(),
    capHoldId: ref('cap_hold_id').references(() => capHold.id),
    signedContractId: ref('signed_contract_id').references(() => contract.id),
  },
  (t) => [uniqueIndex('free_agent_player_season_uq').on(t.playerId, t.season)],
);

export const qualifyingOffer = sqliteTable('qualifying_offer', {
  id: idPk(),
  freeAgentId: ref('free_agent_id')
    .notNull()
    .unique()
    .references(() => freeAgent.id, { onDelete: 'cascade' }),
  teamId: ref('team_id')
    .notNull()
    .references(() => team.id),
  amount: money('amount').notNull(),
  tenderedDate: isoDate('tendered_date').notNull(),
  withdrawDeadline: isoDate('withdraw_deadline'),
  withdrawn: bool('withdrawn').notNull(),
  /** null = pending */
  accepted: bool('accepted'),
});

/** Draft contract terms carried by an offer sheet. */
export interface ContractTermsDraft {
  type: string;
  mechanism: SigningMechanism;
  years: { season: number; baseSalary: number; guaranteeAmount: number; optionType: string }[];
  tradeKickerPct?: number;
}

export const offerSheet = sqliteTable(
  'offer_sheet',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    offeringTeamId: ref('offering_team_id')
      .notNull()
      .references(() => team.id),
    priorTeamId: ref('prior_team_id')
      .notNull()
      .references(() => team.id),
    terms: json<ContractTermsDraft>('terms').notNull(),
    signedDate: isoDate('signed_date').notNull(),
    matchDeadline: isoDate('match_deadline').notNull(),
    arenasProvision: bool('arenas_provision').notNull(),
    status: enumCol('status', OFFER_SHEET_STATUSES).notNull(),
  },
  (t) => [index('offer_sheet_player_idx').on(t.playerId)],
);

/** Per team-season cap/tax facts (R2 TeamSeasonSnapshot + per-season Team fields). */
export const teamSeasonSnapshot = sqliteTable(
  'team_season_snapshot',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    hardCapLevel: enumCol('hard_cap_level', HARD_CAP_LEVELS).notNull(),
    capStatus: enumCol('cap_status', TEAM_CAP_STATUSES),
    usedRoomThisSeason: bool('used_room_this_season').notNull(),
    endOfSeasonSalary: money('end_of_season_salary'),
    taxBill: money('tax_bill'),
    isRepeater: bool('is_repeater').notNull(),
    apron2Above: bool('apron2_above').notNull(),
    floorShortfall: money('floor_shortfall'),
    taxDistributionReceived: money('tax_distribution_received'),
  },
  (t) => [uniqueIndex('team_season_snapshot_team_season_uq').on(t.teamId, t.season)],
);

/**
 * End-of-season apron status (schema v3). One row per team per assessed season, written once inside the
 * season-close transaction from the same last-game Team Salary the luxury-tax assessment used. Seasons
 * without a row (before the save, or an UNAVAILABLE assessment) mean "not in the tax, not above an apron".
 * The season's thresholds are copied onto the row so each row explains itself.
 */
export const teamApronHistory = sqliteTable(
  'team_apron_history',
  {
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    status: enumCol('status', APRON_STATUSES).notNull(),
    teamSalary: money('team_salary').notNull(),
    taxLine: money('tax_line').notNull(),
    apron1: money('apron1').notNull(),
    apron2: money('apron2').notNull(),
    measuredDate: isoDate('measured_date').notNull(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.season] })],
);

export interface WaiverClaimEntry {
  teamId: string;
  priority: number;
  mechanism: SigningMechanism;
}

export const waiverClaim = sqliteTable(
  'waiver_claim',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    waivingTeamId: ref('waiving_team_id')
      .notNull()
      .references(() => team.id),
    waiveTime: isoDate('waive_time').notNull(),
    clearTime: isoDate('clear_time').notNull(),
    claims: json<WaiverClaimEntry[]>('claims').notNull(),
    result: enumCol('result', WAIVER_RESULTS).notNull(),
    claimingTeamId: ref('claiming_team_id').references(() => team.id),
  },
  (t) => [index('waiver_claim_player_idx').on(t.playerId)],
);
