// tools/league-import/src/ratings/sources/nba2k.ts
/**
 * League 2K27 as the primary attribute source (spec §2, as repealed 2026-11-06).
 *
 * This module answers one question: given 2K's 35 attributes and 53 badges for a player, what are
 * this project's 32 attributes? It is a TRANSLATION, not a derivation — nothing here reads a box
 * score, and nothing here calls `estimateImpact`.
 *
 * Three things make that translation non-trivial, and each is handled explicitly below.
 *
 * 1. THE VOCABULARIES DIFFER. 2K has 35 attributes, this project has 32, and they are not the same
 *    fields renamed. 18 are a near-direct match, 10 are blends, and 4 have no 2K attribute at all.
 *    `RECIPES_2K` states every one of them; a target with no entry throws at module load.
 *
 * 2. THE SCALES DIFFER, per attribute, by a lot. Measured over the 522 rostered 2K27 players:
 *
 *      2K                            this project
 *      stamina        86.1 +/-  5.2  stamina        44.6 +/- 14.7
 *      standingDunk   51.9 +/- 20.3  rimFinishing   47.2 +/- 10.7
 *      pooled (35)    66.6 +/- 17.1  pooled (32)    47.2 +/- 11.6
 *
 *    Writing raw 2K values in would put every input ~20 points outside the domain
 *    `IMPACT_COEFFICIENTS` was fitted on, and would let one attribute out-vote another purely
 *    because 2K spreads it wider. So each blend is converted to a z-score against 2K's own league
 *    moments and re-expressed in the project's moments for that target (`standardiseToTarget`). The
 *    map is affine, so 2K's ordering of players survives EXACTLY — Spearman 1.0 against the raw 2K
 *    column for every direct match.
 *
 *    This deliberately does NOT standardise within position bucket. Both leagues encode the same
 *    positional structure at nearly the same size — project rimProtection runs G 41.1 to C 59.0
 *    (1.67 sd), 2K block runs G 44.4 to C 73.4 (1.77 sd) — so a league-wide map carries it over,
 *    while a bucket-wise map would flatten it and make a guard's good block equal a centre's.
 *
 * 3. BADGES CARRY SIGNAL THE ATTRIBUTES DO NOT. Three of the four targets with no 2K attribute
 *    (`acceleration`, `screenSetting`, `offBallMovement`) are exactly the skills 2K expresses as
 *    badges instead — Flash and Pace, Brick Wall and Immovable Enforcer, Slippery Off-Ball. So
 *    badges are read as a bounded bonus on the blend (`BADGE_TARGETS`), not kept as decoration.
 *    The combined score is then re-standardised so badges do not inflate league means and spreads.
 *
 * The two targets left with NO 2K source of either kind are `clutch` and `composure`: 2K27 has no
 * such attribute, and its 53-badge set has no clutch badge either. Those two keep whatever the
 * caller already had, and the result reports them, rather than inventing a number.
 *
 * Not redistributable: 2KRatings-derived, licensed for this machine's personal use only.
 */
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema';

/** 2K27's attribute vocabulary, exactly as the public endpoint spells it. 35 keys. */
export const NBA2K_ATTRIBUTE_KEYS = [
  'agility', 'ballHandle', 'block', 'closeShot', 'defensiveConsistency', 'defensiveRebound',
  'drawFoul', 'drivingDunk', 'drivingLayup', 'durability', 'freeThrow', 'hands', 'helpDefenseIQ',
  'hustle', 'interiorDefense', 'midRangeShot', 'offensiveConsistency', 'offensiveRebound',
  'passAccuracy', 'passIQ', 'passPerception', 'passVision', 'perimeterDefense', 'postControl',
  'postFade', 'postHook', 'shotIQ', 'speed', 'speedWithBall', 'stamina', 'standingDunk', 'steal',
  'strength', 'threePointShot', 'vertical',
] as const;
export type Nba2kKey = (typeof NBA2K_ATTRIBUTE_KEYS)[number];

