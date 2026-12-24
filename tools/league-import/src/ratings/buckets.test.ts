// tools/league-import/src/ratings/buckets.test.ts
import { describe, expect, it } from 'vitest';
import { MIN_BUCKET_SIZE, assignBuckets, bucketFor } from './buckets.js';

describe('bucketFor', () => {
  it('maps the five positions into three buckets by primary position', () => {
    expect(bucketFor(['PG'])).toBe('G');
    expect(bucketFor(['SG'])).toBe('G');
    expect(bucketFor(['SF'])).toBe('F');
    expect(bucketFor(['PF'])).toBe('F');
    expect(bucketFor(['C'])).toBe('C');
  });

  it('uses the first listed position for multi-position players', () => {
    expect(bucketFor(['PG', 'SG'])).toBe('G');
    expect(bucketFor(['SF', 'PF'])).toBe('F');
    expect(bucketFor(['SF', 'C'])).toBe('F');
    expect(bucketFor(['C', 'PF'])).toBe('C');
    expect(bucketFor(['PG', 'C'])).toBe('G');
  });

  it('routes a missing or unknown position to LEAGUE rather than guessing', () => {
    expect(bucketFor(undefined)).toBe('LEAGUE');
    expect(bucketFor([])).toBe('LEAGUE');
    expect(bucketFor(['???'])).toBe('LEAGUE');
  });

  it('does not leak inherited object keys as buckets', () => {
    expect(bucketFor(['constructor'])).toBe('LEAGUE');
    expect(bucketFor(['__proto__'])).toBe('LEAGUE');
  });
});

describe('assignBuckets', () => {
  const positions = (entries: [string, string][]) => new Map(entries.map(([id, pos]) => [id, [pos]] as const));

  it('keeps buckets that clear the floor and reports their sizes', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
    const pos = positions(ids.map((id, i) => [id, i % 2 === 0 ? 'PG' : 'SF']));
    const out = assignBuckets({ ids, positions: pos, qualified: new Set(ids) });
    expect(out.sizes.G).toBe(60);
    expect(out.sizes.F).toBe(60);
    expect(out.collapsed).toEqual([]); // C is empty, so it relocates nobody and is not reported
    expect(out.bucketOf.get('p0')).toBe('G');
  });

  it('collapses an undersized bucket to LEAGUE and reports it', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `p${i}`);
    const pos = positions(ids.map((id, i) => [id, i < 45 ? 'PG' : 'C']));
    const out = assignBuckets({ ids, positions: pos, qualified: new Set(ids) });
    expect(out.collapsed).toEqual(['C']);
    expect(out.bucketOf.get('p49')).toBe('LEAGUE');
    expect(out.bucketOf.get('p0')).toBe('G');
    expect(out.sizes.LEAGUE).toBe(0);
    expect([...out.bucketOf.values()].filter((b) => b === 'LEAGUE')).toHaveLength(5);
  });

  it('counts only qualified players toward bucket size', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`);
    const pos = positions(ids.map((id) => [id, 'C']));
    const out = assignBuckets({ ids, positions: pos, qualified: new Set(ids.slice(0, 10)) });
    expect(out.sizes.C).toBe(10);
    expect(out.collapsed).toEqual(['C']);
  });

  it('does not report an empty bucket as collapsed, since it relocates nobody', () => {
    const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
    const pos = positions(ids.map((id, i) => [id, i % 2 === 0 ? 'PG' : 'SF']));
    const out = assignBuckets({ ids, positions: pos, qualified: new Set(ids) });
    expect(out.sizes.C).toBe(0);
    expect(out.collapsed).toEqual([]);
  });

  it('collapses a bucket that has members but no qualified players', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`);
    const pos = positions(ids.map((id) => [id, 'C']));
    const out = assignBuckets({ ids, positions: pos, qualified: new Set() });
    expect(out.sizes.C).toBe(0);
    expect(out.collapsed).toEqual(['C']);
    expect(out.bucketOf.get('p0')).toBe('LEAGUE');
  });

  it('collapses at 39 qualified players and keeps at 40, pinning the floor exactly', () => {
    const build = (nC: number) => {
      const ids = Array.from({ length: 200 }, (_, i) => `p${i}`);
      const pos = positions(ids.map((id, i) => [id, i < nC ? 'C' : 'PG']));
      return assignBuckets({ ids, positions: pos, qualified: new Set(ids) });
    };
    expect(build(39).collapsed).toEqual(['C']);
    expect(build(39).bucketOf.get('p0')).toBe('LEAGUE');
    expect(build(40).collapsed).toEqual([]);
    expect(build(40).bucketOf.get('p0')).toBe('C');
  });

  it('exposes the floor as 40', () => {
    expect(MIN_BUCKET_SIZE).toBe(40);
  });
});
