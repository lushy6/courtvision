import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema';
import { describe, expect, it } from 'vitest';
import { QUALIFIED_MINUTES, deriveRatings, meanRating, type CsvDerivation, type PlayerRatings } from './derive.js';
import type { PlayerInput, Pooled, SeasonTables, SignalKey } from './signals.js';
import type { Bucket } from './buckets.js';
import { attributeCoverage } from './coverage.js';
import { COUNT_BACKED, RATE_ONLY, rowSignals } from './sources/boxscorelab.js';
import { evaluateAttribute } from './evaluate.js';

/** A plausible season line; `skill` in [-1, 1] shifts efficiency and impact. */
function season(rng: Rng, opts: { mp: number; skill: number; fg3Pct?: number; fg3a?: number }): SeasonTables {
  const games = Math.max(1, Math.round(opts.mp / 30));
  const fga = opts.mp * 0.4;
  const fg3a = opts.fg3a ?? fga * 0.4;
  const fg3Pct = opts.fg3Pct ?? 0.36 + 0.03 * opts.skill;
  const fg3 = fg3a * fg3Pct;
  const fg2a = fga - fg3a;
  const fg2 = fg2a * (0.53 + 0.04 * opts.skill);
  const fta = fga * 0.25;
  const ft = fta * 0.78;
  const n = () => rng.nextNormal(0, 0.3);
  return {
    totals: { mp: opts.mp, games, fga, fg3a, fg3, fg2, fg2a, fta, ft, pts: 2 * fg2 + 3 * fg3 + ft, ast: opts.mp * 0.1, tov: opts.mp * 0.04, pf: opts.mp * 0.06 },
    advanced: {
      mp: opts.mp,
      ast_pct: 15 + 5 * opts.skill + n(),
      orb_pct: 5 + n(),
      drb_pct: 15 + n(),
      stl_pct: 1.5 + 0.3 * opts.skill,
      blk_pct: 1.5 + n(),
      tov_pct: 12 - opts.skill,
      usg_pct: 20 + 3 * opts.skill,
      obpm: 2 * opts.skill,
      dbpm: opts.skill,
      bpm: 3 * opts.skill,
    },
    shooting: {
      pct_fga_00_03: 0.3,
      pct_fga_03_10: 0.15,
      pct_fga_10_16: 0.08,
      pct_fga_16_xx: 0.07,
      fg_pct_00_03: 0.66 + 0.04 * opts.skill,
      fg_pct_03_10: 0.42,
      fg_pct_10_16: 0.42,
      fg_pct_16_xx: 0.41,
      pct_ast_fg2: 0.55,
      pct_ast_fg3: 0.85,
      fg_dunk: opts.mp * 0.01,
    },
    pbp: { and1s: opts.mp * 0.005, drawn_shooting: opts.mp * 0.05, fouls_shooting: opts.mp * 0.03 },
  };
}

function population(): PlayerInput[] {
  const rng = new Rng(7);
  const out: PlayerInput[] = [];
  for (let i = 0; i < 60; i++) {
    const skill = -1 + (2 * i) / 59;
    out.push({
      id: `p${i}`,
      age: 22 + (i % 12),
      heightIn: 76 + (i % 9),
      weightLb: 190 + (i % 9) * 8,
      yos: 1 + (i % 10),
      seasons: { 2025: season(rng, { mp: 2000, skill }), 2024: season(rng, { mp: 1800, skill }) },
    });
  }
  return out;
}

const OPTS = { currentSeason: 2026, teamGamesBySeason: { 2026: 10, 2025: 82, 2024: 82 } };