const KEY_SET: ReadonlySet<string> = new Set<string>(NBA2K_ATTRIBUTE_KEYS);

/**
 * One target attribute's translation. `weights` need not sum to 1 — they are renormalised over the
 * 2K columns actually present for the player, so a missing column degrades the blend instead of
 * silently reading as zero.
 */
export interface Recipe2k {
  weights: Partial<Record<Nba2kKey, number>>;
  /** Why these columns, in one line, for the manifest and for the next reader. */
  note: string;
}

/**
 * Every one of this project's 32 attributes, and what 2K column(s) stand in for it.
 *
 * `null` means 2K27 has no attribute AND no badge for this skill. There are two, and they are not
 * an oversight: a blend invented from `offensiveConsistency` would look like evidence and be none.
 *
 * Direct matches are written as a single weight of 1 rather than collapsed to a bare string, so
 * every target reads the same way and a direct match can grow a second column without a reshape.
 */
export const RECIPES_2K: Readonly<Record<AttributeKey, Recipe2k | null>> = Object.freeze({
  // --- ATHLETIC -------------------------------------------------------------------------------
  speed: { weights: { speed: 1 }, note: 'direct' },
  acceleration: {
    weights: { agility: 0.6, speed: 0.4 },
    note: 'no 2K acceleration column; agility is its burst/change-of-direction measure, weighted over top-end speed',
  },
  lateralQuickness: {
    weights: { agility: 1 },
    note: 'agility is 2K lateral/COD; perimeterDefense is reserved for perimeterContest',
  },
  vertical: { weights: { vertical: 1 }, note: 'direct' },
  strength: { weights: { strength: 1 }, note: 'direct' },
  stamina: { weights: { stamina: 1 }, note: 'direct' },
  durability: { weights: { durability: 1 }, note: 'direct' },
  // --- SKILL, offence -------------------------------------------------------------------------
  rimFinishing: {
    weights: { drivingLayup: 0.4, drivingDunk: 0.3, closeShot: 0.2, standingDunk: 0.1 },
    note: '2K splits finishing four ways; layup leads as the most-used of the four',
  },
  postScoring: { weights: { postControl: 0.4, postHook: 0.3, postFade: 0.3 }, note: 'the three 2K post columns' },
  midRange: { weights: { midRangeShot: 1 }, note: 'direct' },
  catchShoot3: {
    weights: { threePointShot: 1 },
    note: 'one 2K 3PT column; the catch-and-shoot share rides on the Set and Fire badge',
  },
  pullUp3: {
    weights: { threePointShot: 0.7, ballHandle: 0.3 },
    note: 'same 3PT column discounted by handle: a pull-up three needs the shot created first',
  },
  freeThrow: { weights: { freeThrow: 1 }, note: 'direct' },
  ballHandling: { weights: { ballHandle: 0.7, speedWithBall: 0.3 }, note: 'handle, and whether it survives at speed' },
  playmaking: {
    weights: { passVision: 0.4, passAccuracy: 0.3, passIQ: 0.3 },
    note: 'the three 2K passing columns; vision leads as the creation signal',
  },
  ballSecurity: {
    weights: { hands: 0.5, passIQ: 0.3, ballHandle: 0.2 },
    note: 'turnover avoidance: hands is the 2K catch/secure column, passIQ the decision half',
  },
  screenSetting: {
    weights: { strength: 0.7, hustle: 0.3 },
    note: 'no 2K screen column; strength is the physical floor, Brick Wall/Immovable Enforcer carry the skill',
  },
  offRebounding: { weights: { offensiveRebound: 1 }, note: 'direct' },
  foulDrawing: { weights: { drawFoul: 1 }, note: 'direct' },
  // --- SKILL, defence -------------------------------------------------------------------------
  perimeterContest: { weights: { perimeterDefense: 1 }, note: 'direct' },
  interiorDefense: { weights: { interiorDefense: 1 }, note: 'direct' },
  rimProtection: { weights: { block: 1 }, note: 'direct' },
  stealDeflection: {
    weights: { steal: 0.7, passPerception: 0.3 },
    note: 'steal, plus the 2K read-the-pass column for the deflection half',
  },
  defRebounding: { weights: { defensiveRebound: 1 }, note: 'direct' },
  foulDiscipline: {
    weights: { defensiveConsistency: 0.5, helpDefenseIQ: 0.5 },
    note: 'no 2K foul column; staying down and rotating early are what it measures, and both run high-is-good like the target',
  },
  // --- IQ / MENTAL ----------------------------------------------------------------------------
  offBallMovement: {
    weights: { agility: 0.5, hustle: 0.5 },
    note: 'no 2K off-ball column; Slippery Off-Ball and Pace carry the skill over this physical floor',
  },
  shotIQ: { weights: { shotIQ: 1 }, note: 'direct' },
  helpIQ: { weights: { helpDefenseIQ: 1 }, note: 'direct' },
  basketballIQ: {
    weights: { passIQ: 0.35, shotIQ: 0.25, helpDefenseIQ: 0.25, passPerception: 0.15 },
    note: 'all four 2K IQ-flavoured columns, across both ends',
  },
  clutch: null,
  composure: null,
  consistency: {
    weights: { offensiveConsistency: 0.5, defensiveConsistency: 0.5 },
    note: 'the two 2K consistency columns, evenly',
  },
});

