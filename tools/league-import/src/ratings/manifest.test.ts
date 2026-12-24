import { describe, expect, it } from 'vitest';
import { BSL_LICENCE, buildManifest, renderAttribution } from './manifest.js';

const identity = {
  path: '/tmp/bsl-2025-26.csv', expectedSha256: 'a'.repeat(64), computedSha256: 'a'.repeat(64),
  byteLength: 12345, header: 'season,player_name,team', rowCount: 540,
};

const base = {
  csv: identity,
  seasonsInFile: ['2025-26'],
  code: { commit: 'abc1234', dirty: false, node: 'v24.19.0' },
  coverage: new Map([
    ['freeThrow', { lostWeight: 0, missing: [], status: 'DERIVED' as const }],
    ['basketballIQ', { lostWeight: 0.4, missing: ['bpm'], status: 'DERIVED' as const }],
    ['midRange', { lostWeight: 1, missing: ['midPct', 'midFga36'], status: 'FALLBACK' as const }],
    ['foulDiscipline', { lostWeight: 1, missing: ['pf36', 'shootingFouls36'], status: 'FALLBACK' as const }],
    ['speed', { lostWeight: 0.2, missing: ['rimFga36'], status: 'EXCLUDED' as const }],
    ['acceleration', { lostWeight: 0.25, missing: ['selfCreated2'], status: 'EXCLUDED' as const }],
  ]),
  absentSignals: ['pf36', 'dbpm'],
  buckets: { sizes: { G: 139, F: 168, C: 57, LEAGUE: 0 }, collapsed: [] as never[] },
  matching: {
    counts: { NAME_TEAM: 500, REVIEW_MAP: 2, UNMATCHED: 23 }, matchRate: 0.97, csvRowsWithoutPlayer: 15,
    conflictedPlayerIds: ['p12', 'p88'], ambiguousRows: [41, 203],
    positionMismatches: [], positionUnresolved: 0,
  },
  repin: {
    datasetSha256: { from: '6afa250c', to: 'deadbeef' },
    tweenerThreshold: { from: 52, to: 53 },
    categoryNorms: { insideScoring: { from: { mean: 47.5, sd: 9 }, to: { mean: 50.1, sd: 9.4 } } },
  },
};

