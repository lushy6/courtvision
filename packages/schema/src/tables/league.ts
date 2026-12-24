import { index, sqliteTable } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, money, num, ref, seasonCol } from '../columns.js';
import {
  CALENDAR_PHASES,
  CONFERENCES,
  DIVISIONS,
  type CalendarPhase,
  type CalendarSubEvent,
  type DataQualityMap,
} from '../enums.js';
import { manager } from './franchise.js';

/** `core` / league tables (MASTER_SPEC §6.2). */

/** Single-row table describing the save (id is always 'save'). */
export const saveMeta = sqliteTable('save_meta', {
  id: idPk(),
  name: ref('name').notNull(),
  saveSeed: int('save_seed').notNull(),
  engineVersion: ref('engine_version').notNull(),
  schemaVersion: int('schema_version').notNull(),
  userTeamId: ref('user_team_id').references(() => team.id),
  managerId: ref('manager_id').references(() => manager.id),
  currentDate: isoDate('current_date').notNull(),
  dayIndex: int('day_index').notNull(),
  settings: json<Record<string, unknown>>('settings').notNull(),
  createdAt: isoDate('created_at').notNull(),
});

/** The 30 franchises (R2 Team, §9.1 seed file). Per-season cap facts live in `team_season_snapshot`. */
export const team = sqliteTable('team', {
  id: idPk(),
  abbrev: ref('abbrev').notNull().unique(),
  city: ref('city').notNull(),
  name: ref('name').notNull(),
  conference: enumCol('conference', CONFERENCES).notNull(),
  division: enumCol('division', DIVISIONS).notNull(),
  primaryColor: ref('primary_color'),
  secondaryColor: ref('secondary_color'),
  baeUsedSeasons: json<number[]>('bae_used_seasons').notNull(),
  designatedPlayerSlotsUsed: int('designated_player_slots_used').notNull(),
  dataQuality: json<DataQualityMap>('data_quality'),
});

export const season = sqliteTable('season', {
  season: seasonCol().primaryKey(),
  phase: enumCol('phase', CALENDAR_PHASES).notNull(),
  championTeamId: ref('champion_team_id').references(() => team.id),
  environmentId: ref('environment_id').references(() => leagueEnvironment.id),
  calibrationProfileId: ref('calibration_profile_id').references(() => calibrationProfile.id),
});

/** Cap/tax/apron figures per season (R2 §1.2, R2 LeagueFinancials). */
export const leagueFinancials = sqliteTable('league_financials', {
  season: seasonCol()
    .primaryKey()
    .references(() => season.season),
  projectedBri: money('projected_bri'),
  actualBri: money('actual_bri'),
  cap: money('cap').notNull(),
  floor: money('floor').notNull(),
  tax: money('tax').notNull(),
  apron1: money('apron1').notNull(),
  apron2: money('apron2').notNull(),
  ntMle: money('nt_mle').notNull(),
  tpMle: money('tp_mle').notNull(),
  roomMle: money('room_mle').notNull(),
  bae: money('bae').notNull(),
  taxBracketSize: money('tax_bracket_size').notNull(),
  /** { standard: number[], repeater: number[] } */
  taxRates: json<{ standard: number[]; repeater: number[] }>('tax_rates').notNull(),
  tradeBufferLow: money('trade_buffer_low').notNull(),
  tradeBreakHigh: money('trade_break_high').notNull(),
  tradeCushion: money('trade_cushion').notNull(),
  roomCushion: money('room_cushion').notNull(),
  cashLimit: money('cash_limit').notNull(),
  stretchCapPct: num('stretch_cap_pct').notNull(),
  /** { "25": 0.25, "30": 0.30, "35": 0.35 } keyed by tier */
  maxPct: json<Record<string, number>>('max_pct').notNull(),
  /** index = years of service 0..10 */
  minSalaryByYos: json<number[]>('min_salary_by_yos').notNull(),
  /** rookieScale[pick-1][year-1] */
  rookieScale: json<number[][]>('rookie_scale').notNull(),
  twoWaySalary: money('two_way_salary').notNull(),
  exhibit10Bonus: money('exhibit10_bonus'),
  avgSalary: money('avg_salary'),
  estimatedAvgSalary: money('estimated_avg_salary'),
  capGrowthMaxPct: num('cap_growth_max_pct'),
  isProjection: bool('is_projection').notNull(),
});

export interface PhaseRange {
  phase: CalendarPhase | CalendarSubEvent;
  start: string;
  end: string;
}

export const leagueCalendar = sqliteTable('league_calendar', {
  season: seasonCol()
    .primaryKey()
    .references(() => season.season),
  phaseRanges: json<PhaseRange[]>('phase_ranges').notNull(),
  /** tradeDeadline, guaranteeDate, qoDeadline, faOpen, ... (R2 LeagueCalendar.keyDates) */
  keyDates: json<Record<string, string | string[]>>('key_dates').notNull(),
});

export const leagueEnvironment = sqliteTable(
  'league_environment',
  {
    id: idPk(),
    season: seasonCol().notNull(),
    threePointFactor: num('three_point_factor').notNull(),
    foulStrictness: num('foul_strictness').notNull(),
    paceFactor: num('pace_factor').notNull(),
    homeCourtFactor: num('home_court_factor').notNull(),
    rulesVersion: ref('rules_version').notNull(),
    calibrationProfileId: ref('calibration_profile_id').references(() => calibrationProfile.id),
    engineVersion: ref('engine_version'),
  },
  (t) => [index('league_environment_season_idx').on(t.season)],
);

export const calibrationProfile = sqliteTable('calibration_profile', {
  id: idPk(),
  engineVersion: ref('engine_version').notNull(),
  targetSetId: ref('target_set_id').notNull(),
  intercepts: json<Record<string, number>>('intercepts').notNull(),
  impactCoefficients: json<Record<string, unknown>>('impact_coefficients'),
  diagnostics: json<Record<string, unknown>>('diagnostics'),
  createdAt: isoDate('created_at').notNull(),
});