/**
 * Badges that speak to a project attribute, as a bounded bonus on top of the blend.
 *
 * Only badges with a real claim on a target are listed: this is a bonus for a named skill, not a
 * general reward for owning badges. The gap attributes (`acceleration`, `screenSetting`,
 * `offBallMovement`, `ballSecurity`) are where this does the real work; elsewhere it separates a
 * specialist from someone with the same raw column.
 */
export const BADGE_TARGETS: Readonly<Record<string, readonly AttributeKey[]>> = Object.freeze({
  // Physical, and acceleration — the attribute 2K does not have.
  Flash: ['acceleration'],
  'Lightning Launch': ['acceleration', 'ballHandling'],
  Pace: ['acceleration', 'offBallMovement'],
  'Work Horse': ['stamina', 'offRebounding'],
  'Pogo Stick': ['vertical', 'offRebounding'],
  Bruiser: ['strength', 'rimFinishing'],
  // Screen setting — the attribute 2K does not have.
  'Brick Wall': ['screenSetting'],
  'Immovable Enforcer': ['screenSetting', 'interiorDefense'],
  // Off-ball movement — the attribute 2K does not have.
  'Slippery Off-Ball': ['offBallMovement'],
  'Set and Fire': ['offBallMovement', 'catchShoot3'],
  // Ball security and playmaking.
  Unpluckable: ['ballSecurity'],
  'Strong Handle': ['ballSecurity', 'ballHandling'],
  'Handles for Days': ['ballHandling', 'stamina'],
  'Bail Out': ['ballSecurity', 'playmaking'],
  'Break Starter': ['playmaking'],
  Dimer: ['playmaking'],
  'Versatile Visionary': ['playmaking'],
  'Ankle Assassin': ['ballHandling'],
  'Ghost Stepper': ['ballHandling', 'rimFinishing'],
  // Shooting specialisations the single 3PT/mid columns cannot express.
  'Limitless Range': ['pullUp3'],
  Deadeye: ['pullUp3', 'catchShoot3'],
  'Quick Trigger': ['catchShoot3'],
  'Arc Cadence': ['catchShoot3'],
  'Static Middy': ['midRange'],
  'Mini Marksman': ['midRange'],
  'Smooth Operator': ['pullUp3', 'midRange'],
  'Post Fade Phenom': ['postScoring'],
  // Finishing specialisations.
  'Physical Finisher': ['rimFinishing', 'foulDrawing'],
  'Float Game': ['rimFinishing'],
  'Layup Mixmaster': ['rimFinishing'],
  'Aerial Wizard': ['rimFinishing', 'vertical'],
  'Paint Prodigy': ['rimFinishing'],
  'Rise Up': ['rimFinishing'],
  Posterizer: ['rimFinishing', 'foulDrawing'],
  'Post Spin Catalyst': ['postScoring'],
  'Post Powerhouse': ['postScoring'],
  'Hook Specialist': ['postScoring'],
  // Defence.
  'High-Flying Denier': ['rimProtection'],
  'Off-Ball Pest': ['stealDeflection', 'perimeterContest'],
  Seatbelt: ['perimeterContest'],
  Challenger: ['perimeterContest'],
  'Pick Dodger': ['perimeterContest', 'lateralQuickness'],
  'Ankle Braces': ['perimeterContest', 'lateralQuickness'],
  Interceptor: ['stealDeflection'],
  'Wall Up': ['interiorDefense', 'foulDiscipline'],
  Glove: ['stealDeflection'],
  'Paint Patroller': ['interiorDefense', 'rimProtection'],
  'Post Lockdown': ['interiorDefense'],
  // Rebounding.
  Crasher: ['offRebounding'],
  'Sync Snatcher': ['defRebounding'],
  'Possession Closer': ['defRebounding'],
  'Boxout Boss': ['defRebounding', 'strength'],
  Breaker: ['defRebounding', 'offRebounding'],
});

