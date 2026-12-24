import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, num, ref, seasonCol } from '../columns.js';
import {
  ARCHETYPES,
  ASSIGNMENT_TARGETS,
  CLASS_YEARS,
  DEVELOPMENT_SHAPES,
  LETTER_GRADES,
  MEASUREMENT_SOURCES,
  MEDICAL_FLAGS,
  OBSERVATION_TYPES,
  POSITIONS,
  PROSPECT_PATHWAYS,
  PROSPECT_TIERS,
  RATING_GROUPS,
  type AttributeKey,
  type RatingGroup,
} from '../enums.js';
import { team } from './league.js';
import { person } from './people.js';
import { staff } from './staff.js';

/** `draft` / scouting tables (R4 Data Model). Prospects share the `person` id space (§6.1 note). */

export const draftClass = sqliteTable('draft_class', {
  year: int('year').primaryKey(),
  classStrength: num('class_strength').notNull(),
  topHeaviness: num('top_heaviness').notNull(),
  starSlots: int('star_slots').notNull(),
  mediaHype: num('media_hype').notNull(),
  percentileToRatingMapVersion: ref('percentile_to_rating_map_version').notNull(),
});

export const prospect = sqliteTable(
  'prospect',
  {
    personId: ref('person_id')
      .primaryKey()
      .references(() => person.id, { onDelete: 'cascade' }),
    position: enumCol('position', POSITIONS).notNull(),
    archetype: enumCol('archetype', ARCHETYPES),
    pathway: enumCol('pathway', PROSPECT_PATHWAYS).notNull(),
    classYear: enumCol('class_year', CLASS_YEARS).notNull(),
    schoolOrClubId: ref('school_or_club_id'),
    schoolOrClubName: ref('school_or_club_name'),
    tier: enumCol('tier', PROSPECT_TIERS).notNull(),
    /** Generation seed for this prospect. */
    seed: int('seed').notNull(),
    /** Team ids that have discovered this prospect. */
    discoveredBy: json<string[]>('discovered_by').notNull(),
    declared: bool('declared').notNull(),
    declarationDate: isoDate('declaration_date'),
    withdrawn: bool('withdrawn').notNull(),
    draftYearEligible: int('draft_year_eligible')
      .notNull()
      .references(() => draftClass.year),
    agentId: ref('agent_id'),
  },
  (t) => [index('prospect_draft_year_idx').on(t.draftYearEligible)],
);

/** True ratings — never shown to the user (§6.1). */
export const prospectHidden = sqliteTable('prospect_hidden', {
  prospectId: ref('prospect_id')
    .primaryKey()
    .references(() => prospect.personId, { onDelete: 'cascade' }),
  trueRatings: json<Partial<Record<AttributeKey, number>>>('true_ratings').notNull(),
  potentialPeak: num('potential_peak').notNull(),
  potentialPercentile: num('potential_percentile').notNull(),
  developmentVariance: num('development_variance').notNull(),
  developmentShape: enumCol('development_shape', DEVELOPMENT_SHAPES).notNull(),
  injuryProneness: num('injury_proneness').notNull(),
  /** player_personality row keyed by the same person id. */
  personalityId: ref('personality_id'),
});

/** Listed / combine / workout measurements for prospects or players. */
export const measurements = sqliteTable(
  'measurements',
  {
    id: idPk(),
    personId: ref('person_id')
      .notNull()
      .references(() => person.id, { onDelete: 'cascade' }),
    source: enumCol('source', MEASUREMENT_SOURCES).notNull(),
    date: isoDate('date').notNull(),
    heightNoShoes: num('height_no_shoes'),
    heightWithShoes: num('height_with_shoes'),
    wingspan: num('wingspan'),
    standingReach: num('standing_reach'),
    weight: num('weight'),
    bodyFatPct: num('body_fat_pct'),
    handLength: num('hand_length'),
    handWidth: num('hand_width'),
    standingVert: num('standing_vert'),
    maxVert: num('max_vert'),
    laneAgility: num('lane_agility'),
    shuttle: num('shuttle'),
    sprint34: num('sprint34'),
    shootingDrills: json<Record<string, number>>('shooting_drills'),
  },
  (t) => [index('measurements_person_idx').on(t.personId)],
);

