import type { Rng } from '@nba/core';
import { ATTRIBUTE_GROUP_OF, ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { baseRate, effectivePotential, type AttrValues, type TickResult } from './development.js';

/**
 * Development programs (ROADMAP Phase 6, standing ruling B11): practice/load, offseason camps,
 * Development League assignment and mentorship. Every number here is a **GAME convention** (no sourced League
 * equivalent exists), kept small and bounded so the league's rating distribution stays inside the
 * B10 band over long careers (see `docs/handoffs/player-development.md` for the 12-season check).
 *
 * The rules are pure; the server owns capacity checks, persistence and the one-time ledger.
 */

// ── Practice and load ────────────────────────────────────────────────────────────────────────

export const PRACTICE_LEVELS = ['LIGHT', 'NORMAL', 'HEAVY'] as const;
export type PracticeLevel = (typeof PRACTICE_LEVELS)[number];

export interface PracticeEffect {
  /** Multiplier on the weekly in-season development share (`DevelopmentContext.practice`). */
  development: number;
  /** Multiplier on the per-game injury hazard (`HazardContext.load`). */
  injury: number;
  /** Starting freshness (0–100) on a rested night and on the second night of a back-to-back. */
  freshness: { rested: number; backToBack: number };
}

/** GAME convention. NORMAL is exactly the pre-Phase-6 behaviour (multipliers 1, freshness 100 / 92). */
export const PRACTICE_EFFECTS: Readonly<Record<PracticeLevel, PracticeEffect>> = {
  LIGHT: { development: 0.85, injury: 0.9, freshness: { rested: 100, backToBack: 95 } },
  NORMAL: { development: 1, injury: 1, freshness: { rested: 100, backToBack: 92 } },
  HEAVY: { development: 1.15, injury: 1.15, freshness: { rested: 97, backToBack: 89 } },
};

export const DEFAULT_PRACTICE: PracticeLevel = 'NORMAL';

export function isPracticeLevel(v: unknown): v is PracticeLevel {
  return typeof v === 'string' && (PRACTICE_LEVELS as readonly string[]).includes(v);
}

// ── Focused growth (shared by camps and mentorship) ──────────────────────────────────────────

export interface FocusedGrowthContext {
  age: number;
  /** Fraction of a season's growth this one-time effect applies. */
  share: number;
  /** Largest gain for any one attribute (0–100 scale). */
  maxGain: number;
  workEthic?: number;
  devStaffRating?: number;
  /** Imported-potential calibration k (`importedRealization`, ruling C5). Omit for drafted/generated players. */
  realization?: number;
}

/** Older players still get a small "maintenance" rate toward ceilings lost to decline. */
const FOCUSED_MIN_BASE = 0.5;

/**
 * One-time growth on a set of attributes. Never negative, never above `maxGain` per attribute, and
 * never above the attribute's potential: it moves players toward their existing ceiling sooner and
 * cannot raise the league's ceiling (the inflation guard).
 */
export function focusedGrowth(current: AttrValues, potential: AttrValues, keys: readonly AttributeKey[], ctx: FocusedGrowthContext, rng: Rng | null): TickResult {
  const coach = 0.7 + 0.006 * (ctx.devStaffRating ?? 50);
  const ethic = 0.6 + 0.008 * (ctx.workEthic ?? 50);
  const share = Math.min(Math.max(ctx.share, 0), 1);
  const next = { ...current };
  const delta = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 0])) as AttrValues;
  // Same calibrated ceiling as progressTick (ruling C5): programs aim at the effective potential.
  const target = effectivePotential(current, potential, ctx.realization);
  for (const k of keys) {
    const cur = current[k];
    const pot = Math.max(target[k], cur);
    const gap = Math.min(Math.max((pot - cur) / 15, 0), 1.4);
    if (gap <= 0) continue;
    const base = Math.max(baseRate(k, ctx.age), FOCUSED_MIN_BASE);
    let d = base * gap * coach * ethic * share;
    if (rng) d += rng.nextNormal(0, 0.25 * Math.sqrt(share) * Math.min(gap, 1));
    d = Math.min(Math.max(d, 0), ctx.maxGain, pot - cur);
    next[k] = cur + d;
    delta[k] = d;
  }
  return { current: next, delta };
}

