import { describe, expect, it } from 'vitest';
import { Rng, deriveSeed, mix32 } from './rng.js';

describe('mix32', () => {
  it('is a pure function returning an unsigned 32-bit integer', () => {
    const a = mix32(12345);
    expect(mix32(12345)).toBe(a);
    expect(Number.isInteger(a)).toBe(true);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(2 ** 32);
  });

  it('avalanches: neighbouring inputs give very different outputs', () => {
    const diffBits = (x: number, y: number) => {
      let v = (x ^ y) >>> 0;
      let n = 0;
      while (v) {
        n += v & 1;
        v >>>= 1;
      }
      return n;
    };
    let total = 0;
    for (let i = 0; i < 1000; i++) total += diffBits(mix32(i), mix32(i + 1));
    // ideal avalanche flips ~16 of 32 bits on average
    expect(total / 1000).toBeGreaterThan(14);
    expect(total / 1000).toBeLessThan(18);
  });
});

describe('deriveSeed', () => {
  it('is deterministic and order-sensitive', () => {
    expect(deriveSeed(1, 2, 3)).toBe(deriveSeed(1, 2, 3));
    expect(deriveSeed(1, 2, 3)).not.toBe(deriveSeed(3, 2, 1));
  });

  it('accepts string components (e.g. system names) deterministically', () => {
    expect(deriveSeed(42, 'draft')).toBe(deriveSeed(42, 'draft'));
    expect(deriveSeed(42, 'draft')).not.toBe(deriveSeed(42, 'trade'));
  });
});

describe('Rng (sfc32)', () => {
  it('produces an identical sequence for the same seed', () => {
    const a = new Rng(2026);
    const b = new Rng(2026);
    for (let i = 0; i < 1000; i++) expect(a.nextU32()).toBe(b.nextU32());
  });

  it('produces different sequences for different seeds', () => {
    const a = new Rng(1);
    const b = new Rng(2);
    const same = Array.from({ length: 100 }, () => a.nextU32() === b.nextU32()).filter(Boolean);
    expect(same.length).toBeLessThan(2);
  });

  it('pins the reference sequence (golden values guard cross-engine determinism)', () => {
    const r = new Rng(0xdeadbeef);
    const seq = Array.from({ length: 5 }, () => r.nextU32());
    // If this test fails, saved games and replays from older engine versions will diverge.
    expect(seq).toMatchInlineSnapshot(`
      [
        1385491265,
        3299540694,
        1585722120,
        3027665314,
        3795632939,
      ]
    `);
  });

  it('nextFloat stays in [0, 1) and is roughly uniform', () => {
    const r = new Rng(7);
    const buckets = new Array<number>(10).fill(0);
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const x = r.nextFloat();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
      buckets[Math.floor(x * 10)]! += 1;
    }
    for (const c of buckets) expect(Math.abs(c - n / 10)).toBeLessThan(n / 10 * 0.05);
  });

  it('nextInt(lo, hi) is inclusive and covers the whole range', () => {
    const r = new Rng(99);
    const seen = new Set<number>();
    for (let i = 0; i < 5000; i++) {
      const v = r.nextInt(1, 6);
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThanOrEqual(6);
      seen.add(v);
    }
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('chance(p) matches p in the long run', () => {
    const r = new Rng(3);
    let hits = 0;
    const n = 50_000;
    for (let i = 0; i < n; i++) if (r.chance(0.36)) hits++;
    expect(hits / n).toBeCloseTo(0.36, 2);
  });

  it('weightedIndex respects weights and never picks zero-weight entries', () => {
    const r = new Rng(11);
    const counts = [0, 0, 0];
    for (let i = 0; i < 30_000; i++) counts[r.weightedIndex([1, 0, 3])]! += 1;
    expect(counts[1]).toBe(0);
    expect(counts[2]! / counts[0]!).toBeCloseTo(3, 0);
  });
});
