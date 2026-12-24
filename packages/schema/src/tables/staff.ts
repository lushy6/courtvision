import { index, sqliteTable } from 'drizzle-orm/sqlite-core';
import { enumCol, idPk, int, isoDate, json, money, num, ref, seasonCol } from '../columns.js';
import {
  GM_ARCHETYPES,
  OFFENSIVE_SYSTEMS,
  STAFF_CAROUSEL_TYPES,
  STAFF_ROLES,
  type DataQualityMap,
  type Region,
  type ScoutBiasType,
} from '../enums.js';
import { team } from './league.js';
import { person } from './people.js';

/** `staff` tables (MASTER_SPEC §6.2, C13). `coach`, `scout`, `gm_personality` extend `staff` 1:1. */

export interface StaffRatings {
  tactician?: number;
  motivator?: number;
  developer?: number;
  medical?: number;
  scouting?: number;
  analytics?: number;
}

export const staff = sqliteTable(
  'staff',
  {
    id: idPk(),
    personId: ref('person_id')
      .notNull()
      .unique()
      .references(() => person.id),
    role: enumCol('role', STAFF_ROLES).notNull(),
    /** null = unemployed / in the carousel pool */
    teamId: ref('team_id').references(() => team.id),
    ratings: json<StaffRatings>('ratings').notNull(),
    salary: money('salary').notNull(),
    contractEnd: seasonCol('contract_end'),
    hiredDate: isoDate('hired_date'),
    /** Personality traits 0–100 (free-form keys). */
    personality: json<Record<string, number>>('personality'),
    /** e.g. SHOOTING, BIGS */
    specialty: ref('specialty'),
    reputation: num('reputation'),
    securityScore: num('security_score'),
    history: json<unknown[]>('history'),
    dataQuality: json<DataQualityMap>('data_quality'),
  },
  (t) => [index('staff_team_role_idx').on(t.teamId, t.role)],
);

export const coach = sqliteTable('coach', {
  staffId: ref('staff_id')
    .primaryKey()
    .references(() => staff.id, { onDelete: 'cascade' }),
  tacticalOffense: int('tactical_offense').notNull(),
  tacticalDefense: int('tactical_defense').notNull(),
  playerDevelopment: int('player_development').notNull(),
  manManagement: int('man_management').notNull(),
  preferredScheme: enumCol('preferred_scheme', OFFENSIVE_SYSTEMS),
  analyticsAffinity: int('analytics_affinity'),
});

export const scout = sqliteTable('scout', {
  staffId: ref('staff_id')
    .primaryKey()
    .references(() => staff.id, { onDelete: 'cascade' }),
  judgingCurrent: int('judging_current').notNull(),
  judgingPotential: int('judging_potential').notNull(),
  judgingPersonality: int('judging_personality').notNull(),
  adaptability: int('adaptability').notNull(),
  regionFamiliarity: json<Partial<Record<Region, number>>>('region_familiarity').notNull(),
  biases: json<{ type: ScoutBiasType; magnitude: number }[]>('biases').notNull(),
  workload: int('workload').notNull(),
});

/** R4 GMPersonality (ints 0–100). */
export const gmPersonality = sqliteTable('gm_personality', {
  staffId: ref('staff_id')
    .primaryKey()
    .references(() => staff.id, { onDelete: 'cascade' }),
  archetype: enumCol('archetype', GM_ARCHETYPES).notNull(),
  riskTolerance: int('risk_tolerance').notNull(),
  pickHoarding: int('pick_hoarding').notNull(),
  loyalty: int('loyalty').notNull(),
  analyticsOrientation: int('analytics_orientation').notNull(),
  patience: int('patience').notNull(),
  aggressiveness: int('aggressiveness').notNull(),
  negotiationToughness: int('negotiation_toughness').notNull(),
  capDiscipline: int('cap_discipline').notNull(),
  starChasing: int('star_chasing').notNull(),
  draftFocus: int('draft_focus').notNull(),
  youthBias: int('youth_bias').notNull(),
  reputationBias: int('reputation_bias').notNull(),
  honesty: int('honesty').notNull(),
});

export const staffCarouselEvent = sqliteTable(
  'staff_carousel_event',
  {
    id: idPk(),
    date: isoDate('date').notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    role: enumCol('role', STAFF_ROLES).notNull(),
    type: enumCol('type', STAFF_CAROUSEL_TYPES).notNull(),
    personId: ref('person_id')
      .notNull()
      .references(() => person.id),
    reason: ref('reason'),
  },
  (t) => [index('staff_carousel_event_team_idx').on(t.teamId, t.date)],
);