/**
 * Badge tier to bonus, in TARGET standard deviations.
 *
 * Deliberately small. The blend already carries the bulk of what 2K says about a player, and these
 * badges correlate with the very attributes feeding that blend, so a large bonus would double-count
 * rather than add information. The total across badges on one attribute is capped at
 * `BADGE_BONUS_CAP`, because a specialist can hold four badges pointing at one target and an
 * uncapped sum would move them further than the underlying rating does.
 *
 * `Legendary`/`Legend` are carried although 2K27's current set tops out at Hall of Fame, so a
 * mid-cycle patch that introduces the tier does not silently score 0.
 */
export const TIER_BONUS: Readonly<Record<string, number>> = Object.freeze({
  Bronze: 0.12,
  Silver: 0.24,
  Gold: 0.4,
  'Hall of Fame': 0.6,
  Legendary: 0.75,
  Legend: 0.75,
});
export const BADGE_BONUS_CAP = 0.9;

/** Targets with no 2K attribute and no 2K badge; the caller's existing value is kept. */
export const NO_2K_SOURCE: readonly AttributeKey[] = Object.freeze(
  ATTRIBUTE_KEYS.filter((k) => RECIPES_2K[k] === null),
);

// A missing or misspelled entry would silently fall back for a whole attribute, so the vocabulary is
// checked once at module load rather than trusted.
for (const k of ATTRIBUTE_KEYS) {
  if (!(k in RECIPES_2K)) throw new Error(`RECIPES_2K is missing target attribute ${k}`);
  for (const c of Object.keys(RECIPES_2K[k]?.weights ?? {})) {
    if (!KEY_SET.has(c)) throw new Error(`RECIPES_2K.${k} reads unknown 2K column ${c}`);
  }
}
for (const [badge, targets] of Object.entries(BADGE_TARGETS)) {
  for (const t of targets) {
    if (!(ATTRIBUTE_KEYS as readonly string[]).includes(t)) {
      throw new Error(`BADGE_TARGETS[${badge}] names unknown attribute ${t}`);
    }
  }
}

// ------------------------------------------------------------------------------------------------
// The transform: raw 2K columns -> project attributes, on the project's scale.
// ------------------------------------------------------------------------------------------------

/** A 2K player as `data/nba2k27_current_rosters.json` stores one (and as the sqlite re-joins one). */
export interface Nba2kPlayer {
  id: string;
  name: string;
  team: string | null;
  positions: readonly string[];
  overall: number | null;
  attributes: Readonly<Record<string, number>>;
  badges: readonly { name: string; tier: string }[];
}

