import { index, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, num, ref, seasonCol } from '../columns.js';
import {
  AGENT_STYLES,
  CALENDAR_PHASES,
  MORALE_BANDS,
  PROMISE_STATUSES,
  PROMISE_TYPES,
  TEAM_DIRECTIONS,
  TRADE_REQUEST_STAGES,
  type MoraleComponentType,
  type TeamDirection,
} from '../enums.js';
import { team } from './league.js';
import { player } from './people.js';

/** `ai` tables needed by M1–M3 (R4 Data Model). The rest of the R4 list is deferred (README). */

export const teamStrategyState = sqliteTable(
  'team_strategy_state',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    phase: enumCol('phase', CALENDAR_PHASES).notNull(),
    date: isoDate('date').notNull(),
    direction: enumCol('direction', TEAM_DIRECTIONS).notNull(),
    scores: json<Partial<Record<TeamDirection, number>>>('scores').notNull(),
    talentWins: num('talent_wins').notNull(),
    titleOdds: num('title_odds').notNull(),
    coreAge: num('core_age').notNull(),
    youngCoreValue: num('young_core_value').notNull(),
    pickCapital: num('pick_capital').notNull(),
    apron2Pressure: num('apron2_pressure').notNull(),
    starDisgruntled: bool('star_disgruntled').notNull(),
    ownerMandateWin: bool('owner_mandate_win').notNull(),
    ownerMandateCut: bool('owner_mandate_cut').notNull(),
    retoolNotRebuild: bool('retool_not_rebuild').notNull(),
    capSpaceTargets: json<unknown[]>('cap_space_targets'),
  },
  (t) => [index('team_strategy_state_team_date_idx').on(t.teamId, t.date)],
);

export const agency = sqliteTable('agency', {
  id: idPk(),
  name: ref('name').notNull(),
  reputation: num('reputation').notNull(),
  size: int('size').notNull(),
  styleBias: enumCol('style_bias', AGENT_STYLES),
});

/** Clients are derived from `player.agent_id` rather than stored as an array. */
export const agent = sqliteTable('agent', {
  id: idPk(),
  agencyId: ref('agency_id').references(() => agency.id),
  name: ref('name').notNull(),
  style: enumCol('style', AGENT_STYLES).notNull(),
  negotiation: int('negotiation').notNull(),
  mediaReach: int('media_reach').notNull(),
  patience: int('patience').notNull(),
});

export const moraleState = sqliteTable(
  'morale_state',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    date: isoDate('date').notNull(),
    morale: num('morale').notNull(),
    band: enumCol('band', MORALE_BANDS).notNull(),
    components: json<Partial<Record<MoraleComponentType, number>>>('components').notNull(),
    reasons: json<string[]>('reasons'),
  },
  (t) => [
    uniqueIndex('morale_state_player_id_idx').on(t.playerId),
    index('morale_state_player_date_idx').on(t.playerId, t.date),
  ],
);

export const promise = sqliteTable(
  'promise',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    type: enumCol('type', PROMISE_TYPES).notNull(),
    /** { role, minutes, tier, slot } */
    params: json<Record<string, unknown>>('params').notNull(),
    madeDate: isoDate('made_date').notNull(),
    deadline: isoDate('deadline'),
    status: enumCol('status', PROMISE_STATUSES).notNull(),
    credibility: num('credibility').notNull(),
    resolvedDate: isoDate('resolved_date'),
  },
  (t) => [index('promise_player_idx').on(t.playerId), index('promise_team_status_idx').on(t.teamId, t.status)],
);

export const tradeRequest = sqliteTable(
  'trade_request',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    stage: enumCol('stage', TRADE_REQUEST_STAGES).notNull(),
    stageEnteredDate: isoDate('stage_entered_date').notNull(),
    preferredDestinations: json<string[]>('preferred_destinations').notNull(),
    leakedDate: isoDate('leaked_date'),
    publicDate: isoDate('public_date'),
    reasons: json<string[]>('reasons'),
    resolved: bool('resolved').notNull(),
  },
  (t) => [index('trade_request_player_idx').on(t.playerId)],
);

export const moraleEventLog = sqliteTable(
  'morale_event_log',
  {
    id: idPk(),
    eventId: ref('event_id').notNull(),
    eventKind: ref('event_kind').notNull(),
    date: isoDate('date').notNull(),
    playerId: ref('player_id').references(() => player.personId),
    teamId: ref('team_id').references(() => team.id),
    payload: json<Record<string, unknown>>('payload'),
    consumedAt: isoDate('consumed_at').notNull(),
  },
  (t) => [
    uniqueIndex('morale_event_log_event_id_idx').on(t.eventId),
    index('morale_event_log_player_date_idx').on(t.playerId, t.date),
  ],
);
