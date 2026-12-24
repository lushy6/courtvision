import { describe, expect, it } from 'vitest';
import { RATE_ONLY_SHRINK, RECENCY, SHRINK, shrunk, type PlayerSignals, type SignalKey } from './signals.js';

const means = (over: Partial<Record<SignalKey, number>> = {}) =>
  ({ ...(Object.fromEntries(Object.keys(SHRINK).map((k) => [k, 0])) as Record<SignalKey, number>), ...over });

const signals = (pooled: PlayerSignals['pooled'], minutes = 2000): PlayerSignals => ({ id: 'p', minutes, pooled });

describe('shrinkage', () => {
  it('pulls a tiny sample toward the league mean', () => {
    const v = shrunk(signals({ fg3Pct: { num: 3, den: 4 } }), 'fg3Pct', means({ fg3Pct: 0.36 }));
    expect(v).toBeGreaterThan(0.36);
    expect(v).toBeLessThan(0.40);
  });

  it('leaves a large sample near its raw rate', () => {
    const v = shrunk(signals({ fg3Pct: { num: 900, den: 2000 } }), 'fg3Pct', means({ fg3Pct: 0.36 }));
    expect(v).toBeCloseTo(0.44, 2);
  });

  it('returns the league mean when a signal is absent', () => {
    expect(shrunk(signals({}), 'fg3Pct', means({ fg3Pct: 0.36 }))).toBeCloseTo(0.36, 9);
  });

  it('shrinks a rate-only signal on minutes, using k_m', () => {
    // Task 2 emits { num: rate*min, den: min }, so shrunk() gives (rate*min + k*mu)/(min + k).
    const min = 100;
    const rate = 30;
    const v = shrunk(signals({ usgPct: { num: rate * min, den: min } }, min), 'usgPct', means({ usgPct: 20 }));
    const k = RATE_ONLY_SHRINK.usgPct;
    expect(v).toBeCloseTo((rate * min + k * 20) / (min + k), 6);
    expect(v).toBeLessThan(rate);
  });

  it('declares a k for each rate-only signal and registers them in SHRINK', () => {
    for (const k of ['usgPct', 'astPct', 'rebPct'] as const) {
      expect(RATE_ONLY_SHRINK[k]).toBeGreaterThan(0);
      expect(SHRINK[k]).toBe(RATE_ONLY_SHRINK[k]);
    }
  });

  it('declares a k for the per-36 substitutes', () => {
    for (const k of ['stl36', 'blk36'] as const) expect(SHRINK[k]).toBeGreaterThan(0);
    // Both are per-36 rates on the same denominator, so they share one prior by design. Pinning the
    // relationship rather than the number keeps this meaningful if the value is ever retuned.
    expect(SHRINK.stl36).toBe(SHRINK.blk36);
  });

  it('weights a completed baseline above all older seasons combined', () => {
    expect(RECENCY).toHaveLength(3);
    expect(RECENCY[0]).toBe(1);
    // The baseline outweighs the two older seasons TOGETHER. This is what the completed-season
    // change means and it is the assertion the old [1.0, 0.85, 0.5] weights fail: 0.85 + 0.5 = 1.35.
    expect(RECENCY[1]! + RECENCY[2]!).toBeLessThan(RECENCY[0]);
    expect(RECENCY[0]).toBeGreaterThan(RECENCY[1]!);
    expect(RECENCY[1]).toBeGreaterThan(RECENCY[2]!);
  });
});
