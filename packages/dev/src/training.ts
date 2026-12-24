import { ATTRIBUTE_GROUP_OF, type AttributeKey } from '@nba/schema/enums';
import { WEEKS_PER_SEASON } from './programs.js';

/**
 * P10-9 targeted training programs (GAME conventions). A program aims the weekly in-season
 * `focusedGrowth` at one attribute group or at the three attributes one Phase 9 badge requires.
 * Gains stay bounded by `focusedGrowth` (never above the player's own potential), so training
 * reaches an existing ceiling sooner and cannot raise the league's ceiling (B10).
 *
 * Badges have no tiers in Phase 9 (a badge is a derived bit: all three thresholds met), so a badge
 * goal is an unlock goal only. Once met, the goal becomes maintenance of the same three attributes.
 */
export const SKILL_PROGRAMS = ['CATCH_SHOOT_3', 'PNR_PLAYMAKING', 'PERIMETER_SWITCH_D', 'RIM_PROTECTION', 'POST_SCORING'] as const;
export const BADGE_GOALS = ['MOVEMENT_SHOOTER', 'RIM_RUNNING_LOB_THREAT', 'DROP_COVERAGE_ANCHOR', 'POINT_OF_ATTACK_PEST', 'FLOOR_GENERAL', 'MICROWAVE_SCORER'] as const;
export type SkillProgram = (typeof SKILL_PROGRAMS)[number];
export type BadgeGoal = (typeof BADGE_GOALS)[number];
export type TrainingProgram = SkillProgram | `BADGE_${BadgeGoal}`;
export const TRAINING_PROGRAMS: readonly TrainingProgram[] = [...SKILL_PROGRAMS, ...BADGE_GOALS.map((b) => `BADGE_${b}` as const)];

export const SKILL_PROGRAM_KEYS: Readonly<Record<SkillProgram, readonly AttributeKey[]>> = {
  CATCH_SHOOT_3: ['catchShoot3', 'offBallMovement', 'freeThrow'],
  PNR_PLAYMAKING: ['ballHandling', 'playmaking', 'ballSecurity', 'pullUp3'],
  PERIMETER_SWITCH_D: ['perimeterContest', 'lateralQuickness', 'stealDeflection', 'helpIQ'],
  RIM_PROTECTION: ['rimProtection', 'interiorDefense', 'vertical', 'defRebounding'],
  POST_SCORING: ['postScoring', 'strength', 'foulDrawing', 'rimFinishing'],
};

/** Mirrors `computePlayerBadgeBitmask` (packages/engine/src/playerBadges.ts); a test pins the two together. */
export const BADGE_REQUIREMENTS: Readonly<Record<BadgeGoal, Readonly<Partial<Record<AttributeKey, number>>>>> = {
  MOVEMENT_SHOOTER: { catchShoot3: 85, offBallMovement: 80, stamina: 75 },
  RIM_RUNNING_LOB_THREAT: { rimFinishing: 85, vertical: 80, offBallMovement: 75 },
  DROP_COVERAGE_ANCHOR: { interiorDefense: 85, rimProtection: 85, helpIQ: 80 },
  POINT_OF_ATTACK_PEST: { perimeterContest: 85, lateralQuickness: 85, stealDeflection: 80 },
  FLOOR_GENERAL: { playmaking: 85, basketballIQ: 85, ballSecurity: 80 },
  MICROWAVE_SCORER: { midRange: 85, pullUp3: 85, ballHandling: 80 },
};

/** Specialist coach whose `developer` rating counts for a program (else the player-development staff). */
export function programSpecialist(program: TrainingProgram): 'SHOOTING_COACH' | 'BIG_MAN_COACH' | null {
  if (program === 'CATCH_SHOOT_3' || program === 'BADGE_MOVEMENT_SHOOTER' || program === 'BADGE_MICROWAVE_SCORER') return 'SHOOTING_COACH';
  if (program === 'RIM_PROTECTION' || program === 'POST_SCORING' || program === 'BADGE_DROP_COVERAGE_ANCHOR' || program === 'BADGE_RIM_RUNNING_LOB_THREAT') return 'BIG_MAN_COACH';
  return null;
}

/** Programs per team at once (capacity, like camp slots). */
export const TRAINING_SLOTS_PER_TEAM = 5;
/** GAME: targeted training reallocates 14% of general weekly growth, for both CPU and user trainees. */
export const TARGETED_TRAINING_BASELINE_FACTOR = 0.86;
/** A full season of training is worth 12% of a season's growth on its attributes (spread over weekly ticks). */
export const TRAINING_SEASON_SHARE = 0.12;
export const TRAINING_WEEKLY_SHARE = TRAINING_SEASON_SHARE / WEEKS_PER_SEASON;
export const TRAINING_WEEKLY_MAX_GAIN = 0.5;

export function isTrainingProgram(v: unknown): v is TrainingProgram {
  return typeof v === 'string' && (TRAINING_PROGRAMS as readonly string[]).includes(v);
}

export function badgeOf(program: TrainingProgram): BadgeGoal | null {
  return program.startsWith('BADGE_') ? (program.slice(6) as BadgeGoal) : null;
}

export function programKeys(program: TrainingProgram): readonly AttributeKey[] {
  const badge = badgeOf(program);
  return badge ? (Object.keys(BADGE_REQUIREMENTS[badge]) as AttributeKey[]) : SKILL_PROGRAM_KEYS[program as SkillProgram];
}

/**
 * Age/service efficiency. The band follows age; service only lifts a late-arriving rookie:
 *   age ≤ 22 → 1.0 (highest; covers years 1–3 for normal draftees)
 *   23–26 → 0.65, but a player in years 1–3 aged 23–24 keeps 0.8
 *   27–30 → 0.35;  31+ → 0.2 (maintenance)
 */
export function trainingAgeFactor(age: number, yos: number): number {
  if (age <= 22) return 1;
  if (age <= 26) return yos <= 3 && age <= 24 ? 0.8 : 0.65;
  return age <= 30 ? 0.35 : 0.2;
}

/** From 27, new athletic gains fall off steeply: athletic keys train at a further ×0.25. */
export function athleticFactor(key: AttributeKey, age: number): number {
  return age >= 27 && ATTRIBUTE_GROUP_OF[key] === 'ATHLETIC' ? 0.25 : 1;
}

/** Development minutes (Development League included once, via `effectiveMpg`) scale practice reps: 0.5 at 0 MPG → 1 at 24+. */
export function trainingMinutesFactor(mpg: number): number {
  return 0.5 + 0.5 * Math.min(Math.max(mpg, 0) / 24, 1);
}

/** Badge goal status: met when every threshold is reached; `missing` lists the attributes still short. */
export function badgeProgress(goal: BadgeGoal, current: Readonly<Record<AttributeKey, number>>): { met: boolean; missing: { key: AttributeKey; need: number; have: number }[] } {
  const missing = (Object.entries(BADGE_REQUIREMENTS[goal]) as [AttributeKey, number][])
    .filter(([k, need]) => current[k] < need).map(([key, need]) => ({ key, need, have: current[key] }));
  return { met: missing.length === 0, missing };
}