// ── Offseason camps ──────────────────────────────────────────────────────────────────────────

export const CAMP_FOCI = ['SHOOTING', 'FINISHING', 'PLAYMAKING', 'DEFENSE', 'REBOUNDING', 'CONDITIONING', 'BASKETBALL_IQ'] as const;
export type CampFocus = (typeof CAMP_FOCI)[number];

export const CAMP_FOCUS_KEYS: Readonly<Record<CampFocus, readonly AttributeKey[]>> = {
  SHOOTING: ['midRange', 'catchShoot3', 'pullUp3', 'freeThrow'],
  FINISHING: ['rimFinishing', 'postScoring', 'foulDrawing'],
  PLAYMAKING: ['ballHandling', 'playmaking', 'ballSecurity'],
  DEFENSE: ['perimeterContest', 'interiorDefense', 'rimProtection', 'stealDeflection', 'foulDiscipline'],
  REBOUNDING: ['offRebounding', 'defRebounding', 'screenSetting'],
  // Durability is deliberately absent: a camp does not make bodies injury-proof.
  CONDITIONING: ['speed', 'acceleration', 'lateralQuickness', 'vertical', 'strength', 'stamina'],
  BASKETBALL_IQ: ['offBallMovement', 'shotIQ', 'helpIQ', 'basketballIQ'],
};

/** GAME convention: camp slots per team per offseason (the capacity limit). */
export const CAMP_SLOTS_PER_TEAM = 3;
/** GAME convention: a camp is worth 16% of a season's growth on its group (R1's 0.10 camp share × 1.6 focus). */
export const CAMP_SHARE = 0.16;
export const CAMP_MAX_GAIN = 2;

export function isCampFocus(v: unknown): v is CampFocus {
  return typeof v === 'string' && (CAMP_FOCI as readonly string[]).includes(v);
}

/** The group with the lowest mean current rating (the CPU default focus). Ties go to the earlier focus. */
export function weakestFocus(current: AttrValues): CampFocus {
  let best: CampFocus = CAMP_FOCI[0];
  let low = Infinity;
  for (const f of CAMP_FOCI) {
    const keys = CAMP_FOCUS_KEYS[f];
    const m = keys.reduce((s, k) => s + current[k], 0) / keys.length;
    if (m < low) { low = m; best = f; }
  }
  return best;
}

// ── Mentorship ───────────────────────────────────────────────────────────────────────────────

/** GAME conventions (R1 §2.9 used age ≥ 29; years of service keeps journeyman rookies out). */
export const MENTOR_MIN_AGE = 30;
export const MENTOR_MIN_YOS = 8;
export const MENTEE_MAX_AGE = 23;
export const MENTEE_MAX_YOS = 3;
/** Capacity: pairs per team per season. Each mentor takes one mentee; each mentee has one mentor. */
export const MENTOR_PAIRS_PER_TEAM = 2;
export const MENTOR_SHARE = 0.08;
export const MENTOR_MAX_GAIN = 1.5;
/**
 * P10-2: the season's mentorship share is split, never added twice. Half transfers week by week
 * during the regular season (WEEKS_PER_SEASON ticks), the other half in the offseason step.
 */
export const MENTOR_IN_SEASON_FRACTION = 0.5;
export const MENTOR_OFFSEASON_SHARE = MENTOR_SHARE * (1 - MENTOR_IN_SEASON_FRACTION);
/** GAME convention (P10-2): a mentee keeps 60% of a negative playing-time morale signal (40% dampening). */
export const MENTEE_FRUSTRATION_FACTOR = 0.6;
export const MENTOR_KEYS: readonly AttributeKey[] = ATTRIBUTE_KEYS.filter((k) => ATTRIBUTE_GROUP_OF[k] === 'IQ_MENTAL');

export function isMentorEligible(p: { age: number | null; yos: number }): boolean {
  return p.age !== null && p.age >= MENTOR_MIN_AGE && p.yos >= MENTOR_MIN_YOS;
}

