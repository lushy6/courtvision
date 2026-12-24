import { index, sqliteTable, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, json, ref, seasonCol } from '../columns.js';
import { PICK_FALLBACKS, PICK_PROTECTION_KINDS, SWAP_KINDS, type DataQualityMap } from '../enums.js';
import { team } from './league.js';
import { person } from './people.js';

/** `cba` draft-pick tables (R2 DraftPick / PickProtection / SwapRight, C10). */

export const draftPick = sqliteTable(
  'draft_pick',
  {
    id: idPk(),
    draftYear: int('draft_year').notNull(),
    round: int('round').notNull(),
    originalOwnerId: ref('original_owner_id')
      .notNull()
      .references(() => team.id),
    currentOwnerId: ref('current_owner_id')
      .notNull()
      .references(() => team.id),
    // frozen{triggerSeason, permanent, penaltyMoveToEnd} (apron-2 penalty)
    frozenTriggerSeason: seasonCol('frozen_trigger_season'),
    frozenPermanent: bool('frozen_permanent').notNull(),
    penaltyMoveToEnd: bool('penalty_move_to_end').notNull(),
    // resolved{pickNumber, conveyed?, playerId}
    resolvedPickNumber: int('resolved_pick_number'),
    /** null = not yet resolved */
    conveyed: bool('conveyed'),
    resolvedPlayerId: ref('resolved_player_id').references(() => person.id),
    /** Rollover link: the pick this one was rolled from. */
    chainParentId: ref('chain_parent_id').references((): AnySQLiteColumn => draftPick.id),
    extinguished: bool('extinguished').notNull(),
    dataQuality: json<DataQualityMap>('data_quality'),
  },
  (t) => [
    index('draft_pick_owner_year_idx').on(t.currentOwnerId, t.draftYear),
    index('draft_pick_original_year_round_idx').on(t.originalOwnerId, t.draftYear, t.round),
  ],
);

export const pickProtection = sqliteTable(
  'pick_protection',
  {
    id: idPk(),
    pickId: ref('pick_id')
      .notNull()
      .references(() => draftPick.id, { onDelete: 'cascade' }),
    /** Order of evaluation when a pick carries several year-specific protections. */
    seq: int('seq').notNull(),
    kind: enumCol('kind', PICK_PROTECTION_KINDS).notNull(),
    rangeMin: int('range_min'),
    rangeMax: int('range_max'),
    year: int('year').notNull(),
    fallback: enumCol('fallback', PICK_FALLBACKS),
    /** Pick id or description of what the pick converts into (e.g. two seconds). */
    fallbackTarget: ref('fallback_target'),
  },
  (t) => [uniqueIndex('pick_protection_pick_seq_uq').on(t.pickId, t.seq)],
);

export const swapRight = sqliteTable(
  'swap_right',
  {
    id: idPk(),
    holderTeamId: ref('holder_team_id')
      .notNull()
      .references(() => team.id),
    counterpartyTeamId: ref('counterparty_team_id')
      .notNull()
      .references(() => team.id),
    draftYear: int('draft_year').notNull(),
    round: int('round').notNull(),
    kind: enumCol('kind', SWAP_KINDS).notNull(),
    /** Pick ids in the swap pool (2+ for pool swaps). */
    pool: json<string[]>('pool').notNull(),
    exercised: bool('exercised'),
  },
  (t) => [index('swap_right_holder_year_idx').on(t.holderTeamId, t.draftYear)],
);