export interface Moments {
  mean: number;
  sd: number;
}

/**
 * Population mean and sd. Population, not sample: these describe one fixed league of 522 players,
 * not a draw from a larger one, matching how `CATEGORY_NORMS` is measured.
 */
export function moments(xs: readonly number[]): Moments {
  const usable = xs.filter((x) => Number.isFinite(x));
  if (usable.length === 0) throw new Error('moments() needs at least one finite value');
  const mean = usable.reduce((a, b) => a + b, 0) / usable.length;
  const sd = Math.sqrt(usable.reduce((a, b) => a + (b - mean) ** 2, 0) / usable.length);
  return { mean, sd };
}

/**
 * One target attribute's raw 2K blend for one player, or `undefined` when 2K has none of the
 * columns it needs.
 *
 * Weights are renormalised over the columns actually present, so a player missing one column of a
 * four-column blend gets the other three at their relative weights rather than a value pulled toward
 * zero. That is the same degradation stance the CSV path takes.
 */
export function blendRaw(p: Nba2kPlayer, recipe: Recipe2k): number | undefined {
  let num = 0;
  let den = 0;
  for (const [col, w] of Object.entries(recipe.weights)) {
    const v = p.attributes[col];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    num += w * v;
    den += w;
  }
  return den > 0 ? num / den : undefined;
}

/** Total badge bonus for one target, in target standard deviations, capped. */
export function badgeBonus(p: Nba2kPlayer, attr: AttributeKey): number {
  let sum = 0;
  for (const b of p.badges) {
    const targets = BADGE_TARGETS[b.name];
    if (!targets || !targets.includes(attr)) continue;
    sum += TIER_BONUS[b.tier] ?? 0;
  }
  return Math.min(sum, BADGE_BONUS_CAP);
}

/**
 * The fitted transform. Built once over the whole cohort, because standardising needs league moments
 * and a per-player call cannot know them.
 *
 * `source` holds the moments of each target's BLEND (not of a single 2K column): a blend of columns
 * with different means has its own mean and sd, and it is the blend that gets standardised.
 */
export interface Nba2kMapping {
  source: Partial<Record<AttributeKey, Moments>>;
  /** Moments after adding badges to raw standard scores; restores the target distribution. */
  adjusted: Partial<Record<AttributeKey, Moments>>;
  target: Partial<Record<AttributeKey, Moments>>;
  /** Targets translated from 2K. */
  mapped: AttributeKey[];
  /** Targets left to the caller's existing value, with why. */
  skipped: { attr: AttributeKey; reason: string }[];
  cohortSize: number;
}

export const MIN_COHORT = 50;
/** An sd this small cannot be divided by without turning rounding noise into whole rating points. */
export const MIN_SD = 1e-6;

/**
 * Fit the 2K -> project transform.
 *
 * @param cohort  the 2K players to take source moments from. Pass the ROSTERED set: free agents are
 *                a different population (134 of them, mostly fringe) and including them would shift
 *                every league mean downward and inflate every sd.
 * @param targetMoments  the project's own per-attribute league moments, i.e. the distribution the
 *                result must land on. Taking these from the same run's generator output rather than
 *                a pinned constant is what keeps the engine inside its calibrated domain without a
 *                new magic number to re-pin.
 */