export function isMenteeEligible(p: { age: number | null; yos: number }): boolean {
  return p.age !== null && p.age <= MENTEE_MAX_AGE && p.yos <= MENTEE_MAX_YOS;
}

/** 0.5–1.5: the mentor's basketball IQ, composure and consistency (50 = ×1). */
export function mentorScale(mentor: AttrValues): number {
  const m = (mentor.basketballIQ + mentor.composure + mentor.consistency) / 3;
  return Math.min(1.5, Math.max(0.5, 1 + (m - 50) / 50));
}

// ── Development League ─────────────────────────────────────────────────────────────────────────────────

/** GAME convention: minutes an assigned player plays per Development League game (no Development League games are simulated). */
export const G_LEAGUE_MPG = 28;
/** R1 §2.8: Development League minutes count 0.8 toward development minutes. */
export const G_LEAGUE_WEIGHT = 0.8;
/** GAME convention: players a team may have on assignment at once. */
export const G_LEAGUE_MAX_ASSIGNED = 4;
/** GAME convention: standard-contract players who must stay with the League team. */
export const G_LEAGUE_MIN_NBA_STANDARD = 10;
/** Research 02 §roster rules: players with three or fewer years of service can be assigned; two-ways freely. */
export const G_LEAGUE_MAX_YOS = 3;
/** Weekly ticks in a regular season (35% share over ~25 weeks, as in the season loop). */
export const WEEKS_PER_SEASON = 25;

export function isGLeagueEligible(p: { slotType: string; yos: number }): boolean {
  return p.slotType === 'TWO_WAY' || (p.slotType === 'STANDARD' && p.yos <= G_LEAGUE_MAX_YOS);
}

/** One weekly in-season mentorship share (mentor scale applied by the caller via `mentorScale`). */
export const MENTOR_WEEKLY_SHARE = (MENTOR_SHARE * MENTOR_IN_SEASON_FRACTION) / WEEKS_PER_SEASON;

/** Development minutes for a player on assignment: Development League minutes at weight 0.8, never below his League minutes. */
export function effectiveMpg(nbaMpg: number, assigned: boolean): number {
  return assigned ? Math.max(nbaMpg, G_LEAGUE_MPG * G_LEAGUE_WEIGHT) : nbaMpg;
}

/** Season development minutes for the yearly step, crediting the share of weekly ticks spent on assignment. */
export function seasonMpgWithGLeague(nbaMpg: number, weeksAssigned: number): number {
  const f = Math.min(Math.max(weeksAssigned / WEEKS_PER_SEASON, 0), 1);
  return nbaMpg + (effectiveMpg(nbaMpg, true) - nbaMpg) * f;
}

/** P10-1: young Development League assignees (age <= 23, OVR <= 74) grow 1.25x at 19 or younger down to 1.18x at 23. */
export const G_LEAGUE_GROWTH = { maxAge: 23, maxOverall: 74, atYoungest: 1.25, atOldest: 1.18 } as const;
/**
 * Growth-context multiplier for one weekly tick. Injured players, veterans and non-assignees are unaffected (1).
 * The planned 0.85x for young League players under 6 MPG is NOT applied: it broke the B10 12-season talent band
 * (70+ count -15.7% vs the 15% limit, seed 41, programs off) and double-counts progressTick's minutes term.
 */
export function developmentGrowthMultiplier(p: { age: number; overall: number; assigned: boolean; healthy: boolean }): number {
  if (!p.healthy || !p.assigned || p.age > G_LEAGUE_GROWTH.maxAge || p.overall > G_LEAGUE_GROWTH.maxOverall) return 1;
  const t = Math.min(Math.max((p.age - 19) / (G_LEAGUE_GROWTH.maxAge - 19), 0), 1);
  return G_LEAGUE_GROWTH.atYoungest + (G_LEAGUE_GROWTH.atOldest - G_LEAGUE_GROWTH.atYoungest) * t;
}

/** P10-1: an injured standard player of any service time may go on a rehab assignment, only with explicit opt-in. */
export function isGLeagueRehabEligible(p: { slotType: string; injured: boolean }): boolean {
  return p.slotType === 'STANDARD' && p.injured;
}
