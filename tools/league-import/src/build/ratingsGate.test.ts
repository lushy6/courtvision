import { Rng } from '@nba/core';
import { describe, expect, it } from 'vitest';
import { buildCsvDerivation, gateRatings, MIN_CSV_ROWS, type LeagueSources, type StatTables, type ImportedPlayer } from './league.js';
import { deriveRatings, QUALIFIED_MINUTES, type PlayerRatings } from '../ratings/derive.js';
import type { SeasonTables } from '../ratings/signals.js';
import type { CsvFile } from '../ratings/sources/csv.js';
import { TEAMS } from '../teams.js';

const BASELINE = '2025-26';
const BASELINE_YEAR = 2025;

/** A BoxScore Lab row. Only the columns the adapter reads, plus the identity columns. */
function row(o: { name: string; team: string; season: string; minutes: number; skill: number; position: string }): ReadonlyMap<string, string> {
  const { minutes, skill } = o;
  const fga = minutes * 0.42;
  const fg3a = fga * 0.38;
  const fg3m = fg3a * (0.33 + 0.05 * skill);
  const fta = fga * 0.24;
  const ftm = fta * (0.74 + 0.08 * skill);
  const fg2m = (fga - fg3a) * (0.5 + 0.05 * skill);
  return new Map(
    Object.entries({
      season: o.season, player_name: o.name, team: o.team, position: o.position,
      minutes: minutes.toFixed(1), games_played: String(Math.max(1, Math.round(minutes / 28))),
      points: (2 * fg2m + 3 * fg3m + ftm).toFixed(1),
      field_goal_attempts: fga.toFixed(1), free_throw_attempts: fta.toFixed(1), free_throws_made: ftm.toFixed(1),
      three_point_makes: fg3m.toFixed(1), three_point_attempts: fg3a.toFixed(1),
      assists: (minutes * 0.09 * (1 + 0.4 * skill)).toFixed(1),
      turnovers: (minutes * 0.042 * (1 - 0.2 * skill)).toFixed(1),
      steals: (minutes * 0.018 * (1 + 0.3 * skill)).toFixed(2),
      blocks: (minutes * 0.012 * (1 + 0.5 * skill)).toFixed(2),
      usage_rate: (20 + 4 * skill).toFixed(1), ast_pct: (15 + 6 * skill).toFixed(1), reb_pct: (10 + 3 * skill).toFixed(1),
    }),
  );
}

/**
 * The same player's BBRef line, driven by the SAME `skill`. The §9.2 bands compare the CSV ratings
 * against the generator's, so a fixture whose players have no BBRef stats measures the CSV against
 * pure seeded noise: Spearman comes out near 0 and mean absolute change near 15, and every band fails
 * for a reason that has nothing to do with the CSV. A meaningful baseline is part of the fixture.
 */
function season(rng: Rng, o: { mp: number; skill: number }): SeasonTables {
  const { mp, skill } = o;
  const fga = mp * 0.42;
  const fg3a = fga * 0.38;
  const fg3 = fg3a * (0.33 + 0.05 * skill);
  const fg2a = fga - fg3a;
  const fg2 = fg2a * (0.5 + 0.05 * skill);
  const fta = fga * 0.24;
  const ft = fta * (0.74 + 0.08 * skill);
  const n = () => rng.nextNormal(0, 0.1);
  return {
    totals: {
      mp, games: Math.max(1, Math.round(mp / 28)), fga, fg3a, fg3, fg2, fg2a, fta, ft,
      pts: 2 * fg2 + 3 * fg3 + ft, ast: mp * 0.09 * (1 + 0.4 * skill), tov: mp * 0.042 * (1 - 0.2 * skill), pf: mp * 0.06,
    },
    advanced: {
      mp,
      ast_pct: 15 + 6 * skill + n(), orb_pct: 5 + 2 * skill + n(), drb_pct: 15 + 5 * skill + n(),
      stl_pct: 1.5 + 0.5 * skill + n(), blk_pct: 1.5 + 0.5 * skill + n(),
      tov_pct: 12 - skill + n(), usg_pct: 20 + 4 * skill + n(),
      obpm: 2 * skill, dbpm: skill, bpm: 3 * skill,
    },
    shooting: {
      pct_fga_00_03: 0.3, pct_fga_03_10: 0.15, pct_fga_10_16: 0.08, pct_fga_16_xx: 0.07,
      fg_pct_00_03: 0.66 + 0.04 * skill, fg_pct_03_10: 0.42, fg_pct_10_16: 0.42, fg_pct_16_xx: 0.41,
      pct_ast_fg2: 0.55, pct_ast_fg3: 0.85, fg_dunk: mp * 0.01,
    },
    pbp: { and1s: mp * 0.005, drawn_shooting: mp * 0.05, fouls_shooting: mp * 0.03 },
  };
}