describe('buildManifest', () => {
  it('records the CSV identity verbatim, including the header line', () => {
    const m = buildManifest(base);
    expect(m.data.header).toBe('season,player_name,team');
    expect(m.data.computedSha256).toBe(identity.computedSha256);
    expect(m.data.path).toBe(identity.path);
  });

  it('quotes the publisher licence statement, citation form and disclaimer verbatim', () => {
    // Verbatim from https://www.boxscorelab.com/downloads/ (retrieved 2026-11-06). These assertions
    // exist so a reviewer can diff the strings against the source page without reading the module.
    expect(BSL_LICENCE.licenceStatement).toBe(
      'Published under CC BY 4.0: free to use for anything, including commercially, with attribution.',
    );
    expect(BSL_LICENCE.citationFormat).toBe('BoxScore Lab, boxscorelab.com, data through {dataThrough}.');
    expect(BSL_LICENCE.disclaimer).toBe(
      'BoxScore Lab is not affiliated with the League. Statistics come from League Stats, the league\u2019s own public data.',
    );
    expect(BSL_LICENCE.statsSource).toBe('League Stats');
  });

  it('renders the dated citation when the download is identified, and degrades without inventing a date', () => {
    const dated = renderAttribution({ dataThrough: 'November 6, 2026', build: '20261106T1253' });
    expect(dated.citation).toBe('BoxScore Lab, boxscorelab.com, data through November 6, 2026.');
    expect(dated.build).toBe('20261106T1253');

    // An attribution naming the wrong day is worse than one naming no day, so the date is dropped
    // rather than guessed, and the nulls say plainly that this run could not identify the build.
    const undated = renderAttribution();
    expect(undated.citation).toBe('BoxScore Lab, boxscorelab.com.');
    expect(undated.dataThrough).toBeNull();
    expect(undated.build).toBeNull();
    expect(undated.citation).not.toMatch(/\{dataThrough\}/);
  });

  it('carries the rendered attribution onto the manifest', () => {
    const m = buildManifest({ ...base, attribution: { dataThrough: 'November 6, 2026', build: '20261106T1253' } });
    expect(m.attribution.citation).toBe('BoxScore Lab, boxscorelab.com, data through November 6, 2026.');
    expect(buildManifest(base).attribution.dataThrough).toBeNull();
  });

  it('carries the position cross-check as reporting data, in player-id order', () => {
    const mismatches = [
      { playerId: 'p01', csvPosition: 'G', csvBuckets: ['G' as const], rosterPosition: 'C', rosterBucket: 'C' as const },
      { playerId: 'p40', csvPosition: 'F-C', csvBuckets: ['F' as const, 'C' as const], rosterPosition: 'SG', rosterBucket: 'G' as const },
    ];
    const m = buildManifest({ ...base, matching: { ...base.matching, positionMismatches: mismatches, positionUnresolved: 7 } });
    expect(m.matching.positionMismatches).toEqual(mismatches);
    expect(m.matching.positionUnresolved).toBe(7);
    // Copied, not aliased: a later mutation of the caller's array must not reach the manifest.
    expect(m.matching.positionMismatches).not.toBe(mismatches);
  });

  it('carries the licence attribution and the indicate-changes statement', () => {
    const m = buildManifest(base);
    expect(m.licence.creator).toBe('BoxScore Lab');
    expect(m.licence.licence).toBe('CC BY 4.0');
    expect(m.licence.modified).toBe(true);
    expect(m.licence.modification.length).toBeGreaterThan(0);
    expect(BSL_LICENCE.sourceUrl).toMatch(/^https:\/\//);
  });

  it('splits coverage into derived, fallen-back and excluded lists with lost weight', () => {
    const m = buildManifest(base);
    expect(m.coverage.derived).toEqual(['basketballIQ', 'freeThrow']);
    expect(m.coverage.fallback).toEqual([
      { attribute: 'foulDiscipline', lostWeight: 1, missing: ['pf36', 'shootingFouls36'] },
      { attribute: 'midRange', lostWeight: 1, missing: ['midFga36', 'midPct'] },
    ]);
    // EXCLUDED is NOT a fallback. An attribute falls back because the source lacks the data, which a
    // second input file could fix; it is excluded because height and weight dominate it, which no
    // data will ever change. Reporting them as one list would tell a reader 15 attributes were not
    // derived and give no way to tell which 6 are permanent.
    expect(m.coverage.excluded).toEqual(['acceleration', 'speed']);
    expect(m.coverage.absentSignals).toEqual(['dbpm', 'pf36']);
  });

  it('records bucket sizes and any collapsed bucket', () => {
    expect(buildManifest(base).buckets).toEqual({ sizes: { G: 139, F: 168, C: 57, LEAGUE: 0 }, collapsed: [] });
  });

  it('records match counts and the match rate', () => {
    expect(buildManifest(base).matching.counts.REVIEW_MAP).toBe(2);
    expect(buildManifest(base).matching.matchRate).toBe(0.97);
  });

  it('carries the fail-closed matching signals, which are the reviewer-actionable ones', () => {
    const m = buildManifest(base);
    // A conflicted player was claimed by two CSV rows at one precedence level, so NEITHER row was
    // used and the player kept its generated value. An ambiguous row hit two league players and was
    // dropped. Neither is visible in counts or matchRate, yet each names exactly what a human must
    // add to the review map, so the manifest carries the ids and row indexes themselves.
    expect(m.matching.conflictedPlayerIds).toEqual(['p12', 'p88']);
    expect(m.matching.ambiguousRows).toEqual([41, 203]);
  });

  it('records every re-pinned constant as an explicit from/to pair', () => {
    const m = buildManifest(base);
    expect(m.repin.datasetSha256).toEqual({ from: '6afa250c', to: 'deadbeef' });
    expect(m.repin.categoryNorms.insideScoring).toEqual({
      from: { mean: 47.5, sd: 9 },
      to: { mean: 50.1, sd: 9.4 },
    });
  });

  it('serialises to JSON without loss', () => {
    const m = buildManifest(base);
    // Compared against m itself, not against another round-tripped copy: the same transform applied
    // to both sides hides exactly what this test exists to catch — a Map, Set, undefined, NaN or
    // Infinity that does not survive JSON.
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });
});