export function fitNba2kMapping(
  cohort: readonly Nba2kPlayer[],
  targetMoments: Partial<Record<AttributeKey, Moments>>,
): Nba2kMapping {
  if (cohort.length < MIN_COHORT) {
    throw new Error(`Refusing to fit a 2K mapping on ${cohort.length} players; need at least ${MIN_COHORT}`);
  }
  const source: Partial<Record<AttributeKey, Moments>> = {};
  const adjusted: Partial<Record<AttributeKey, Moments>> = {};
  const target: Partial<Record<AttributeKey, Moments>> = {};
  const mapped: AttributeKey[] = [];
  const skipped: { attr: AttributeKey; reason: string }[] = [];

  for (const attr of ATTRIBUTE_KEYS) {
    const recipe = RECIPES_2K[attr];
    if (recipe === null) {
      skipped.push({ attr, reason: 'no 2K27 attribute and no 2K27 badge for this skill' });
      continue;
    }
    const blends = cohort.map((p) => blendRaw(p, recipe)).filter((x): x is number => x !== undefined);
    if (blends.length < MIN_COHORT) {
      skipped.push({ attr, reason: `only ${blends.length} of ${cohort.length} players have the 2K columns it needs` });
      continue;
    }
    const src = moments(blends);
    const tgt = targetMoments[attr];
    if (tgt === undefined) {
      skipped.push({ attr, reason: 'no project-side moments supplied to standardise onto' });
      continue;
    }
    if (!Number.isFinite(tgt.mean) || !Number.isFinite(tgt.sd) || tgt.sd < 0) {
      skipped.push({ attr, reason: 'invalid project-side moments' });
      continue;
    }
    if (src.sd < MIN_SD || tgt.sd < MIN_SD) {
      skipped.push({ attr, reason: `degenerate sd (2K ${src.sd.toFixed(6)}, project ${tgt.sd.toFixed(6)})` });
      continue;
    }
    source[attr] = src;
    adjusted[attr] = moments(cohort.flatMap((p) => {
      const raw = blendRaw(p, recipe);
      return raw === undefined ? [] : [(raw - src.mean) / src.sd + badgeBonus(p, attr)];
    }));
    if (adjusted[attr]!.sd < MIN_SD) {
      skipped.push({ attr, reason: 'degenerate badge-adjusted sd' });
      continue;
    }
    target[attr] = tgt;
    mapped.push(attr);
  }
  return { source, adjusted, target, mapped, skipped, cohortSize: cohort.length };
}

/** Observed project attributes span roughly 8..98, so this clamp only ever catches a true outlier. */
export const CLAMP: Readonly<{ min: number; max: number }> = Object.freeze({ min: 1, max: 99 });

export interface MappedPlayer {
  /** Only the targets 2K could supply; the caller keeps its own value for the rest. */
  attributes: Partial<Record<AttributeKey, number>>;
  /** 2K's own overall, carried through untouched. */
  overall: number | null;
  /** Per-target badge bonus actually applied, in target sd, for the manifest. */
  badgeBonuses: Partial<Record<AttributeKey, number>>;
}

/**
 * Translate one 2K player onto the project's 32 attributes.
 *
 * Add badges to the raw standard score, then standardise that combined score onto project moments.
 *
 * For attributes without badges, this is affine in the blend and preserves 2K's ordering before
 * integer rounding and clamping. The badge bonus is the one non-affine term, and it is
 * bounded by `BADGE_BONUS_CAP` for that reason.
 */
export function mapNba2kPlayer(p: Nba2kPlayer, m: Nba2kMapping): MappedPlayer {
  const attributes: Partial<Record<AttributeKey, number>> = {};
  const badgeBonuses: Partial<Record<AttributeKey, number>> = {};
  for (const attr of m.mapped) {
    const recipe = RECIPES_2K[attr];
    if (recipe === null) continue;
    const raw = blendRaw(p, recipe);
    if (raw === undefined) continue;
    const src = m.source[attr]!;
    const tgt = m.target[attr]!;
    const bonus = badgeBonus(p, attr);
    const z = (raw - src.mean) / src.sd + bonus;
    const adj = m.adjusted[attr]!;
    attributes[attr] = Math.round(Math.min(CLAMP.max, Math.max(CLAMP.min, tgt.mean + ((z - adj.mean) / adj.sd) * tgt.sd)));
    if (bonus > 0) badgeBonuses[attr] = bonus;
  }
  return { attributes, overall: p.overall, badgeBonuses };
}