const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'] as const;
const N = 360; // 12 per team, comfortably over MIN_CSV_ROWS and over every bucket's size floor.

const ALPHA = 'abcdefghijklmnopqrstuvwxyz';
/**
 * Letters only, and unique per index. `normalizeName` strips every non-letter, so "Player 12" and
 * "Player 34" both normalise to "player" and the whole league becomes one ambiguous name — correct
 * fail-closed behaviour, and exactly why the fixture must not name players that way.
 */
function uniqueName(i: number): string {
  return `Qu${ALPHA[Math.floor(i / 26) % 26]}${ALPHA[i % 26]} Zeta`;
}

const skillOf = (i: number) => -1 + (2 * (i % 60)) / 59;

function player(i: number, mp: number, rng: Rng): ImportedPlayer {
  const team = TEAMS[i % TEAMS.length]!;
  return {
    id: `p${String(i).padStart(3, '0')}`,
    name: uniqueName(i),
    teamId: team.id,
    positions: [POSITIONS[i % POSITIONS.length]!],
    heightIn: 74 + (i % 11),
    weightLb: 185 + (i % 10) * 9,
    yos: 1 + (i % 10),
    age: 22 + (i % 12),
    stats: { [BASELINE_YEAR]: season(rng, { mp, skill: skillOf(i) }) },
    quality: {},
  };
}

function scenario(o?: {
  minutes?: (i: number) => number;
  season?: (i: number) => string;
  seasons?: readonly string[];
  count?: number;
  /** Override the CSV's position column, leaving the roster's own positions alone. */
  csvPosition?: (i: number, rosterPosition: string) => string;
}) {
  const count = o?.count ?? N;
  const rng = new Rng(11);
  const mp = (i: number) => o?.minutes?.(i) ?? 1200 + 4 * i;
  const list = Array.from({ length: count }, (_, i) => player(i, mp(i), rng));
  const seasons = o?.seasons ?? [BASELINE];
  const rows = seasons.flatMap((sea) =>
    list.map((p, i) =>
      row({
        name: p.name,
        team: p.teamId!,
        season: o?.season?.(i) ?? sea,
        minutes: mp(i),
        skill: skillOf(i),
        position: o?.csvPosition?.(i, p.positions[0]!) ?? p.positions[0]!,
      }),
    ),
  );
  const csv: CsvFile = {
    rows,
    identity: {
      path: '/tmp/bsl.csv', expectedSha256: 'a'.repeat(64), computedSha256: 'a'.repeat(64),
      byteLength: 1234, header: 'season,player_name,team,...', rowCount: rows.length,
    },
  };
  // Baseline-season minutes come from the REPO's tables, never the CSV.
  const totals = new Map(
    list.map((p, i) => [p.id, { bbrefId: p.id, name: p.name, team: p.teamId!, teams: [p.teamId!], stats: { mp: mp(i) } }]),
  );
  const stats: Map<number, StatTables> = new Map([[BASELINE_YEAR, { perGame: new Map(), totals, advanced: new Map() }]]);
  const opts: NonNullable<LeagueSources['ratings']> = { csv, baselineSeason: BASELINE, reviewMap: [] };
  return { list, opts, stats, csv };
}

function derived(s: ReturnType<typeof scenario>) {
  const built = buildCsvDerivation(s.opts, s.list, s.stats);
  const inputs = s.list.map((p) => ({ id: p.id, yos: p.yos, age: p.age!, heightIn: p.heightIn!, weightLb: p.weightLb!, seasons: p.stats }));
  const deriveOpts = { currentSeason: BASELINE_YEAR, teamGamesBySeason: { [BASELINE_YEAR]: 82 } };
  return {
    built,
    before: deriveRatings(inputs, deriveOpts),
    after: deriveRatings(inputs, { ...deriveOpts, csv: built.derivation }),
  };
}

