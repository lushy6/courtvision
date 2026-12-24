/**
 * Deterministic random numbers (MASTER_SPEC §3.4, docs/research/03 §6.3).
 *
 * Everything in the engine draws from these generators: never Math.random.
 * Only 32-bit integer ops (Math.imul, >>>) are used, so sequences are
 * bit-identical across V8 / SpiderMonkey / JSC and trivially portable to Rust.
 */

/** murmur3 fmix32 finalizer: a fast, well-avalanched 32-bit hash. */
export function mix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** FNV-1a over UTF-16 code units, used to fold string components into seeds. */
function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Derive a child seed from a parent seed and a path of components, e.g.
 * `deriveSeed(saveSeed, season, 'draft')` or `deriveSeed(gameSeed, possessionIndex)`.
 * Order-sensitive; numbers are truncated to uint32.
 */
export function deriveSeed(root: number, ...parts: Array<number | string>): number {
  let h = mix32(root);
  for (const p of parts) {
    const v = typeof p === 'number' ? p >>> 0 : hashString(p);
    // combine (boost::hash_combine style), then re-mix
    h = mix32((h ^ (v + 0x9e3779b9 + (h << 6) + (h >>> 2))) >>> 0);
  }
  return h;
}

/** sfc32 (Small Fast Counting) PRNG: 128-bit state, period ≥ 2^32, passes PractRand. */
export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number) {
    // Expand the 32-bit seed into four state words via splitmix-style hashing.
    this.a = mix32(seed ^ 0x9e3779b9);
    this.b = mix32(seed ^ 0x243f6a88);
    this.c = mix32(seed ^ 0xb7e15162);
    this.d = 1; // counter
    // Warm up so that weak seeds (0, 1, 2…) decorrelate.
    for (let i = 0; i < 12; i++) this.nextU32();
  }

  /** Uniform unsigned 32-bit integer. */
  nextU32(): number {
    const t = (((this.a + this.b) >>> 0) + this.d) >>> 0;
    this.d = (this.d + 1) >>> 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) >>> 0;
    this.c = ((this.c << 21) | (this.c >>> 11)) >>> 0;
    this.c = (this.c + t) >>> 0;
    return t;
  }

  /** Uniform float in [0, 1) with 32 bits of resolution. */
  nextFloat(): number {
    return this.nextU32() / 4294967296;
  }

  /** Uniform integer in [lo, hi], inclusive. */
  nextInt(lo: number, hi: number): number {
    return lo + Math.floor(this.nextFloat() * (hi - lo + 1));
  }

  /** Bernoulli trial: true with probability p. */
  chance(p: number): boolean {
    return this.nextFloat() < p;
  }

  /** Pick an index proportionally to non-negative weights. Throws if all weights are zero. */
  weightedIndex(weights: ArrayLike<number>): number {
    let total = 0;
    for (let i = 0; i < weights.length; i++) total += weights[i]!;
    if (!(total > 0)) throw new Error('weightedIndex: weights must sum to a positive number');
    let r = this.nextFloat() * total;
    for (let i = 0; i < weights.length; i++) {
      const w = weights[i]!;
      if (w <= 0) continue;
      r -= w;
      if (r < 0) return i;
    }
    // Floating-point tail: return the last positive-weight index.
    for (let i = weights.length - 1; i >= 0; i--) if (weights[i]! > 0) return i;
    return weights.length - 1;
  }

  /** Approximately standard-normal draw (Irwin–Hall, 12 uniforms; no transcendental math). */
  nextNormal(mean = 0, sd = 1): number {
    let s = 0;
    for (let i = 0; i < 12; i++) s += this.nextFloat();
    return mean + (s - 6) * sd;
  }
}
