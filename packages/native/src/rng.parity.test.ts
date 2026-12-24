import { describe, expect, it } from 'vitest';
import { Rng, deriveSeed, mix32 } from '@nba/core';
import { loadNative } from './index';
import { assertParity, seededCases } from './parity';

const native = loadNative();
const seeds = [0, 1, 2, 41, 7, 42, 2026, 4294967295, 4294967296, 123456789012, -1, -2147483649, 1.9, -1.9, NaN, Infinity];

describe.skipIf(!native)('Rust RNG parity with @nba/core', () => {
  it('mix32 and deriveSeed are identical (numbers, strings incl. non-ASCII, big/negative/fractional numbers)', () => {
    const xs = seededCases(41, 500, rng => rng.nextU32());
    assertParity('mix32', xs, x => mix32(x), x => native!.mix32(x));
    assertParity('mix32-odd', seeds, x => mix32(x), x => native!.mix32(x));
    const parts: Array<Array<number | string>> = [[], ['draft'], [2026, 'draft'], ['ñandú-🏀', 7, 'x'], [-5, 3.7, 4294967297], ['', 0]];
    for (const root of seeds) assertParity('deriveSeed', parts, p => deriveSeed(root, ...p), p => native!.deriveSeed(root, p));
  });
  it('Rng streams are identical for every method over 2,000 draws per seed', () => {
    for (const seed of seeds) {
      const ts = new Rng(seed), rs = new native!.RustRng(seed);
      const ops = seededCases(seed >>> 0, 2000, r => r.nextInt(0, 5));
      for (const op of ops) {
        switch (op) {
          case 0: expect(rs.nextU32()).toBe(ts.nextU32()); break;
          case 1: expect(rs.nextFloat()).toBe(ts.nextFloat()); break;
          case 2: expect(rs.nextInt(-3, 17)).toBe(ts.nextInt(-3, 17)); break;
          case 3: expect(rs.chance(0.37)).toBe(ts.chance(0.37)); break;
          case 4: expect(rs.weightedIndex([0, 1.5, 0, 3, 0.25])).toBe(ts.weightedIndex([0, 1.5, 0, 3, 0.25])); break;
          default: expect(rs.nextNormal(10, 2.5)).toBe(ts.nextNormal(10, 2.5));
        }
      }
    }
  });
  it('weightedIndex throws on non-positive totals like TypeScript', () => {
    expect(() => new native!.RustRng(1).weightedIndex([0, 0])).toThrow(/positive/);
    expect(() => new Rng(1).weightedIndex([0, 0])).toThrow(/positive/);
  });
  it('bulk rngFloats matches the TS stream and reports interop-inclusive timing', () => {
    const r = assertParity('rngFloats', [41, 7, 42], s => { const g = new Rng(s); return Array.from({ length: 20000 }, () => g.nextFloat()); }, s => native!.rngFloats(s, 20000));
    expect(r.cases).toBe(3);
  });
});