describe('deriveRatings', () => {
  const players = population();
  const shooter: PlayerInput = { id: 'shooter', age: 27, heightIn: 78, weightLb: 205, yos: 6, seasons: { 2025: season(new Rng(1), { mp: 2200, skill: 0, fg3Pct: 0.43, fg3a: 500 }) } };
  const brick: PlayerInput = { id: 'brick', age: 27, heightIn: 78, weightLb: 205, yos: 6, seasons: { 2025: season(new Rng(1), { mp: 2200, skill: 0, fg3Pct: 0.29, fg3a: 500 }) } };
  const fluke: PlayerInput = { id: 'fluke', age: 27, heightIn: 78, weightLb: 205, yos: 6, seasons: { 2025: season(new Rng(1), { mp: 60, skill: 0, fg3Pct: 0.6, fg3a: 10 }) } };
  const rookie: PlayerInput = { id: 'rookie', age: 19, heightIn: 80, weightLb: 210, yos: 0, seasons: {} };
  const result = deriveRatings([...players, shooter, brick, fluke, rookie], OPTS);
  const by = Object.fromEntries(result.map((r) => [r.id, r]));

  it('every attribute is an integer in [1, 99] with potential ≥ current', () => {
    for (const r of result) {
      for (const k of ATTRIBUTE_KEYS) {
        const a = r.attributes[k];
        expect(Number.isInteger(a.current)).toBe(true);
        expect(a.current).toBeGreaterThanOrEqual(1);
        expect(a.current).toBeLessThanOrEqual(99);
        expect(a.potential).toBeGreaterThanOrEqual(a.current);
      }
    }
  });

  it('a better shooter on the same volume rates higher at catch-and-shoot threes', () => {
    expect(by.shooter!.attributes.catchShoot3.current).toBeGreaterThan(by.brick!.attributes.catchShoot3.current + 10);
  });

  it('a 10-attempt hot streak is mostly shrunk away', () => {
    expect(by.fluke!.attributes.catchShoot3.current).toBeLessThan(by.shooter!.attributes.catchShoot3.current);
  });

  it('impact rises with the underlying skill gradient', () => {
    expect(meanRating(by.p59!)).toBeGreaterThan(meanRating(by.p30!));
    expect(meanRating(by.p30!)).toBeGreaterThan(meanRating(by.p0!));
  });

  it('players with no League data are GENERATED, below average, with more headroom when young', () => {
    const r = by.rookie!;
    expect(r.attributes.rimFinishing.quality).toBe('GENERATED');
    expect(r.sampleMinutes).toBe(0);
    expect(meanRating(r)).toBeLessThan(50);
    const headroom = ATTRIBUTE_KEYS.reduce((a, k) => a + r.attributes[k].potential - r.attributes[k].current, 0);
    const vetHeadroom = ATTRIBUTE_KEYS.reduce((a, k) => a + by.shooter!.attributes[k].potential - by.shooter!.attributes[k].current, 0);
    expect(headroom).toBeGreaterThan(vetHeadroom);
  });

  it('qualified players average about 50 per derived attribute', () => {
    const avg = players.map((p) => by[p.id]!.attributes.playmaking.current).reduce((a, b) => a + b, 0) / players.length;
    expect(avg).toBeGreaterThan(45);
    expect(avg).toBeLessThan(55);
  });

  it('clutch/composure/consistency are GENERATED; box-score attributes are DERIVED', () => {
    expect(by.p10!.attributes.clutch.quality).toBe('GENERATED');
    expect(by.p10!.attributes.freeThrow.quality).toBe('DERIVED');
  });

  it('is deterministic', () => {
    expect(deriveRatings([...players, rookie], OPTS)).toEqual(deriveRatings([...players, rookie], OPTS));
  });
});

// ---------------------------------------------------------------------------------------------
// Task 11: the CSV path end to end.
// ---------------------------------------------------------------------------------------------

/** One BoxScore Lab row. Only the columns the adapter reads; `skill` in [-1, 1] drives every rate. */
function bslRow(opts: { minutes: number; skill: number; position: string }): ReadonlyMap<string, string> {
  const { minutes, skill } = opts;
  const games = Math.max(1, Math.round(minutes / 28));
  const fga = minutes * 0.42;
  const fg3a = fga * 0.38;
  const fg3m = fg3a * (0.33 + 0.05 * skill);
  const fta = fga * 0.24;
  const ftm = fta * (0.74 + 0.08 * skill);
  const fg2m = (fga - fg3a) * (0.5 + 0.05 * skill);
  return new Map(
    Object.entries({
      minutes: minutes.toFixed(1),
      games_played: String(games),
      points: (2 * fg2m + 3 * fg3m + ftm).toFixed(1),
      field_goal_attempts: fga.toFixed(1),
      free_throw_attempts: fta.toFixed(1),
      free_throws_made: ftm.toFixed(1),
      three_point_makes: fg3m.toFixed(1),
      three_point_attempts: fg3a.toFixed(1),
      assists: (minutes * 0.09 * (1 + 0.4 * skill)).toFixed(1),
      turnovers: (minutes * 0.042 * (1 - 0.2 * skill)).toFixed(1),
      steals: (minutes * 0.018 * (1 + 0.3 * skill)).toFixed(2),
      blocks: (minutes * 0.012 * (1 + 0.5 * skill)).toFixed(2),
      usage_rate: (20 + 4 * skill).toFixed(1),
      ast_pct: (15 + 6 * skill).toFixed(1),
      reb_pct: (10 + 3 * skill).toFixed(1),
      position: opts.position,
    }),
  );
}