describe('buildCsvDerivation', () => {
  it('assembles the derivation and manifest for a clean league', () => {
    const { list, opts, stats } = scenario();
    const built = buildCsvDerivation(opts, list, stats);
    expect(built.manifest.matching.matchRate).toBe(1);
    expect(built.manifest.matching.counts.NAME_TEAM).toBe(N);
    expect(built.manifest.coverage.derived.length).toBe(11);
    expect(built.manifest.coverage.fallback.length).toBe(9);
    expect(built.manifest.coverage.excluded.length).toBe(9);
    expect(built.derivation.signalsByPlayerId.size).toBe(N);
    expect(built.manifest.buckets.collapsed).toEqual([]);
    expect(built.manifest.buckets.sizes.G + built.manifest.buckets.sizes.F + built.manifest.buckets.sizes.C).toBe(N);
    expect(built.manifest.data.computedSha256).toBe('a'.repeat(64));
  });

  it('records only the baseline season and reports which seasons the file held', () => {
    // The published file carries five seasons; deriving from the wrong one would silently rate the
    // league on in-progress or stale data.
    // Three seasons of the SAME players, as the published file is shaped. Only the baseline season's
    // rows may reach the derivation; the other two must be visible in the manifest and nowhere else.
    const { list, opts, stats } = scenario({ seasons: ['2023-24', '2024-25', BASELINE] });
    const built = buildCsvDerivation(opts, list, stats);
    expect(opts.csv.rows.length).toBe(N * 3);
    expect(built.manifest.data.seasonsInFile).toEqual(['2023-24', '2024-25', BASELINE]);
    expect(built.derivation.signalsByPlayerId.size).toBe(N);
    expect(built.manifest.matching.matchRate).toBe(1);
    // Every csvRow index must point into the BASELINE slice, not into a neighbouring season's rows.
    for (const m of built.derivation.matchOf.values()) expect(m.csvRow).toBeLessThan(N);
  });

  it('aborts when the baseline season is absent, naming the seasons that are present', () => {
    const { list, opts, stats } = scenario({ season: () => '2024-25' });
    expect(() => buildCsvDerivation(opts, list, stats)).toThrow(/no rows for baseline season "2025-26".*2024-25/s);
  });

  it('aborts when the baseline season has too few rows to be a league', () => {
    const { list, opts, stats } = scenario({ count: MIN_CSV_ROWS - 1 });
    expect(() => buildCsvDerivation(opts, list, stats)).toThrow(new RegExp(`only ${MIN_CSV_ROWS - 1} rows`));
  });

  it('aborts below the 90% match-rate floor and points at the review map', () => {
    const { list, opts, stats } = scenario();
    // Rename a fifth of the league so their CSV rows no longer resolve.
    for (let i = 0; i < list.length; i += 5) list[i]!.name = uniqueName(i + 500);
    expect(() => buildCsvDerivation(opts, list, stats)).toThrow(/match rate .* below the 90% floor/);
    expect(() => buildCsvDerivation(opts, list, stats)).toThrow(/ratings-name-map\.json/);
  });

  it('aborts when nobody qualifies, which the match rate alone cannot catch', () => {
    // match.ts returns 1, not NaN, for an empty qualified set, so a league where nobody cleared the
    // minutes bar reports a PERFECT match rate and would sail through the floor.
    const { list, opts, stats } = scenario({ minutes: () => QUALIFIED_MINUTES - 100 });
    expect(() => buildCsvDerivation(opts, list, stats)).toThrow(/vacuous 1\.0/);
  });

  it('reports position disagreements without rejecting the match (spec §6.2)', () => {
    // A tenth of the league is listed in the CSV at a position in a different bucket, and a twentieth
    // at a position outside the five-value enum. Neither may cost anyone their match.
    const { list, opts, stats } = scenario({
      csvPosition: (i, roster) => (i % 10 === 0 ? (roster === 'C' ? 'PG' : 'C') : i % 20 === 5 ? 'Guard' : roster),
    });
    const built = buildCsvDerivation(opts, list, stats);
    expect(built.manifest.matching.matchRate).toBe(1);
    expect(built.manifest.matching.counts.UNMATCHED).toBe(0);
    expect(built.manifest.matching.positionMismatches.length).toBe(N / 10);
    expect(built.manifest.matching.positionUnresolved).toBe(N / 20);
    // Sorted by player id, and each entry names both sides so a reviewer can act on it.
    const ids = built.manifest.matching.positionMismatches.map((m) => m.playerId);
    expect([...ids].sort()).toEqual(ids);
    for (const m of built.manifest.matching.positionMismatches) expect(m.csvBuckets).not.toContain(m.rosterBucket);
    // And the bucket the percentiles actually used still came from the ROSTER, not the CSV.
    for (const m of built.manifest.matching.positionMismatches) {
      expect(built.derivation.bucketOf.get(m.playerId)).toBe(m.rosterBucket);
    }
  });

  it('reports no disagreement when every CSV position agrees, and none unresolved', () => {
    const { list, opts, stats } = scenario();
    const built = buildCsvDerivation(opts, list, stats);
    expect(built.manifest.matching.positionMismatches).toEqual([]);
    expect(built.manifest.matching.positionUnresolved).toBe(0);
  });

  it("reads the publisher's own G / F / C vocabulary, not just the five-value enum", () => {
    // The real 2025-26 export writes G, F, C, G-F, F-C and blank. Mapped through the roster's own
    // five-value positions, every one of these agrees, so a correct reader reports zero mismatches
    // and zero unresolved. A reader built only for PG/SG/SF/PF/C reports 100% unresolved instead.
    const bslStyle: Record<string, string> = { PG: 'G', SG: 'G-F', SF: 'F', PF: 'F-C', C: 'C' };
    const { list, opts, stats } = scenario({ csvPosition: (_i, roster) => bslStyle[roster]! });
    const built = buildCsvDerivation(opts, list, stats);
    expect(built.manifest.matching.positionMismatches).toEqual([]);
    expect(built.manifest.matching.positionUnresolved).toBe(0);
  });

  it('counts a blank position as unresolved, as 57 rows of the real export are', () => {
    const { list, opts, stats } = scenario({ csvPosition: (i, roster) => (i % 10 === 0 ? '' : roster) });
    const built = buildCsvDerivation(opts, list, stats);
    expect(built.manifest.matching.positionUnresolved).toBe(N / 10);
    expect(built.manifest.matching.positionMismatches).toEqual([]);
  });

  it('degrades an attribute whose column is present but blank in every row', () => {
    // THE reason coverage is decided on emitted signals rather than on the header. A declared column
    // that carries no data must move its attributes to FALLBACK; marking them DERIVED would leave
    // every composite term scoring the league mean behind a confident-looking number.
    const { list, opts, stats } = scenario();
    const clean = buildCsvDerivation(opts, list, stats);
    expect(clean.manifest.coverage.derived).toContain('playmaking');

    const stripped = opts.csv.rows.map((r) => new Map([...r].filter(([k]) => k !== 'ast_pct')));
    const built = buildCsvDerivation({ ...opts, csv: { ...opts.csv, rows: stripped } }, list, stats);
    expect(built.manifest.coverage.derived).not.toContain('playmaking');
    expect(built.manifest.coverage.fallback.map((f) => f.attribute)).toContain('playmaking');
    // The signal it could no longer reach is named, so a reviewer sees WHY it degraded. astPct has no
    // substitute anywhere, so blanking the column is the whole of the loss: 0.75 of the recipe.
    expect(built.manifest.coverage.absentSignals).toContain('astPct');
    expect(built.manifest.coverage.fallback.find((f) => f.attribute === 'playmaking')!.lostWeight).toBeCloseTo(0.75, 9);
  });

  it('names every recipe signal some attribute could not resolve', () => {
    const { list, opts, stats } = scenario();
    const built = buildCsvDerivation(opts, list, stats);
    // dbpm and pf36 have no column and no substitute anywhere.
    expect(built.manifest.coverage.absentSignals).toContain('dbpm');
    expect(built.manifest.coverage.absentSignals).toContain('pf36');
    // orbPct appears too, and that is correct rather than a contradiction: the rebPct substitute is
    // PAIR-SCOPED, so offRebounding resolves orbPct through it while screenSetting and vertical
    // cannot. The list is "signals some attribute could not resolve", not "signals the file lacks".
    expect(built.manifest.coverage.absentSignals).toContain('orbPct');
    // offRebounding resolved its signal and is still excluded, because the exclusion is a measured
    // decision rather than a missing column. Both facts show up in the manifest side by side.
    expect(built.manifest.coverage.excluded).toContain('offRebounding');
    expect(built.manifest.coverage.fallback.map((f) => f.attribute)).not.toContain('offRebounding');
    expect(built.manifest.coverage.fallback.map((f) => f.attribute)).toContain('vertical');
    // A signal the file does supply, used by an attribute with no substitution in play, is absent
    // from the list entirely.
    expect(built.manifest.coverage.absentSignals).not.toContain('fg3Pct');
    expect(built.manifest.coverage.absentSignals).not.toContain('ftPct');
  });
});

