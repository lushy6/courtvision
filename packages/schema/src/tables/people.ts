import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, num, ref, seasonCol } from '../columns.js';
import {
  ARCHETYPES,
  ATTRIBUTE_KEYS,
  DATA_QUALITIES,
  DEVELOPMENT_SHAPES,
  PERSON_KINDS,
  PLAYING_TIME_ROLES,
  PREFERRED_SIDES,
  ROSTER_SLOT_TYPES,
  type AttributeKey,
  type BirdRightsLevel,
  type DataQualityMap,
  type Position,
} from '../enums.js';
import { team } from './league.js';

/** `people` / roster tables (MASTER_SPEC §6.2). Players, prospects and staff share the `person` id space. */

export const person = sqliteTable('person', {
  id: idPk(),
  firstName: ref('first_name').notNull(),
  lastName: ref('last_name').notNull(),
  birthDate: isoDate('birth_date'),
  birthplace: ref('birthplace'),
  hometown: ref('hometown'),
  college: ref('college'),
  /** ISO 3166 alpha-3 codes, primary first. */
  nationality: json<string[]>('nationality').notNull(),
  kind: enumCol('kind', PERSON_KINDS).notNull(),
  /** Basketball-Reference / external id used by the importer (§9.1). */
  externalId: ref('external_id'),
  dataQuality: json<DataQualityMap>('data_quality'),
});

export interface BirdClock {
  teamId: string;
  seasons: number;
  level: BirdRightsLevel;
}

export const player = sqliteTable(
  'player',
  {
    personId: ref('person_id')
      .primaryKey()
      .references(() => person.id, { onDelete: 'cascade' }),
    positions: json<Position[]>('positions').notNull(),
    archetypePrimary: enumCol('archetype_primary', ARCHETYPES),
    archetypeSecondary: enumCol('archetype_secondary', ARCHETYPES),
    jerseyNumber: int('jersey_number'),
    yos: int('yos').notNull(),
    /** Initial League 2K27 source OVR when the seed used that provider; immutable provenance. */
    sourceOverall: int('source_overall'),
    /** Persistent offset from engine attribute OVR so source OVR remains authoritative as attributes develop. */
    overallOffset: int('overall_offset'),
    draftYear: int('draft_year'),
    draftRound: int('draft_round'),
    draftPick: int('draft_pick'),
    draftTeamId: ref('draft_team_id').references(() => team.id),
    birdClock: json<BirdClock | null>('bird_clock'),
    noTradeClause: bool('no_trade_clause').notNull(),
    implicitVetoUntil: isoDate('implicit_veto_until'),
    tradeEligibleDate: isoDate('trade_eligible_date'),
    aggregationEligibleDate: isoDate('aggregation_eligible_date'),
    /** [{ teamId, until }] — cannot be re-acquired by teamId before `until` (R2). */
    reacquireBlocks: json<{ teamId: string; until: string }[]>('reacquire_blocks'),
    /** Free-form status mirrored from the active `injury` row ('HEALTHY' when none). */
    injuryStatus: ref('injury_status').notNull(),
    agentId: ref('agent_id'),
    retiredSeason: int('retired_season'),
    dataQuality: json<DataQualityMap>('data_quality'),
  },
  (t) => [index('player_draft_team_idx').on(t.draftTeamId)],
);

/** Narrow attribute table: one row per (player, attribute). */
export const playerAttributes = sqliteTable(
  'player_attributes',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId, { onDelete: 'cascade' }),
    attrKey: enumCol('attr_key', ATTRIBUTE_KEYS).notNull(),
    current: num('current').notNull(),
    /** Hidden per-attribute ceiling. */
    potential: num('potential').notNull(),
    lastDelta: num('last_delta').notNull(),
    updatedAt: isoDate('updated_at').notNull(),
    dataQuality: enumCol('data_quality', DATA_QUALITIES).notNull(),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.attrKey] })],
);

/** Wide per-season attribute blob used by the sim and history (§6.2 note). */
export const playerAttrSnapshot = sqliteTable(
  'player_attr_snapshot',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId, { onDelete: 'cascade' }),
    season: seasonCol().notNull(),
    takenAt: isoDate('taken_at').notNull(),
    attrs: json<Partial<Record<AttributeKey, number>>>('attrs').notNull(),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.season] })],
);

export const playerPhysical = sqliteTable('player_physical', {
  playerId: ref('player_id')
    .primaryKey()
    .references(() => player.personId, { onDelete: 'cascade' }),
  heightIn: num('height_in').notNull(),
  wingspanIn: num('wingspan_in'),
  standingReachIn: num('standing_reach_in'),
  weightLb: num('weight_lb').notNull(),
  lateGrowthFlag: bool('late_growth_flag').notNull(),
  /** Hidden (§5.2). */
  injuryProneness: num('injury_proneness'),
  developmentShape: enumCol('development_shape', DEVELOPMENT_SHAPES),
  developmentVariance: num('development_variance'),
  dataQuality: json<DataQualityMap>('data_quality'),
});

export const playerPersonality = sqliteTable('player_personality', {
  playerId: ref('player_id')
    .primaryKey()
    .references(() => person.id, { onDelete: 'cascade' }),
  ego: int('ego').notNull(),
  professionalism: int('professionalism').notNull(),
  competitiveness: int('competitiveness').notNull(),
  loyalty: int('loyalty').notNull(),
  temperament: int('temperament').notNull(),
  greed: int('greed').notNull(),
  leadership: int('leadership').notNull(),
  adaptability: int('adaptability').notNull(),
  mediaSavvy: int('media_savvy').notNull(),
  durabilityMindset: int('durability_mindset').notNull(),
  /** Per viewing org: { [teamId]: { [trait]: { descriptor, confidence } } } */
  revealed: json<Record<string, Record<string, { descriptor: string; confidence: number }>>>('revealed'),
});

export const playerTendencies = sqliteTable('player_tendencies', {
  playerId: ref('player_id')
    .primaryKey()
    .references(() => player.personId, { onDelete: 'cascade' }),
  usage: int('usage').notNull(),
  threePoint: int('three_point').notNull(),
  drive: int('drive').notNull(),
  post: int('post').notNull(),
  midRange: int('mid_range').notNull(),
  pass: int('pass').notNull(),
  foulDraw: int('foul_draw').notNull(),
  preferredSide: enumCol('preferred_side', PREFERRED_SIDES).notNull(),
  /** ShotZoneDetailed bitmask. */
  hotSpots: int('hot_spots').notNull(),
});

/** A player occupies at most one roster slot (ER: PLAYER ||--o| ROSTER_SLOT). */
export const rosterSlot = sqliteTable(
  'roster_slot',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    slotType: enumCol('slot_type', ROSTER_SLOT_TYPES).notNull(),
    since: isoDate('since').notNull(),
    twoWayActiveGames: int('two_way_active_games').notNull(),
    isInactive: bool('is_inactive').notNull(),
  },
  (t) => [uniqueIndex('roster_slot_player_uq').on(t.playerId), index('roster_slot_team_idx').on(t.teamId)],
);

export const roleAssignment = sqliteTable(
  'role_assignment',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    archetype: enumCol('archetype', ARCHETYPES).notNull(),
    playingTimeRole: enumCol('playing_time_role', PLAYING_TIME_ROLES).notNull(),
    targetMpg: num('target_mpg').notNull(),
    startedAt: isoDate('started_at').notNull(),
    endedAt: isoDate('ended_at'),
  },
  (t) => [index('role_assignment_team_player_idx').on(t.teamId, t.playerId)],
);