const PER_BUCKET = 60; // Above MIN_BUCKET_SIZE (40), so no bucket collapses and each ranks on its own.
const FIXTURE_BUCKETS: readonly { bucket: Bucket; position: string; skillOffset: number }[] = [
  { bucket: 'G', position: 'PG', skillOffset: 0 },
  { bucket: 'F', position: 'SF', skillOffset: 2 },
  { bucket: 'C', position: 'C', skillOffset: 4 },
];

/** Every signal name the adapter can emit — the same set the real caller hands `attributeCoverage`. */
const CSV_SIGNALS = new Set<string>([...Object.keys(COUNT_BACKED), ...Object.keys(RATE_ONLY)]);

function csvFixture(): { players: PlayerInput[]; csv: CsvDerivation; unmatchedId: string } {
  const players: PlayerInput[] = [];
  const signalsByPlayerId = new Map<string, Partial<Record<SignalKey, Pooled>>>();
  const minutesByPlayerId = new Map<string, number>();
  const bucketOf = new Map<string, Bucket>();
  const matchOf = new Map<string, { match: 'NAME_TEAM' | 'REVIEW_MAP'; csvRow: number }>();
  let row = 0;
  // Deliberately NO BBRef seasons: the generator path then has no box-score signal, so a FALLBACK
  // attribute comes out GENERATED and can be told apart from a CSV-DERIVED one by quality alone.
  const bio = (i: number) => ({ age: 22 + (i % 12), heightIn: 74 + (i % 11), weightLb: 185 + (i % 10) * 9, yos: 1 + (i % 10) });
  for (const { bucket, position, skillOffset } of FIXTURE_BUCKETS) {
    for (let i = 0; i < PER_BUCKET; i++) {
      const id = `${bucket}${i}`;
      // Disjoint bands per bucket: within a bucket the gradient is identical, so each bucket's best
      // player sits at the same percentile, but across the league the three bands barely overlap.
      const skill = skillOffset + (2 * i) / (PER_BUCKET - 1);
      players.push({ id, ...bio(i), seasons: {} });
      const { pooled, minutes } = rowSignals(bslRow({ minutes: 1500 + 12 * i, skill, position }));
      signalsByPlayerId.set(id, pooled);
      minutesByPlayerId.set(id, minutes);
      bucketOf.set(id, bucket);
      matchOf.set(id, { match: 'NAME_TEAM', csvRow: row++ });
    }
  }
  // One league player the CSV never mentions, to prove the untouched path stays untouched.
  const unmatchedId = 'nocsv';
  players.push({ id: unmatchedId, ...bio(3), seasons: {} });
  return {
    players,
    csv: { signalsByPlayerId, minutesByPlayerId, bucketOf, coverage: attributeCoverage(CSV_SIGNALS), matchOf },
    unmatchedId,
  };
}

function deriveRatingsFromCsvFixture(o?: { csv?: boolean }): PlayerRatings[] {
  const { players, csv } = csvFixture();
  return deriveRatings(players, o?.csv === false ? OPTS : { ...OPTS, csv });
}