export const prospectSeasonStats = sqliteTable(
  'prospect_season_stats',
  {
    prospectId: ref('prospect_id')
      .notNull()
      .references(() => prospect.personId, { onDelete: 'cascade' }),
    season: seasonCol().notNull(),
    level: ref('level').notNull(),
    teamName: ref('team_name').notNull(),
    gp: int('gp').notNull(),
    mp: num('mp').notNull(),
    statline: json<Record<string, number>>('statline').notNull(),
  },
  (t) => [primaryKey({ columns: [t.prospectId, t.season, t.level] })],
);

export const scoutAssignment = sqliteTable(
  'scout_assignment',
  {
    id: idPk(),
    scoutId: ref('scout_id')
      .notNull()
      .references(() => staff.id),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    targetType: enumCol('target_type', ASSIGNMENT_TARGETS).notNull(),
    /** person id, team id, Region or event id depending on target_type */
    targetId: ref('target_id').notNull(),
    startDate: isoDate('start_date').notNull(),
    endDate: isoDate('end_date'),
    priority: int('priority').notNull(),
    /** ACTIVE | COMPLETED | CANCELLED */
    status: ref('status').notNull(),
  },
  (t) => [index('scout_assignment_scout_idx').on(t.scoutId)],
);

export const scoutingObservation = sqliteTable(
  'scouting_observation',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    scoutId: ref('scout_id').references(() => staff.id),
    subjectId: ref('subject_id')
      .notNull()
      .references(() => person.id),
    type: enumCol('type', OBSERVATION_TYPES).notNull(),
    date: isoDate('date').notNull(),
    evidenceWeight: num('evidence_weight').notNull(),
    readings: json<Partial<Record<RatingGroup, number>>>('readings').notNull(),
  },
  (t) => [index('scouting_observation_team_subject_idx').on(t.teamId, t.subjectId)],
);

/** Org view of a subject per rating group (§6.2). `scout_id` null = AGGREGATE. */
export const scoutingReport = sqliteTable(
  'scouting_report',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    subjectId: ref('subject_id')
      .notNull()
      .references(() => person.id),
    scoutId: ref('scout_id').references(() => staff.id),
    ratingGroup: enumCol('rating_group', RATING_GROUPS).notNull(),
    estimateMean: num('estimate_mean').notNull(),
    estimateSd: num('estimate_sd').notNull(),
    rangeLow: enumCol('range_low', LETTER_GRADES).notNull(),
    rangeHigh: enumCol('range_high', LETTER_GRADES).notNull(),
    confidence: num('confidence').notNull(),
    knowledgePct: num('knowledge_pct').notNull(),
    lastUpdated: isoDate('last_updated').notNull(),
    notes: ref('notes'),
    personalityDescriptors: json<string[]>('personality_descriptors').notNull(),
    medicalFlag: enumCol('medical_flag', MEDICAL_FLAGS),
  },
  (t) => [
    index('scouting_report_team_subject_idx').on(t.teamId, t.subjectId),
    uniqueIndex('scouting_report_org_subject_group_scout_uq').on(t.teamId, t.subjectId, t.ratingGroup, t.scoutId),
  ],
);

export const bigBoard = sqliteTable(
  'big_board',
  {
    id: idPk(),
    /** null = MEDIA board */
    teamId: ref('team_id').references(() => team.id),
    date: isoDate('date').notNull(),
    draftYear: int('draft_year')
      .notNull()
      .references(() => draftClass.year),
    entries: json<{ prospectId: string; rank: number; score: number; tier: number; valueComponents?: Record<string, number> }[]>(
      'entries',
    ).notNull(),
  },
  (t) => [index('big_board_team_year_idx').on(t.teamId, t.draftYear)],
);

export const mockDraft = sqliteTable('mock_draft', {
  id: idPk(),
  date: isoDate('date').notNull(),
  draftYear: int('draft_year')
    .notNull()
    .references(() => draftClass.year),
  /** MEDIA | TEAM */
  source: ref('source').notNull(),
  sourceTeamId: ref('source_team_id').references(() => team.id),
  picks: json<{ slot: number; teamId: string; prospectId: string }[]>('picks').notNull(),
});
