import { index, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { idPk, int, isoDate, num, ref } from '../columns.js';
import { team } from './league.js';
/** Additive v8 evidence receipts. No possession/engine modifiers are stored here. */
export const rivalryLedger=sqliteTable('rivalry_ledger',{
  id:idPk(),teamAId:ref('team_a_id').notNull().references(()=>team.id),teamBId:ref('team_b_id').notNull().references(()=>team.id),
  season:int('season').notNull(),date:isoDate('date').notNull(),kind:ref('kind').notNull(),sourceId:ref('source_id').notNull(),delta:num('delta').notNull(),
},t=>[uniqueIndex('rivalry_ledger_source_uq').on(t.kind,t.sourceId),index('rivalry_ledger_pair_date_idx').on(t.teamAId,t.teamBId,t.date)]);