describe('CSV-sourced derivation', () => {
  const coverage = attributeCoverage(CSV_SIGNALS);

  it('moves exactly 11 attributes: §5.4\u2019s 14 less the 3 measured to get worse', () => {
    const byStatus = { DERIVED: 0, FALLBACK: 0, EXCLUDED: 0 };
    for (const c of coverage.values()) byStatus[c.status]++;
    expect(byStatus).toEqual({ DERIVED: 11, FALLBACK: 9, EXCLUDED: 9 });
  });

  it('tags CSV-derived attributes DERIVED and no-signal attributes GENERATED', () => {
    const p0 = deriveRatingsFromCsvFixture()[0]!;
    expect(p0.attributes.freeThrow.quality).toBe('DERIVED');
    for (const k of ['clutch', 'composure', 'consistency'] as const) {
      expect(p0.attributes[k].quality).toBe('GENERATED');
    }
  });

  it('leaves fallen-back attributes off the DERIVED list', () => {
    const p0 = deriveRatingsFromCsvFixture()[0]!;
    expect(coverage.get('foulDiscipline')!.status).toBe('FALLBACK');
    expect(p0.attributes.foulDiscipline.quality).not.toBe('DERIVED');
  });

  it('leaves every fallen-back and excluded attribute bit-identical to the no-CSV run', () => {
    // THE point of §5.3's degradation rule: an attribute that lost more than half its recipe is not
    // re-weighted from what survives, it is left alone. If any of these moved, the rule leaked.
    const withCsv = deriveRatingsFromCsvFixture();
    const withoutCsv = deriveRatingsFromCsvFixture({ csv: false });
    const untouched = [...coverage].filter(([, c]) => c.status !== 'DERIVED').map(([k]) => k);
    expect(untouched.length).toBe(18);
    for (let i = 0; i < withCsv.length; i++) {
      for (const k of untouched) {
        expect(withCsv[i]!.attributes[k], `${withCsv[i]!.id}.${k}`).toEqual(withoutCsv[i]!.attributes[k]);
      }
    }
  });

  it('records the match class, bucket and CSV row on every player', () => {
    const out = deriveRatingsFromCsvFixture();
    const p0 = out[0]!;
    expect(p0.ratingSource.match).toBe('NAME_TEAM');
    expect(['G', 'F', 'C', 'LEAGUE']).toContain(p0.ratingSource.bucket);
    expect(p0.ratingSource.csvRow).toBe(0);
  });

  it('reports an unmatched player as UNMATCHED with no CSV row and no derived value', () => {
    const withCsv = deriveRatingsFromCsvFixture();
    const withoutCsv = deriveRatingsFromCsvFixture({ csv: false });
    const i = withCsv.length - 1;
    expect(withCsv[i]!.id).toBe('nocsv');
    expect(withCsv[i]!.ratingSource).toEqual({ match: 'UNMATCHED', bucket: 'LEAGUE' });
    expect(withCsv[i]!.ratingSource.csvRow).toBeUndefined();
    // Not merely UNMATCHED in the provenance: genuinely untouched in every attribute.
    expect(withCsv[i]!.attributes).toEqual(withoutCsv[i]!.attributes);
  });

  it('lands the qualified cohort on the absolute mean and sd bands the gate checks', () => {
    // The coordinator's ruling keeps mean 50 +/- 2 and sd 15 +/- 2 as hard gates BECAUSE the
    // percentile -> probit -> 50 + 15z transform is built to produce them. This asserts the
    // transform actually does, so the gate is a real check and not a coin flip.
    const out = deriveRatingsFromCsvFixture();
    const qualified = out.filter((r) => r.ratingSource.match !== 'UNMATCHED');
    expect(qualified.length).toBe(PER_BUCKET * FIXTURE_BUCKETS.length);
    for (const attr of ['freeThrow', 'playmaking', 'stealDeflection'] as const) {
      const after = qualified.map((r) => r.attributes[attr].current);
      const e = evaluateAttribute({ before: after, after });
      expect(Math.abs(e.mean - 50), `${attr} mean ${e.mean}`).toBeLessThanOrEqual(2);
      expect(Math.abs(e.sd - 15), `${attr} sd ${e.sd}`).toBeLessThanOrEqual(2);
      expect(e.cohortSize).toBe(qualified.length);
    }
  });

  it('does not collapse the collinear pair onto a single value', () => {
    const out = deriveRatingsFromCsvFixture();
    const diffs = out.map((r) => r.attributes.catchShoot3.current - r.attributes.pullUp3.current);
    // THE failure mode levelShift exists to prevent. catchShoot3 and pullUp3 both reduce to fg3Pct, so
    // their composites are positive multiples of one quantity and rank identically -- a naive
    // implementation writes that one number to both and erases the distinction the archetype weights
    // depend on (THREE_AND_D_WING weights catchShoot3 0.30, SHOT_CREATOR weights pullUp3 0.20).
    // A collapse shows up as every difference being zero.
    expect(diffs.some((d) => d !== 0)).toBe(true);
    expect(diffs.filter((d) => d !== 0).length).toBeGreaterThan(out.length / 2);
  });

  it('moves the collinear pair level while preserving its spread', () => {
    const withCsv = deriveRatingsFromCsvFixture();
    const withoutCsv = deriveRatingsFromCsvFixture({ csv: false });
    let checked = 0;
    for (let i = 0; i < withCsv.length; i++) {
      const a = withCsv[i]!.attributes;
      const b = withoutCsv[i]!.attributes;
      if ([a.catchShoot3.current, a.pullUp3.current].some((v) => v <= 1 || v >= 99)) continue;
      const before = b.catchShoot3.current - b.pullUp3.current;
      const after = a.catchShoot3.current - a.pullUp3.current;
      // Allowing 1 absorbs integer rounding in toRating; a collapse gives after = 0 against a
      // non-zero before, which fails by far more than 1.
      expect(Math.abs(after - before), `player ${withCsv[i]!.id}`).toBeLessThanOrEqual(1);
      checked++;
    }
    // Guard against the loop skipping everything and the test passing vacuously.
    expect(checked).toBeGreaterThan(0);
  });

  it('ranks within the position bucket, not league-wide', () => {
    // The buckets hold disjoint skill bands, so the two rankings give different answers: within
    // bucket, each bucket's best player sits at the top percentile OF ITS OWN POOL and they all land
    // on the same rating; league-wide, the bands separate and they do not. Proving it by running the
    // identical fixture with every player pooled into LEAGUE, because an assertion that only checks
    // the equal case would also pass under league-wide ranking if the bands overlapped.
    const topId = (b: (typeof FIXTURE_BUCKETS)[number]) => `${b.bucket}${PER_BUCKET - 1}`;
    const tops = (out: PlayerRatings[]) => {
      const by = Object.fromEntries(out.map((r) => [r.id, r]));
      return FIXTURE_BUCKETS.map((b) => by[topId(b)]!.attributes.freeThrow.current);
    };

    expect(new Set(tops(deriveRatingsFromCsvFixture())).size).toBe(1);

    const { players, csv } = csvFixture();
    const pooled = new Map([...csv.bucketOf].map(([id]) => [id, 'LEAGUE' as Bucket]));
    const leagueWide = tops(deriveRatings(players, { ...OPTS, csv: { ...csv, bucketOf: pooled } }));
    expect(new Set(leagueWide).size).toBe(FIXTURE_BUCKETS.length);
  });

  it('keeps a matched player below the qualified bar on the generator path', () => {
    // The percentile cohort is the QUALIFIED set, so a short-minutes match reports its row but is
    // not re-rated. Recording that explicitly, because ratingSource.match alone could be read as
    // "this player's ratings came from the CSV".
    const { players, csv } = csvFixture();
    const shortId = 'shortstint';
    players.push({ id: shortId, age: 24, heightIn: 78, weightLb: 205, yos: 2, seasons: {} });
    const { pooled, minutes } = rowSignals(bslRow({ minutes: 400, skill: 0.9, position: 'PG' }));
    expect(minutes).toBeLessThan(QUALIFIED_MINUTES);
    (csv.signalsByPlayerId as Map<string, Partial<Record<SignalKey, Pooled>>>).set(shortId, pooled);
    (csv.minutesByPlayerId as Map<string, number>).set(shortId, minutes);
    (csv.bucketOf as Map<string, Bucket>).set(shortId, 'G');
    (csv.matchOf as Map<string, { match: 'NAME_TEAM'; csvRow: number }>).set(shortId, { match: 'NAME_TEAM', csvRow: 999 });

    const withCsv = deriveRatings(players, { ...OPTS, csv });
    const withoutCsv = deriveRatings(players, OPTS);
    const i = players.findIndex((pp) => pp.id === shortId);
    expect(withCsv[i]!.ratingSource).toEqual({ match: 'NAME_TEAM', bucket: 'G', csvRow: 999 });
    expect(withCsv[i]!.attributes).toEqual(withoutCsv[i]!.attributes);
  });

  it('is deterministic for the same input and seed', () => {
    expect(JSON.stringify(deriveRatingsFromCsvFixture())).toBe(JSON.stringify(deriveRatingsFromCsvFixture()));
  });
});
