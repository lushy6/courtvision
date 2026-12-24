import { Rng, clamp, deriveSeed } from '@nba/core';
import { ATTRIBUTE_GROUP_OF, ATTRIBUTE_KEYS, type AttributeKey, type DataQuality } from '@nba/schema/enums';
import { leagueMeans, poolSignals, shrunk, type PlayerInput, type PlayerSignals, type Pooled, type SignalKey } from './signals.js';
import { RECIPES, type Term } from './recipes.js';
import type { Bucket } from './buckets.js';
import { COLLINEAR_PAIRS, PAIR_SUBSTITUTE_SIGNALS, SUBSTITUTE_SIGNALS, type Coverage } from './coverage.js';
import { levelShift } from './levelShift.js';
import { percentileRanks, probit } from './percentile.js';
import type { MatchClass } from './match.js';

/**
 * Ratings v1: stats → 0–100 attributes (MASTER_SPEC §5.2, §9.1; C1: z = (r − 50)/15).
 * Ratings are league-relative: an average qualified League player is ~50 in every attribute.
 * Refit in M2 by inverse calibration (the sim must reproduce each player's real line).
 */

/** Attributes with no box-score signal: generated around experience with seeded noise. */
const GENERATED_ATTRS: ReadonlySet<AttributeKey> = new Set(['clutch', 'composure', 'consistency']);

export const RATINGS_SEED = 0x2026_27;
/** Pooled weighted minutes to count as "qualified" for the league distribution. */
export const QUALIFIED_MINUTES = 800;
/** Final shrink toward a below-average prior for small samples (minutes). */
const SAMPLE_K = 300;
const PRIOR_Z = -0.5;
const Z_CAP = 3.2;

export interface AttributeRating {
  current: number;
  potential: number;
  quality: DataQuality;
}

export interface Tendencies {
  usage: number;
  threePoint: number;
  drive: number;
  post: number;
  midRange: number;
  pass: number;
  foulDraw: number;
}

/**
 * Where a player's ratings came from (spec §10 default A5: this ships in the dataset, not just the
 * report, because provenance should travel with the data).
 *
 * `match` records that a CSV row was found for this player, NOT that the row changed any value: the
 * percentile cohort is the QUALIFIED set, so a matched player below `QUALIFIED_MINUTES` keeps the
 * generator's values and still reports its match. `bucket` is the pool the percentiles ranked within,
 * which is `LEAGUE` for a player with no position and for a collapsed bucket.
 */
export interface RatingSource {
  match: MatchClass;
  bucket: Bucket;
  csvRow?: number;
}

export interface PlayerRatings {
  id: string;
  attributes: Record<AttributeKey, AttributeRating>;
  tendencies: Tendencies;
  /** Recency-weighted League minutes behind the ratings. */
  sampleMinutes: number;
  ratingSource: RatingSource;
}

/**
 * The CSV side of a ratings run. Everything here is keyed by player id and already matched, bucketed
 * and coverage-classified by Tasks 3, 5 and 6; this module only standardises and writes.
 */
export interface CsvDerivation {
  /** Pooled CSV signals per matched player. A player absent here keeps the generator path entirely. */
  signalsByPlayerId: ReadonlyMap<string, Partial<Record<SignalKey, Pooled>>>;
  /** Minutes behind each CSV row. Decides the qualified cohort the percentiles rank within. */
  minutesByPlayerId: ReadonlyMap<string, number>;
  bucketOf: ReadonlyMap<string, Bucket>;
  coverage: ReadonlyMap<AttributeKey, Coverage>;
  matchOf: ReadonlyMap<string, { match: Exclude<MatchClass, 'UNMATCHED'>; csvRow: number }>;
}

const toRating = (z: number) => Math.round(clamp(50 + 15 * z, 1, 99));

interface Standardizer {
  mean: number;
  sd: number;
}

