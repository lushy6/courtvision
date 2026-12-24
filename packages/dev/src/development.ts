import type { Rng } from '@nba/core';
import { overallRating, type Attributes } from '@nba/engine';
import { ATTRIBUTE_GROUP_OF, ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';

/**
 * Player development (research R1 §2.4–2.6; MASTER_SPEC §4.5).
 *
 *   growth (Base > 0):   Δ = Base_g(age) · Gap · Coach · Minutes_g · Ethic · Focus · Facility · share + Noise
 *   decline (Base < 0):  Δ = Base_g(age) · Regress · share · N(1, 0.25)⁺
 *
 * `share` is the fraction of a season's change applied by this tick (offseason 0.55, camp 0.10,
 * in-season weekly ticks sharing 0.35), so one function serves every progression tick. Values are on
 * the internal 0–100 scale and kept as floats; persistence rounds stochastically (`stochasticRound`)
 * so small in-season deltas are neither lost nor biased.
 */

export type AttrValues = Record<AttributeKey, number>;

/** Base change per season (attribute points), ages 19…36+ (R1 §2.5). */
const AGE_TABLE: Record<'ATHLETIC' | 'SKILL' | 'IQ_MENTAL', readonly number[]> = {
  //          19    20    21    22    23    24    25    26    27    28    29    30    31    32    33    34    35    36
  ATHLETIC: [3.0, 2.5, 2.0, 1.4, 0.8, 0.4, 0.0, -0.2, -0.4, -0.7, -1.0, -1.5, -2.0, -2.6, -3.2, -4.0, -4.8, -5.5],
  SKILL: [4.0, 3.8, 3.4, 3.0, 2.5, 2.0, 1.5, 1.0, 0.6, 0.3, 0.0, -0.2, -0.5, -0.8, -1.2, -1.6, -2.0, -2.5],
  IQ_MENTAL: [3.0, 3.0, 2.9, 2.7, 2.4, 2.1, 1.8, 1.5, 1.2, 0.9, 0.6, 0.4, 0.2, 0.0, 0.0, -0.3, -0.5, -0.8],
};

/** Shooting peaks later (Skill curve, 2 years younger); stamina/durability earlier (Athletic, 1 year older). */
const AGE_SHIFT: Partial<Record<AttributeKey, number>> = {
  catchShoot3: -2,
  pullUp3: -2,
  freeThrow: -2,
  stamina: +1,
  durability: +1,
};

/** Athletic growth doesn't need game minutes (R1 §2.4). */
const MINUTES_INDEPENDENT = new Set<string>(['ATHLETIC']);

function curve(values: readonly number[], age: number): number {
  const x = Math.min(Math.max(age - 19, 0), values.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = values[i]!;
  const b = values[Math.min(i + 1, values.length - 1)]!;
  return a + (b - a) * f;
}

/** Expected change per full season for `key` at `age` (fractional ages interpolate). */
export function baseRate(key: AttributeKey, age: number): number {
  return curve(AGE_TABLE[ATTRIBUTE_GROUP_OF[key]], age + (AGE_SHIFT[key] ?? 0));
}

export interface DevelopmentContext {
  /** Age at the tick, fractional years. */
  age: number;
  /** Share of a season's change this tick applies (0–1). */
  share: number;
  /** Effective minutes per game this season (League + 0.8 × Development League). */
  mpg: number;
  /** 0–100; 50 = average professional. */
  workEthic?: number;
  /** Blended head coach + player-development staff rating, 0–100. */
  devStaffRating?: number;
  /** Practice facility tier 1–5. */
  facilityTier?: number;
  /** Sports science / medical tier 1–5 (slows decline). */
  sportsSciTier?: number;
  /** Attributes in the player's focused development cluster (×1.6; others ×0.9). Omit = no focus (×1). */
  focus?: ReadonlySet<AttributeKey>;
  /** Practice intensity multiplier for in-season ticks (rest 0.5 … normal 1 … intense 1.15). */
  practice?: number;
  /** Imported-potential calibration k (`importedRealization`, ruling C5). Omit for drafted/generated players. */
  realization?: number;
  /** P10-1 growth context (`developmentGrowthMultiplier`): scales positive expected growth only, never decline or noise. */
  growthMultiplier?: number;
}

export interface TickResult {
  current: AttrValues;
  delta: AttrValues;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Piecewise-linear lookup over [x, y] knots (flat outside the first and last knot). */
function knots(points: readonly (readonly [number, number])[], x: number): number {
  if (x <= points[0]![0]) return points[0]![1];
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    if (x <= x1) {
      const [x0, y0] = points[i - 1]!;
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1]![1];
}

/**
 * Potential calibration (ruling C5, user-approved GAME convention (A1); docs/handoffs/player-development.md
 * "Calibration"). The league import's hidden potential is `current + headroom(age) + |noise|` with headroom
 * 20/17/14/11/8/5/3/1 at ages 19…26 (tools/league-import ratings/derive.ts). That headroom is the same for
 * every player of an age, so it carries no talent signal, and it sits far above where careers land (ages
 * 18–21 average potential OVR 97 against current 74.6; ages 25–30 are 76–79). Growing toward it lifted the
 * whole league (mean OVR 76.4 → 88.4 over 12 seasons).
 *
 * For players whose potential came from the import, growth therefore aims at an **effective** potential,
 * derived on the fly and never stored:
 *
 *   effective = current + k · max(0, potential − current),   k = SCALE · talent(OVR) · age(age)
 *
 * - talent: 0 at OVR ≤ 62 rising linearly to 1 at OVR ≥ 86, so better players realise more of the headroom
 *   (the draft generator's growth is talent-correlated the same way) and the league keeps its spread. Raw
 *   players (work-queue Item 3) get a low ramp underneath it: 0.10 at OVR ≤ 58 rising to 0.233 at 62, held
 *   there until the main curve passes it (OVR ≈ 67.6), so a 58–62 OVR prospect keeps k ≈ 0.04–0.09 at 21.
 * - age: 1 through 21, 0.85 at 24, 0 from 29, so imported headroom is used up while young and careers peak
 *   in the late 20s instead of growing into the 30s.
 *
 * The stored potential is untouched: it stays the imported/drifted value the UI already shows as potential.
 * Drafted and generated players (their own talent-correlated ceilings) are not calibrated: callers omit
 * `realization` and get exactly the pre-calibration growth. Everything is a pure function of public state
 * (age, OVR, provenance), so there is nothing to store, migrate or replay.
 */
export const IMPORTED_REALIZATION = {
  /** GAME convention (C5): the largest share of the imported headroom growth aims at. */
  scale: 0.4,
  /** GAME convention (C5): OVR at which the talent term starts (0) and the width to reach 1. */
  ovrFloor: 62,
  ovrRange: 24,
  /**
   * GAME convention (work-queue Item 3, coordinator-approved 2026-11-11: "Item 3 raw-prospect ramp under
   * C5 curve"; the deviation from the work queue's league-wide 55/30 constants is recorded in
   * docs/handoffs/player-development.md "Item 3"): the raw-prospect ramp, talent = clamp((OVR − 55) / 30, 0.10, 1)
   * up to OVR `rawCap`, so OVR ≤ 62 no longer zeroes k (k = 0.04 at ≤ 58, 0.093 at 62, ages ≤ 21). Above
   * `rawCap` it holds its 62 value until the C5 curve takes over, so it never changes k at OVR ≥ 68, the
   * calibrated bulk of the league (the spec's 55/30 curve applied league-wide lifts 68–85 OVR growth and
   * breaks C5 flatness: 80+ count +21%, mean +2.2% by year 12).
   */
  rawFloor: 55,
  rawRange: 30,
  rawCap: 62,
  talentFloor: 0.1,
  /** GAME convention (C5): age taper knots [age, factor]. */
  ageKnots: [[21, 1], [24, 0.85], [29, 0]] as const,
} as const;

/** The displayed OVR (engine OVR + the import's per-player offset, rounded, 0–99), as the read model shows it. */
export function displayOverall(current: AttrValues, offset: number): number {
  return clamp(Math.round(overallRating(current as Attributes) + offset), 0, 99);
}

/** k for a player whose potential came from the league import, at `age` with displayed OVR `overall`. */
export function importedRealization(age: number, overall: number): number {
  const c = IMPORTED_REALIZATION;
  const main = clamp((overall - c.ovrFloor) / c.ovrRange, 0, 1);
  const raw = clamp((Math.min(overall, c.rawCap) - c.rawFloor) / c.rawRange, c.talentFloor, 1);
  const talent = Math.max(main, raw);
  return c.scale * talent * knots(c.ageKnots, age);
}

/** The ceiling growth aims at: current + k × the positive gap to potential. k omitted = the potential itself. */
export function effectivePotential(current: AttrValues, potential: AttrValues, k?: number): AttrValues {
  if (k === undefined) return potential;
  const out = {} as AttrValues;
  for (const key of ATTRIBUTE_KEYS) out[key] = current[key] + clamp(k, 0, 1) * Math.max(0, potential[key] - current[key]);
  return out;
}

/**
 * Aging decline multiplier on every negative base rate (ruling C5, GAME convention): ×1 through 29, ×1.4 at
 * 31, ×1.8 from 34. The R1 table alone moved a 32-year-old only −0.7 OVR a season and left 34-year-old stars
 * at 98, so stars never aged out of the top tiers.
 */
export const AGING_DECLINE_KNOTS = [[29, 1], [31, 1.4], [34, 1.8]] as const;

export function agingDecline(age: number): number {
  return knots(AGING_DECLINE_KNOTS, age);
}

/** One progression tick for one player. Pure given the RNG state. */
export function progressTick(current: AttrValues, potential: AttrValues, ctx: DevelopmentContext, rng: Rng | null): TickResult {
  const we = ctx.workEthic ?? 50;
  const coach = 0.7 + 0.006 * (ctx.devStaffRating ?? 50);
  const ethic = 0.6 + 0.008 * we;
  const facility = 1 + 0.04 * ((ctx.facilityTier ?? 1) - 1);
  const minutes = 0.75 + (0.5 * Math.min(Math.max(ctx.mpg, 0), 32)) / 32;
  const regress = 1.3 - 0.005 * we - 0.05 * ((ctx.sportsSciTier ?? 1) - 1);
  const practice = ctx.practice ?? 1;
  const share = clamp(ctx.share, 0, 1);

  const next = { ...current };
  const delta = {} as AttrValues;
  const target = effectivePotential(current, potential, ctx.realization);
  const decline = agingDecline(ctx.age);
  for (const k of ATTRIBUTE_KEYS) {
    const base = baseRate(k, ctx.age);
    const cur = current[k];
    const pot = Math.max(target[k], cur);
    let d: number;
    if (base > 0) {
      const gap = clamp((pot - cur) / 15, 0, 1.4);
      const mins = MINUTES_INDEPENDENT.has(ATTRIBUTE_GROUP_OF[k]) ? 1 : minutes;
      const focus = ctx.focus ? (ctx.focus.has(k) ? 1.6 : 0.9) : 1;
      d = base * gap * coach * mins * ethic * focus * facility * practice * share * (ctx.growthMultiplier ?? 1);
      // Noise scales with √share so a season of weekly ticks has the same spread as one big tick.
      if (rng && gap > 0) d += rng.nextNormal(0, (0.35 * base + 0.5) * Math.sqrt(share) * Math.min(gap, 1));
      next[k] = clamp(cur + d, 0, Math.max(pot, cur));
    } else {
      const jitter = rng ? Math.max(0, rng.nextNormal(1, 0.25)) : 1;
      d = base * regress * share * jitter * decline;
      next[k] = clamp(cur + d, 0, 100);
    }
    delta[k] = next[k] - cur;
  }
  return { current: next, delta };
}

export interface PotentialContext {
  age: number;
  mpg: number;
  workEthic?: number;
  /** Consecutive prior seasons with fewer than 8 effective MPG. */
  lowMinutesSeasons?: number;
  focus?: ReadonlySet<AttributeKey>;
}

export interface PotentialResult {
  potential: AttrValues;
  breakout: AttributeKey[] | null;
  bust: boolean;
}

/** Offseason potential drift (R1 §2.6): young players' ceilings move; breakouts and busts. */
export function offseasonPotential(current: AttrValues, potential: AttrValues, ctx: PotentialContext, rng: Rng): PotentialResult {
  const out = { ...potential };
  if (ctx.age > 24) return { potential: out, breakout: null, bust: false };
  const ethic = 0.6 + 0.008 * (ctx.workEthic ?? 50);
  const minutesBonus = ctx.mpg >= 24 ? 0.6 : ctx.mpg >= 15 ? 0.3 : 0;
  const bust = (ctx.lowMinutesSeasons ?? 0) >= 2 && ctx.age <= 23;
  for (const k of ATTRIBUTE_KEYS) {
    let p = out[k] + rng.nextNormal(0, 1.5) + 0.3 * (ethic - 1) * 10 + minutesBonus;
    if (bust) p -= rng.nextInt(1, 3);
    out[k] = clamp(p, current[k], 99);
  }
  let breakout: AttributeKey[] | null = null;
  if (rng.chance(0.04 + 0.0005 * ((ctx.workEthic ?? 50) - 50))) {
    const pool = ctx.focus && ctx.focus.size ? [...ctx.focus] : ATTRIBUTE_KEYS.filter((k) => ATTRIBUTE_GROUP_OF[k] === 'SKILL');
    const n = Math.min(pool.length, rng.nextInt(2, 4));
    breakout = [];
    for (let i = 0; i < n; i++) {
      const k = pool.splice(rng.nextInt(0, pool.length - 1), 1)[0]!;
      out[k] = clamp(out[k] + rng.nextInt(3, 7), current[k], 99);
      breakout.push(k);
    }
  }
  return { potential: out, breakout, bust };
}

/** Round x to an integer with E[result] = x (keeps small in-season deltas unbiased). */
export function stochasticRound(x: number, rng: Rng): number {
  const f = Math.floor(x);
  return f + (rng.nextFloat() < x - f ? 1 : 0);
}

export interface ProjectionPoint {
  age: number;
  season: number;
  overall: number;
}

/**
 * Expected (noise-free) career path: OVR at the start of each of the next `years` seasons.
 * Uses the full-season formula with the player's current minutes and no potential drift.
 */
export function projectCareer(
  current: AttrValues,
  potential: AttrValues,
  opts: {
    age: number; season: number; years: number; mpg: number; workEthic?: number; devStaffRating?: number;
    /** Set for a player whose potential came from the league import: his OVR offset (ruling C5 calibration). */
    importedOffset?: number;
  },
): ProjectionPoint[] {
  const points: ProjectionPoint[] = [{ age: Math.floor(opts.age), season: opts.season, overall: overallRating(current as Attributes) }];
  let cur = current;
  for (let y = 1; y <= opts.years; y++) {
    const ctx: DevelopmentContext = { age: opts.age + y - 1, share: 1, mpg: opts.mpg };
    if (opts.workEthic !== undefined) ctx.workEthic = opts.workEthic;
    if (opts.devStaffRating !== undefined) ctx.devStaffRating = opts.devStaffRating;
    if (opts.importedOffset !== undefined) ctx.realization = importedRealization(ctx.age, displayOverall(cur, opts.importedOffset));
    cur = progressTick(cur, potential, ctx, null).current;
    points.push({ age: Math.floor(opts.age) + y, season: opts.season + y, overall: overallRating(cur as Attributes) });
  }
  return points;
}
