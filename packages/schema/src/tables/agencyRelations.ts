import { index, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { idPk, int, isoDate, num, ref } from '../columns.js';
import { team } from './league.js';
import { agency } from './ai.js';

/**
 * v9 (P11-1): append-only agency ↔ franchise relationship receipts. The relationship score is the clamped
 * sum of a pair's deltas; each receipt is keyed by the evidence that caused it, so rescans never double-count.
 */
export const agencyRelationEvent = sqliteTable('agency_relation_event', {
  id: idPk(),
  agencyId: ref('agency_id').notNull().references(() => agency.id),
  teamId: ref('team_id').notNull().references(() => team.id),
  season: int('season').notNull(),
  date: isoDate('date').notNull(),
  kind: ref('kind').notNull(),
  sourceId: ref('source_id').notNull(),
  playerId: ref('player_id'),
  delta: num('delta').notNull(),
}, (t) => [uniqueIndex('agency_relation_event_source_uq').on(t.kind, t.sourceId), index('agency_relation_event_pair_idx').on(t.agencyId, t.teamId)]);