describe('gateRatings', () => {
  const base = derived(scenario());

  it('passes a run whose derived attributes land inside every band', () => {
    expect(() => gateRatings(base.built, base.after, base.before)).not.toThrow();
  });

  it('aborts on a shifted mean, naming the attribute and the metric', () => {
    // THE check the absolute 50 +/- 2 band exists for. Shifting one derived attribute off centre must
    // stop the import rather than ship a league whose free-throw ratings average 70.
    const shifted: PlayerRatings[] = base.after.map((r) => ({
      ...r,
      attributes: { ...r.attributes, freeThrow: { ...r.attributes.freeThrow, current: Math.min(99, r.attributes.freeThrow.current + 20) } },
    }));
    expect(() => gateRatings(base.built, shifted, base.before)).toThrow(/freeThrow\.mean/);
    expect(() => gateRatings(base.built, shifted, base.before)).toThrow(/Nothing was written/);
  });

  it('aborts on a collapsed spread', () => {
    const flat: PlayerRatings[] = base.after.map((r) => ({
      ...r,
      attributes: { ...r.attributes, playmaking: { ...r.attributes.playmaking, current: 50 } },
    }));
    expect(() => gateRatings(base.built, flat, base.before)).toThrow(/playmaking\.(sd|spearman)/);
  });

  it('ignores a fallen-back attribute, which the CSV never touched', () => {
    // foulDiscipline lost its whole recipe and falls back. Gating on it would abort the import over a
    // distribution the CSV had no say in.
    const wrecked: PlayerRatings[] = base.after.map((r) => ({
      ...r,
      attributes: { ...r.attributes, foulDiscipline: { ...r.attributes.foulDiscipline, current: 99 } },
    }));
    expect(() => gateRatings(base.built, wrecked, base.before)).not.toThrow();
  });

  it('refuses an empty cohort rather than passing vacuously', () => {
    const empty = { ...base.built, derivation: { ...base.built.derivation, minutesByPlayerId: new Map<string, number>() } };
    expect(() => gateRatings(empty, base.after, base.before)).toThrow(/gate on nothing/);
  });

  it('ignores an unqualified player, whose values the transform never produced', () => {
    // Half the league below the minutes bar: those players keep generator values, are not in the
    // percentile cohort, and must not be in the gate's either. Wrecking one of them has to be
    // invisible to the gate, or the absolute targets would be testing the generator's distribution.
    const s = scenario({ minutes: (i) => (i % 2 === 0 ? 1200 + 4 * i : QUALIFIED_MINUTES - 200) });
    const d = derived(s);
    const unqualified = d.after.findIndex((r) => (d.built.derivation.minutesByPlayerId.get(r.id) ?? 0) < QUALIFIED_MINUTES);
    expect(unqualified).toBeGreaterThanOrEqual(0);
    const wrecked = d.after.map((r, i) =>
      i === unqualified ? { ...r, attributes: { ...r.attributes, freeThrow: { ...r.attributes.freeThrow, current: 99 } } } : r,
    );
    expect(() => gateRatings(d.built, wrecked, d.before)).not.toThrow();
  });
});