function standardizer(values: readonly number[]): Standardizer {
  const n = values.length;
  if (n === 0) return { mean: 0, sd: 1 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
  return { mean, sd };
}

const zOf = (x: number, s: Standardizer) => clamp((x - s.mean) / s.sd, -Z_CAP, Z_CAP);

/** Growth headroom in rating points by age (hidden potential, v1). */
function headroom(age: number | undefined): number {
  if (age === undefined) return 6;
  const table: [number, number][] = [
    [19, 20],
    [20, 17],
    [21, 14],
    [22, 11],
    [23, 8],
    [24, 5],
    [25, 3],
    [26, 1],
  ];
  for (const [a, h] of table) if (age <= a) return h;
  return 0;
}

export interface DeriveOptions {
  currentSeason: number;
  /** Games teams had played per season (82 for completed seasons). */
  teamGamesBySeason: Record<number, number>;
  seed?: number;
  /** Absent: the v1 generator path exactly as before, byte for byte. */
  csv?: CsvDerivation;
}

export function deriveRatings(players: readonly PlayerInput[], opts: DeriveOptions): PlayerRatings[] {
  const seed = opts.seed ?? RATINGS_SEED;
  const signals: PlayerSignals[] = players.map((p) => poolSignals(p, opts.currentSeason, opts.teamGamesBySeason));
  const means = leagueMeans(signals);
  const qualified = signals.map((s, i) => (s.minutes >= QUALIFIED_MINUTES ? i : -1)).filter((i) => i >= 0);

  // Standardize every signal and physical measure over qualified players.
  const signalKeys = new Set<SignalKey>();
  for (const terms of Object.values(RECIPES)) for (const t of terms!) if ('s' in t) signalKeys.add(t.s);
  const sigStd = new Map<SignalKey, Standardizer>();
  for (const k of signalKeys) sigStd.set(k, standardizer(qualified.map((i) => shrunk(signals[i]!, k, means))));
  const phys = (p: PlayerInput, k: 'height' | 'weight' | 'age') =>
    k === 'height' ? p.heightIn : k === 'weight' ? p.weightLb : p.age;
  const physStd = {
    height: standardizer(qualified.map((i) => players[i]!.heightIn ?? 78).filter(Number.isFinite)),
    weight: standardizer(qualified.map((i) => players[i]!.weightLb ?? 215).filter(Number.isFinite)),
    age: standardizer(qualified.map((i) => players[i]!.age ?? 26).filter(Number.isFinite)),
  };

  const termZ = (i: number, t: Term): number => {
    if ('s' in t) return zOf(shrunk(signals[i]!, t.s, means), sigStd.get(t.s)!);
    const v = phys(players[i]!, t.phys);
    return v === undefined ? 0 : zOf(v, physStd[t.phys]);
  };
  const rawComposite = (i: number, terms: Term[]) => terms.reduce((a, t) => a + t.w * termZ(i, t), 0);

  // Re-standardize composites so every attribute spans the same 0–100 scale.
  const compStd = new Map<AttributeKey, Standardizer>();
  for (const [attr, terms] of Object.entries(RECIPES) as [AttributeKey, Term[]][]) {
    compStd.set(attr, standardizer(qualified.map((i) => rawComposite(i, terms))));
  }

  // ---------------------------------------------------------------------------------------------
  // CSV path (spec §6.4). Fixed order: pool, shrink, composite, rank WITHIN BUCKET, probit, 50 + 15z,
  // clamp. Built here, before the per-player loop, because a percentile needs the whole cohort.
  //
  // Scope: only attributes coverage() classified DERIVED, and only players who are both CSV-matched
  // and qualified. Everything else keeps the v1 path untouched, which is what makes the fallback in
  // spec §5.3 a real fallback rather than a re-weighting.
  // ---------------------------------------------------------------------------------------------
  const csv = opts.csv;
  /** attribute -> player id -> CSV-derived rating, already on the 1-99 scale. */
  const csvRating = new Map<AttributeKey, Map<string, number>>();
  if (csv) {
    const csvIds = [...csv.signalsByPlayerId.keys()];
    const csvSignals: PlayerSignals[] = csvIds.map((id) => ({
      id,
      minutes: csv.minutesByPlayerId.get(id) ?? 0,
      pooled: csv.signalsByPlayerId.get(id)!,
    }));
    const csvMeans = leagueMeans(csvSignals);
    const csvById = new Map(csvSignals.map((cs) => [cs.id, cs]));
    const indexById = new Map(players.map((pp, idx) => [pp.id, idx]));
    // The cohort: qualified AND matched. Task 10's absolute mean/sd bands are measured over exactly
    // this set, so ranking over anything wider would gate on a population the transform never saw.
    const csvQualified = csvIds.filter((id) => (csv.minutesByPlayerId.get(id) ?? 0) >= QUALIFIED_MINUTES);

    // Which signal names the file actually carries, league-wide. A blank cell for one player does not
    // remove the signal from the league; coverage() made its DERIVED/FALLBACK call at this level too.
    const present = new Set<string>();
    for (const cs of csvSignals) for (const k of Object.keys(cs.pooled)) present.add(k);

    const pairMembers = new Set<AttributeKey>(COLLINEAR_PAIRS.flat());
    /**
     * The key the composite must read for recipe signal `k`, or undefined when the file has neither it
     * nor a permitted substitute. This MUST mirror coverage()'s own substitution rules: coverage
     * decided the attribute was DERIVED on the strength of these swaps, so reading a different set
     * here would score as absent a term coverage counted as present, and the attribute would be
     * derived from less evidence than its lostWeight claims.
     */
    const effectiveKey = (attr: AttributeKey, k: SignalKey): SignalKey | undefined => {
      if (present.has(k)) return k;
      const sub2 = Object.hasOwn(SUBSTITUTE_SIGNALS, k) ? SUBSTITUTE_SIGNALS[k]! : undefined;
      if (sub2 !== undefined && present.has(sub2)) return sub2 as SignalKey;
      const pairSub = Object.hasOwn(PAIR_SUBSTITUTE_SIGNALS, k) ? PAIR_SUBSTITUTE_SIGNALS[k]! : undefined;
      if (pairMembers.has(attr) && pairSub !== undefined && present.has(pairSub)) return pairSub as SignalKey;
      return undefined;
    };

    const derivedAttrs = [...csv.coverage]
      .filter(([, c]) => c.status === 'DERIVED')
      .map(([attr]) => attr)
      .sort();

    // Standardise each needed signal over the qualified cohort, in CSV space. Separate from sigStd:
    // that one is built from BBRef pooling and a different population.
    const csvSigStd = new Map<SignalKey, Standardizer>();
    for (const attr of derivedAttrs) {
      for (const t of RECIPES[attr] ?? []) {
        if (!('s' in t)) continue;
        const k = effectiveKey(attr, t.s);
        if (k !== undefined && !csvSigStd.has(k)) {
          csvSigStd.set(k, standardizer(csvQualified.map((id) => shrunk(csvById.get(id)!, k, csvMeans))));
        }
      }
    }

    const csvTermZ = (id: string, attr: AttributeKey, t: Term): number => {
      if (!('s' in t)) {
        // Physical terms still come from the roster source; two DERIVED attributes use them
        // (durability's age at -0.2, rimProtection's height at 0.2).
        const idx = indexById.get(id);
        const v = idx === undefined ? undefined : phys(players[idx]!, t.phys);
        return v === undefined ? 0 : zOf(v, physStd[t.phys]);
      }
      const k = effectiveKey(attr, t.s);
      // An absent signal contributes 0 — the standardised league mean — and the recipe keeps its
      // original weights. coverage() already charged this term's weight to lostWeight; re-weighting
      // the survivors here would hide that loss behind a confident-looking number.
      if (k === undefined) return 0;
      return zOf(shrunk(csvById.get(id)!, k, csvMeans), csvSigStd.get(k)!);
    };

    // Bucket membership over the qualified cohort, built once and reused for every attribute.
    const byBucket = new Map<Bucket, string[]>();
    for (const id of csvQualified) {
      const b = csv.bucketOf.get(id) ?? 'LEAGUE';
      (byBucket.get(b) ?? byBucket.set(b, []).get(b)!).push(id);
    }

    for (const attr of derivedAttrs) {
      const terms = RECIPES[attr] ?? [];
      const ratingById = new Map<string, number>();
      for (const members of byBucket.values()) {
        const comps = members.map((id) => terms.reduce((a, t) => a + t.w * csvTermZ(id, attr, t), 0));
        const ps = percentileRanks(comps);
        // probit() of a midrank percentile is finite by construction: (r - 0.5) / n is strictly inside
        // (0, 1), so no player goes to +/-Infinity and the tails clamp with everyone else.
        members.forEach((id, k) => ratingById.set(id, toRating(clamp(probit(ps[k]!), -Z_CAP, Z_CAP))));
      }
      csvRating.set(attr, ratingById);
    }
  }

  const usageStd = sigStd.get('usgPct')!;
  return players.map((p, i) => {
    const s = signals[i]!;
    const rng = new Rng(deriveSeed(seed, 'ratings', p.id));
    const sampleW = s.minutes / (s.minutes + SAMPLE_K);
    const growth = headroom(p.age);
    const attributes = {} as Record<AttributeKey, AttributeRating>;
    const growthDraw = {} as Record<AttributeKey, number>;

    for (const attr of ATTRIBUTE_KEYS) {
      let z: number;
      let quality: DataQuality;
      if (GENERATED_ATTRS.has(attr)) {
        const exp = clamp(p.yos, 0, 12) / 12;
        const usage = s.minutes > 0 ? zOf(shrunk(s, 'usgPct', means), usageStd) : 0;
        const base = attr === 'composure' ? -0.4 + 0.9 * exp : attr === 'clutch' ? -0.3 + 0.5 * exp + 0.3 * usage : -0.2 + 0.5 * exp;
        z = base + rng.nextNormal(0, 0.45);
        quality = 'GENERATED';
      } else {
        const terms = RECIPES[attr]!;
        const observed = (rawComposite(i, terms) - compStd.get(attr)!.mean) / compStd.get(attr)!.sd;
        // Small samples drift toward a below-average prior; players with no data get seeded spread.
        z = sampleW * observed + (1 - sampleW) * (PRIOR_Z + rng.nextNormal(0, 0.5));
        quality = s.minutes > 0 ? 'DERIVED' : 'GENERATED';
      }
      const current = toRating(clamp(z, -Z_CAP, Z_CAP));
      const groupFactor = ATTRIBUTE_GROUP_OF[attr] === 'ATHLETIC' ? (attr === 'strength' ? 1 : 0.4) : ATTRIBUTE_GROUP_OF[attr] === 'IQ_MENTAL' ? 1.2 : 1;
      // Drawn ONCE here and kept, so the CSV pass below can recompute `potential` from a new
      // `current` without drawing again. An extra draw would shift this player's stream and every
      // later attribute, changing the no-CSV output that the dataset hash is pinned to.
      growthDraw[attr] = Math.max(0, growth * groupFactor + rng.nextNormal(0, 3));
      const potential = Math.round(clamp(current + growthDraw[attr], current, 99));
      attributes[attr] = { current, potential, quality };
    }

    // CSV overrides run AFTER the generator pass, deliberately: levelShift needs each pair member's
    // prior rating, which only exists once the generator has produced it.
    if (csv) {
      const prior = {} as Record<AttributeKey, number>;
      for (const attr of ATTRIBUTE_KEYS) prior[attr] = attributes[attr]!.current;
      const setCurrent = (attr: AttributeKey, value: number) => {
        const current = Math.round(clamp(value, 1, 99));
        attributes[attr] = {
          current,
          potential: Math.round(clamp(current + growthDraw[attr]!, current, 99)),
          quality: 'DERIVED',
        };
      };
      for (const attr of ATTRIBUTE_KEYS) {
        const v = csvRating.get(attr)?.get(p.id);
        if (v !== undefined) setCurrent(attr, v);
      }
      // Spec §6.5. Both members of a collinear pair reduce to the SAME surviving signal — catchShoot3
      // and pullUp3 both to fg3Pct, offRebounding and defRebounding both to rebPct — so their
      // composites are positive multiples of one quantity and rank identically. Writing that one
      // number to both would erase the distinction the weights read (THREE_AND_D_WING weights
      // catchShoot3 at 0.30, SHOT_CREATOR weights pullUp3 at 0.20). The derived DIFFERENCE is an
      // artifact of which terms went missing, not evidence, so take the derived mean and keep each
      // member's prior deviation from it.
      for (const [a, b] of COLLINEAR_PAIRS) {
        const da = csvRating.get(a)?.get(p.id);
        const db = csvRating.get(b)?.get(p.id);
        if (da === undefined || db === undefined) continue;
        // Clamp the MEAN to [1 + d, 99 - d] BEFORE shifting, so both members land in range by
        // construction. Clamping after the shift would compress the very spread being preserved;
        // levelShift's doc comment works that arithmetic through. The interval is never empty:
        // priors live in [1, 99], so d is at most 49 and 1 + d <= 50 <= 99 - d.
        const d = Math.abs(prior[a]! - prior[b]!) / 2;
        const derivedMean = clamp((da + db) / 2, 1 + d, 99 - d);
        const shifted = levelShift({ priorA: prior[a]!, priorB: prior[b]!, derivedMean });
        setCurrent(a, shifted.a);
        setCurrent(b, shifted.b);
      }
    }

    const tz = (k: SignalKey) => (sigStd.has(k) ? zOf(shrunk(s, k, means), sigStd.get(k)!) : 0);
    const tendStd = (k: SignalKey) => standardizer(qualified.map((j) => shrunk(signals[j]!, k, means)));
    const tzAny = (k: SignalKey) => zOf(shrunk(s, k, means), tendStd(k));
    const tendencies: Tendencies = {
      usage: toRating(tz('usgPct')),
      threePoint: toRating(tzAny('threeShare')),
      drive: toRating(0.6 * tzAny('rimShare') + 0.4 * tz('ftRate')),
      post: toRating(0.6 * tz('shortFga36') + 0.4 * (p.weightLb === undefined ? 0 : zOf(p.weightLb, physStd.weight))),
      midRange: toRating(tzAny('midShare')),
      pass: toRating(tz('astPct')),
      foulDraw: toRating(tz('ftRate')),
    };
    const matched = csv?.matchOf.get(p.id);
    const ratingSource: RatingSource = {
      match: matched?.match ?? 'UNMATCHED',
      bucket: csv?.bucketOf.get(p.id) ?? 'LEAGUE',
      ...(matched ? { csvRow: matched.csvRow } : {}),
    };
    return { id: p.id, attributes, tendencies, sampleMinutes: Math.round(s.minutes), ratingSource };
  });
}

/** Simple unweighted mean of the non-generated attributes (debug/report only, not a game OVR). */
export function meanRating(r: PlayerRatings): number {
  const vals = ATTRIBUTE_KEYS.filter((k) => !GENERATED_ATTRS.has(k)).map((k) => r.attributes[k].current);
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}
