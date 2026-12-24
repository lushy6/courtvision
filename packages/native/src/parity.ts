import { Rng } from '@nba/core';
import { isDeepStrictEqual } from 'node:util';

export interface ParityResult { name: string; cases: number; tsMs: number; rustMs: number; speedup: number }

/** Seeded input generator: the same seed always yields the same cases. */
export function seededCases<T>(seed: number, count: number, make: (rng: Rng, i: number) => T): T[] {
  const rng = new Rng(seed);
  return Array.from({ length: count }, (_, i) => make(rng, i));
}

/**
 * Runs the TypeScript and Rust implementations over identical inputs; throws on the first mismatch
 * (bit-identical outputs required) and reports wall time for both so interop cost is included.
 */
export function assertParity<I, O>(name: string, inputs: I[], ts: (i: I) => O, rust: (i: I) => O): ParityResult {
  const expected: O[] = []; const actual: O[] = [];
  let t = performance.now(); for (const i of inputs) expected.push(ts(i)); const tsMs = performance.now() - t;
  t = performance.now(); for (const i of inputs) actual.push(rust(i)); const rustMs = performance.now() - t;
  for (let k = 0; k < inputs.length; k++) {
    if (!isDeepStrictEqual(expected[k], actual[k])) throw new Error(`${name}: parity mismatch at case ${k}: input=${JSON.stringify(inputs[k])} ts=${JSON.stringify(expected[k])} rust=${JSON.stringify(actual[k])}`);
  }
  return { name, cases: inputs.length, tsMs, rustMs, speedup: rustMs > 0 ? tsMs / rustMs : Infinity };
}
