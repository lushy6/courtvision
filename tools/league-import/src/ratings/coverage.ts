import type { AttributeKey } from '@nba/schema/enums';
import { RECIPES, type Term } from './recipes.js';

/**
 * Degradation rule (spec §5.3): an attribute that loses more than half its recipe weight falls back
 * to its existing path and is never re-weighted to fill the gap.
 */
export const DEGRADATION_LIMIT = 0.5;

/**
 * Spec §10 default A2: the two attributes that land on exactly 50% lost. Half a recipe is too little
 * to justify overwriting an existing value, so both fall back rather than deriving from one signal.
 */
export const FORCE_FALLBACK: ReadonlySet<AttributeKey> = new Set<AttributeKey>(['foulDrawing', 'helpIQ']);

/**
 * Spec §5.4 "Untouched": dominated by height and weight. Their recipes survive the 50% rule — `speed`
 * loses only 20% — but the CSV adds nothing real to a size-driven estimate, so they are deliberately
 * not updated. Without this set the degradation rule alone would move 18 attributes, not 14.
 */
export const PHYSICAL_EXCLUDED: ReadonlySet<AttributeKey> = new Set<AttributeKey>([
  'speed', 'acceleration', 'lateralQuickness', 'strength', 'screenSetting', 'perimeterContest',
]);

/**
 * Excluded because the CSV's value was MEASURED to be worse than the one it would overwrite.
 *
 * Distinct from `PHYSICAL_EXCLUDED`, which is an a-priori judgement that the CSV adds nothing. These
 * three were derived, shipped through the §9.2 gate, and failed it; checking each one's rank
 * correlation against the BBRef advanced stat its own recipe names showed why (qualified cohort of
 * 313, 2025-26 baseline):
 *
 * | attribute       | truth stat | before | after | and the §9.2 band          |
 * | --------------- | ---------- | ------ | ----- | -------------------------- |
 * | `offRebounding` | ORB%       | 0.963  | 0.570 | rho 0.523, mean chg 10.85  |
 * | `defRebounding` | DRB%       | 0.965  | 0.620 | rho 0.618, mean chg 10.85  |
 * | `rimProtection` | BLK%       | 0.899  | 0.701 | rho 0.574, mean chg 10.69  |
 *
 * The cause is the combined-rebound substitution below. BBRef publishes ORB% and DRB% separately and
 * the existing path already reads them, so it tracks the split rates at 0.96; the CSV carries only a
 * combined rate, which tracks ORB% at 0.831 league-wide and worse inside a position bucket, where the
 * big-man/guard spread that props that number up has been removed. §6.5's level-shift keeps the pair
 * from collapsing to one number but cannot recover information the file does not contain. A1 accepted
 * this degradation in the abstract; measured, it costs about 0.35 of correlation, so these attributes
 * keep their existing values.
 *
 * `rimProtection` is the same story one step removed: `blkPct` substitutes to `blk36`, a per-36 rate
 * that does not adjust for opponent shot volume the way BLK% does.
 *
 * The `['offRebounding', 'defRebounding']` entry in `COLLINEAR_PAIRS` and the two
 * `PAIR_SUBSTITUTE_SIGNALS` rows are left in place deliberately: they still determine `lostWeight`
 * and `missing` for the manifest, which is how a reader sees that this exclusion was a CHOICE rather
 * than an absent column. Both are inert at derivation time, since `derivedAttrs` filters to DERIVED
 * and the pair loop skips a pair whose members have no derived value.
 */
export const MEASURED_EXCLUDED: ReadonlySet<AttributeKey> = new Set<AttributeKey>([
  'offRebounding', 'defRebounding', 'rimProtection',
]);

/**
 * Global substitutes: the same quantity in different units, so swapping them loses nothing.
 */
export const SUBSTITUTE_SIGNALS: Readonly<Record<string, string>> = {
  stlPct: 'stl36',
  blkPct: 'blk36',
};

/**
 * Pair-scoped substitutes. Combined rebound rate stands in for the split rates ONLY for members of
 * COLLINEAR_PAIRS, where §6.5's level-shift resolves the split it cannot. It must not apply globally:
 * combined rebound rate is dominated by defensive rebounds and size, so using it for `vertical`'s
 * offensive-rebound term would smuggle a size proxy into an athleticism estimate.
 */
export const PAIR_SUBSTITUTE_SIGNALS: Readonly<Record<string, string>> = {
  orbPct: 'rebPct',
  drbPct: 'rebPct',
};

/**
 * Attribute pairs that reduce to a single surviving signal. Derived naively each pair would become two
 * identical numbers, erasing distinctions the archetype and category weights depend on, so §6.5 moves
 * the pair's mean and preserves each member's deviation from it.
 */
export const COLLINEAR_PAIRS: readonly (readonly [AttributeKey, AttributeKey])[] = [
  ['catchShoot3', 'pullUp3'],
  ['offRebounding', 'defRebounding'],
];

export interface Coverage {
  lostWeight: number;
  missing: string[];
  status: 'DERIVED' | 'FALLBACK' | 'EXCLUDED';
}

const PAIR_MEMBERS: ReadonlySet<AttributeKey> = new Set(COLLINEAR_PAIRS.flat());

export function attributeCoverage(available: ReadonlySet<string>): Map<AttributeKey, Coverage> {
  const out = new Map<AttributeKey, Coverage>();
  for (const [attr, terms] of Object.entries(RECIPES) as [AttributeKey, Term[]][]) {
    let lostWeight = 0;
    const missing: string[] = [];
    for (const t of terms) {
      // Physical measurements come from the roster source and are always present.
      if (!('s' in t)) continue;
      // Own-key checks, not `?? ''`: a missing substitute must never be conflated with a lookup result,
      // and inherited prototype keys ('constructor', 'toString') must not count as substitutes.
      const sub = Object.hasOwn(SUBSTITUTE_SIGNALS, t.s) ? SUBSTITUTE_SIGNALS[t.s]! : undefined;
      const pairSub = Object.hasOwn(PAIR_SUBSTITUTE_SIGNALS, t.s) ? PAIR_SUBSTITUTE_SIGNALS[t.s]! : undefined;
      const have =
        available.has(t.s) ||
        (sub !== undefined && available.has(sub)) ||
        (PAIR_MEMBERS.has(attr) && pairSub !== undefined && available.has(pairSub));
      // MAGNITUDE, not the signed weight. Every recipe's weights sum to 1.0 in absolute value and
      // several terms are negative — foulDiscipline is pf36 at -0.7 plus shootingFouls36 at -0.3.
      // Accumulating t.w would score a fully unsupported foulDiscipline at -1.0 lost, pass the
      // `> DEGRADATION_LIMIT` test, and declare it DERIVED from no signals at all.
      if (!have) { lostWeight += Math.abs(t.w); missing.push(t.s); }
    }
    // Exclusion is checked first: these attributes are not updated regardless of how little they lost.
    const status: Coverage['status'] =
      PHYSICAL_EXCLUDED.has(attr) || MEASURED_EXCLUDED.has(attr) ? 'EXCLUDED'
      : FORCE_FALLBACK.has(attr) || lostWeight > DEGRADATION_LIMIT ? 'FALLBACK'
      : 'DERIVED';
    out.set(attr, { lostWeight, missing, status });
  }
  return out;
}
