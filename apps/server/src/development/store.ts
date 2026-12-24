import type { CampFocus, PracticeLevel, TrainingProgram } from '@nba/dev';
import { type SaveHandle } from '@nba/schema';
import { savedSettings, updateSettingsNamespace } from '../save/settingsMemo.js';

/**
 * The `settings.development` namespace (Phase 6 development programs). Writers always re-read
 * save_meta and spread every other settings key through unchanged, like `settings.offseason`.
 * Every write happens inside the caller's transaction, so a rollback drops it with everything else.
 */
export interface CampPick { playerId: string; focus: CampFocus }
export interface MentorPair { mentorId: string; menteeId: string }
/** `rehab`: P10-1 opt-in rehab assignment for an injured standard player (logs no Development League minutes while injured). */
export interface GLeagueAssignment { teamId: string; since: string; rehab?: boolean }

/** P10-9 training assignment; user choices persist and CPU prospect plans are assigned by the weekly writer. */
export interface TrainingAssignment { program: TrainingProgram; since: string }
/** P10-9 per-player ledger for one season: weeks applied, rating points gained, badge unlock receipt. */
export interface TrainingRecord { program: TrainingProgram; weeks: number; points: number; lastTick: string; unlockedOn?: string }
export interface ShotDoctorBaseline { catchShoot3: number; freeThrow: number }

export interface AppliedCamp { teamId: string; playerId: string; focus: CampFocus; points: number }
export interface AppliedMentorship { teamId: string; mentorId: string; menteeId: string; points: number }

/** One-time offseason ledger entry, keyed by the ending season. Its presence means "already applied". */
export interface OffseasonProgramsResult {
  season: number;
  date: string;
  camps: AppliedCamp[];
  mentorships: AppliedMentorship[];
  /** User picks that could not apply (player left the team, retired or has no ratings). */
  skipped: { teamId: string; playerId: string; reason: string }[];
  /** Set when an older entry is compacted to its marker and counts. */
  totals?: { camps: number; mentorships: number };
}

export interface DevelopmentSettings {
  version?: 1;
  /** Practice level per team; only the user's team is ever written (CPU teams use NORMAL). */
  practice?: Record<string, PracticeLevel>;
  /** User camp picks: season → team → picks. Absent = the staff default; [] = no camps. */
  camps?: Record<string, Record<string, CampPick[]>>;
  /** User mentor pairs: season → team → pairs. Absent = the staff default; [] = none. */
  mentorships?: Record<string, Record<string, MentorPair[]>>;
  /** User Development League assignments: season → player → assignment (CPU two-ways are assigned implicitly). */
  gLeague?: Record<string, Record<string, GLeagueAssignment>>;
  /** Weekly ticks credited on assignment: season → player → count and the last credited tick date. */
  gLeagueWeeks?: Record<string, Record<string, { weeks: number; lastTick: string }>>;
  /** Date of the last weekly in-season development tick; a tick date never runs twice. */
  lastWeeklyTick?: string;
  /** P10-2: mentees with an active pair at the last weekly tick (read by the daily morale tick). */
  activeMentees?: string[];
  /** Validated at the weekly tick; daily morale rechecks roster identity and current user locks. */
  activeMentorships?: { teamId: string; mentorId: string; menteeId: string }[];
  /** P10-9: season → team → player → assignment. */
  training?: Record<string, Record<string, Record<string, TrainingAssignment>>>;
  /** P10-9: season → player → record; `lastTick` is the per-player receipt (a tick date applies once). */
  trainingLog?: Record<string, Record<string, TrainingRecord>>;
  /** First actual Shot Doctor shooting exposure, keyed by player for life (not by season or coach). */
  shotDoctorBaselines?: Record<string, ShotDoctorBaseline>;
  applied?: Record<string, OffseasonProgramsResult>;
  [k: string]: unknown;
}

export function developmentSettings(save: SaveHandle): DevelopmentSettings {
  return (savedSettings(save).development ?? {}) as DevelopmentSettings;
}

export function writeDevelopmentSettings(save: SaveHandle, fn: (dev: DevelopmentSettings) => DevelopmentSettings): void {
  updateSettingsNamespace(save, 'development', value => ({ ...fn((value ?? {}) as DevelopmentSettings), version: 1 }));
}
