import { index, sqliteTable, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, money, ref, seasonCol } from '../columns.js';
import {
  CALENDAR_PHASES,
  EXCEPTION_TYPES,
  HARD_CAP_LEVELS,
  TRADE_ASSET_TYPES,
  TRADE_OFFER_STATUSES,
  TRADE_STATUSES,
  TRANSACTION_TYPES,
  type HardCapLevel,
  type ViolationCode,
} from '../enums.js';
import { team } from './league.js';

/** `cba` trade & transaction tables (R2 Trade/TransactionLedger, R4 TradeOffer, C9, C11). */

export interface StoredValidationResult {
  legal: boolean;
  violations: { code: ViolationCode; teamId?: string; assetId?: string; detail: string; suggestedFix?: string }[];
  warnings: { code: ViolationCode | string; detail: string }[];
}

/** Negotiation chain; counter offers link via `parent_offer_id` (C11). */
export const tradeOffer = sqliteTable(
  'trade_offer',
  {
    id: idPk(),
    createdDate: isoDate('created_date').notNull(),
    proposerTeamId: ref('proposer_team_id')
      .notNull()
      .references(() => team.id),
    /** All participating team ids (2–4+). */
    teamIds: json<string[]>('team_ids').notNull(),
    isUserInvolved: bool('is_user_involved').notNull(),
    status: enumCol('status', TRADE_OFFER_STATUSES).notNull(),
    legalityResult: json<StoredValidationResult>('legality_result'),
    roundNumber: int('round_number').notNull(),
    parentOfferId: ref('parent_offer_id').references((): AnySQLiteColumn => tradeOffer.id),
  },
  (t) => [index('trade_offer_proposer_idx').on(t.proposerTeamId, t.createdDate)],
);

/**
 * Asset legs. A row belongs to an offer and, once executed, to the immutable trade
 * (offer_id is null for trades created without an offer, e.g. imported history).
 * `ref_id` points at a player (person id), draft_pick, or swap_right depending on
 * `asset_type`; CASH rows use `amount`.
 */
export const tradeAsset = sqliteTable(
  'trade_asset',
  {
    id: idPk(),
    offerId: ref('offer_id').references(() => tradeOffer.id, { onDelete: 'cascade' }),
    tradeId: ref('trade_id').references(() => trade.id),
    assetType: enumCol('asset_type', TRADE_ASSET_TYPES).notNull(),
    fromTeamId: ref('from_team_id')
      .notNull()
      .references(() => team.id),
    toTeamId: ref('to_team_id')
      .notNull()
      .references(() => team.id),
    refId: ref('ref_id'),
    amount: money('amount'),
  },
  (t) => [index('trade_asset_offer_idx').on(t.offerId), index('trade_asset_trade_idx').on(t.tradeId)],
);

/** Immutable executed (or vetoed) trade (R2 Trade). */
export const trade = sqliteTable(
  'trade',
  {
    id: idPk(),
    offerId: ref('offer_id')
      .unique()
      .references(() => tradeOffer.id),
    date: isoDate('date').notNull(),
    season: seasonCol().notNull(),
    teamIds: json<string[]>('team_ids').notNull(),
    /** Per team: which incoming path (CAP_ROOM / MATCHING / TPE) and amounts. */
    matchingPlan: json<Record<string, unknown>>('matching_plan').notNull(),
    createdTpeIds: json<string[]>('created_tpe_ids').notNull(),
    hardCapsTriggered: json<{ teamId: string; level: HardCapLevel }[]>('hard_caps_triggered').notNull(),
    consents: json<{ playerId: string; given: boolean }[]>('consents').notNull(),
    status: enumCol('status', TRADE_STATUSES).notNull(),
  },
  (t) => [index('trade_season_idx').on(t.season, t.date)],
);

/**
 * Append-only ledger (C9). One row per (transaction, team) so the §6.3 hot path
 * `transaction_ledger(season, teamId)` is indexable; rows of one transaction
 * share `transaction_id`.
 */
export const transactionLedger = sqliteTable(
  'transaction_ledger',
  {
    id: idPk(),
    transactionId: ref('transaction_id').notNull(),
    seq: int('seq').notNull(),
    timestamp: isoDate('timestamp').notNull(),
    date: isoDate('date').notNull(),
    season: seasonCol().notNull(),
    phase: enumCol('phase', CALENDAR_PHASES).notNull(),
    type: enumCol('type', TRANSACTION_TYPES).notNull(),
    teamId: ref('team_id').references(() => team.id),
    teamIds: json<string[]>('team_ids').notNull(),
    playerIds: json<string[]>('player_ids').notNull(),
    pickIds: json<string[]>('pick_ids').notNull(),
    salaryDelta: money('salary_delta').notNull(),
    cashDelta: money('cash_delta').notNull(),
    exceptionUsed: enumCol('exception_used', EXCEPTION_TYPES),
    hardCapTriggered: enumCol('hard_cap_triggered', HARD_CAP_LEVELS),
    tradeId: ref('trade_id').references(() => trade.id),
    contractId: ref('contract_id'),
    notes: ref('notes'),
  },
  (t) => [
    index('transaction_ledger_season_team_idx').on(t.season, t.teamId),
    index('transaction_ledger_txn_idx').on(t.transactionId),
  ],
);
