import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import {
  agingDecline, baseRate, effectivePotential, importedRealization, IMPORTED_REALIZATION, offseasonPotential, progressTick, projectCareer,
  stochasticRound, type AttrValues,
} from './development.js';

const flat = (v: number): AttrValues => Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])) as AttrValues;
const mean = (a: AttrValues) => ATTRIBUTE_KEYS.reduce((s, k) => s + a[k], 0) / ATTRIBUTE_KEYS.length;

describe('C5 potential calibration', () => {
  it('k is bounded, grows with OVR, and tapers to 0 by 29', () => {
    for (const age of [19, 22, 24, 26, 28, 29, 33]) for (const ovr of [50, 62, 70, 80, 86, 99]) {
      const k = importedRealization(age, ovr);
      expect(k).toBeGreaterThanOrEqual(0);
      expect(k).toBeLessThanOrEqual(IMPORTED_REALIZATION.scale);
    }
    // Work-queue Item 3: raw 58–62 OVR prospects realise k ∈ [0.04, 0.10] (talent = clamp((OVR − 55) / 30, 0.10, 1)).
    expect(importedRealization(20, 50)).toBeCloseTo(0.04, 9);
    expect(importedRealization(20, 58)).toBeCloseTo(0.04, 9);
    expect(importedRealization(20, 62)).toBeCloseTo(0.4 * 7 / 30, 9);
    for (const ovr of [58, 59, 60, 61, 62]) {
      expect(importedRealization(20, ovr)).toBeGreaterThanOrEqual(0.04 - 1e-9);
      expect(importedRealization(20, ovr)).toBeLessThanOrEqual(0.1);
    }
    // ...without changing the C5 curve for the calibrated bulk (OVR ≥ 68).
    for (const ovr of [68, 70, 74, 80, 86]) expect(importedRealization(20, ovr)).toBeCloseTo(0.4 * Math.min(1, (ovr - 62) / 24), 9);
    // Never decreasing in OVR, so the raw ramp's plateau never ranks a better player below a worse one.
    for (let ovr = 40; ovr < 99; ovr++) expect(importedRealization(20, ovr + 1)).toBeGreaterThanOrEqual(importedRealization(20, ovr));
    expect(importedRealization(29, 60)).toBe(0);
    expect(importedRealization(20, 86)).toBeCloseTo(IMPORTED_REALIZATION.scale, 9);
    expect(importedRealization(20, 75)).toBeLessThan(importedRealization(20, 82));
    expect(importedRealization(26, 80)).toBeLessThan(importedRealization(22, 80));
    expect(importedRealization(29, 99)).toBe(0);
  });

  it('effective potential: identity when k is omitted, between current and potential otherwise', () => {
    const cur = flat(60);
    const pot = flat(80);
    expect(effectivePotential(cur, pot)).toBe(pot);
    const e = effectivePotential(cur, pot, 0.25);
    for (const k of ATTRIBUTE_KEYS) expect(e[k]).toBeCloseTo(65, 9);
    expect(effectivePotential(cur, flat(55), 0.5).speed).toBe(60);
  });

  it('a calibrated tick grows less than the uncalibrated one and never past the effective ceiling', () => {
    const ctx = { age: 20, share: 1, mpg: 30 };
    const full = mean(progressTick(flat(60), flat(80), ctx, null).current);
    const cal = progressTick(flat(60), flat(80), { ...ctx, realization: 0.2 }, null).current;
    expect(mean(cal)).toBeGreaterThan(60);
    expect(mean(cal)).toBeLessThan(full);
    for (const k of ATTRIBUTE_KEYS) expect(cal[k]).toBeLessThanOrEqual(64 + 1e-9);
  });

  it('a raw imported prospect (OVR 60, age 20) now develops toward a small slice of his headroom (Item 3)', () => {
    const ctx = { age: 20, share: 1, mpg: 30 };
    const k = importedRealization(20, 60);
    expect(k).toBeGreaterThan(0);
    const grown = progressTick(flat(55), flat(85), { ...ctx, realization: k }, null).current;
    // k = 0 (the pre-Item 3 value at OVR ≤ 62) froze the player at his current ratings.
    expect(mean(progressTick(flat(55), flat(85), { ...ctx, realization: 0 }, null).current)).toBe(55);
    expect(mean(grown)).toBeGreaterThan(55);
    for (const a of ATTRIBUTE_KEYS) expect(grown[a]).toBeLessThanOrEqual(55 + k * 30 + 1e-9);
  });

  it('aging decline is ×1 through 29 and stronger after', () => {
    expect(agingDecline(25)).toBe(1);
    expect(agingDecline(29)).toBe(1);
    expect(agingDecline(31)).toBeCloseTo(1.4, 9);
    expect(agingDecline(40)).toBeCloseTo(1.8, 9);
    expect(agingDecline(32)).toBeGreaterThan(agingDecline(31));
  });
});

describe('age curves', () => {
  it('athleticism peaks early, skill later, IQ latest', () => {
    expect(baseRate('speed', 25)).toBe(0);
    expect(baseRate('ballHandling', 29)).toBe(0);
    expect(baseRate('basketballIQ', 32)).toBe(0);
    expect(baseRate('speed', 30)).toBeLessThan(baseRate('ballHandling', 30));
  });

  it('shooting peaks two years later; stamina one year earlier', () => {
    expect(baseRate('catchShoot3', 31)).toBe(baseRate('ballHandling', 29));
    expect(baseRate('stamina', 24)).toBe(baseRate('speed', 25));
  });

  it('interpolates fractional ages and clamps outside 19–36', () => {
    expect(baseRate('speed', 19.5)).toBeCloseTo(2.75, 9);
    expect(baseRate('speed', 17)).toBe(baseRate('speed', 19));
    expect(baseRate('speed', 40)).toBe(-5.5);
  });
});

describe('progressTick', () => {
  it('young players grow toward potential and never past it', () => {
    const cur = flat(50);
    const pot = flat(70);
    const r = progressTick(cur, pot, { age: 20, share: 1, mpg: 30 }, new Rng(1));
    expect(mean(r.current)).toBeGreaterThan(52);
    for (const k of ATTRIBUTE_KEYS) expect(r.current[k]).toBeLessThanOrEqual(70);
  });

  it('a player at potential does not grow; veterans decline', () => {
    expect(mean(progressTick(flat(60), flat(60), { age: 22, share: 1, mpg: 30 }, null).current)).toBe(60);
    expect(mean(progressTick(flat(60), flat(60), { age: 34, share: 1, mpg: 30 }, null).current)).toBeLessThan(59);
  });

  it('minutes, work ethic and coaching speed growth', () => {
    const g = (ctx: Partial<Parameters<typeof progressTick>[2]>) =>
      mean(progressTick(flat(50), flat(75), { age: 21, share: 1, mpg: 20, ...ctx }, null).current);
    expect(g({ mpg: 32 })).toBeGreaterThan(g({ mpg: 2 }));
    expect(g({ workEthic: 90 })).toBeGreaterThan(g({ workEthic: 20 }));
    expect(g({ devStaffRating: 90 })).toBeGreaterThan(g({ devStaffRating: 20 }));
  });

  it('work ethic and sports science slow decline', () => {
    const d = (we: number, tier: number) =>
      mean(progressTick(flat(70), flat(70), { age: 35, share: 1, mpg: 20, workEthic: we, sportsSciTier: tier }, null).current);
    expect(d(90, 5)).toBeGreaterThan(d(20, 1));
  });

  it('is deterministic for a seed', () => {
    const run = () => progressTick(flat(50), flat(70), { age: 21, share: 0.55, mpg: 25 }, new Rng(7)).current;
    expect(run()).toEqual(run());
  });

  it('weekly ticks add up to the same expected change as one tick', () => {
    const one = mean(progressTick(flat(50), flat(80), { age: 21, share: 1, mpg: 25 }, null).current);
    let cur = flat(50);
    for (let w = 0; w < 25; w++) cur = progressTick(cur, flat(80), { age: 21, share: 1 / 25, mpg: 25 }, null).current;
    // Weekly compounding shrinks the gap slightly as the player improves; within 3%.
    expect(Math.abs(mean(cur) - one) / (one - 50)).toBeLessThan(0.03);
  });
});

describe('offseasonPotential', () => {
  it('only players 24 and under see potential move; never below current', () => {
    const rng = new Rng(3);
    expect(offseasonPotential(flat(60), flat(65), { age: 28, mpg: 30 }, rng).potential).toEqual(flat(65));
    const young = offseasonPotential(flat(60), flat(61), { age: 20, mpg: 30 }, rng).potential;
    for (const k of ATTRIBUTE_KEYS) expect(young[k]).toBeGreaterThanOrEqual(60);
  });

  it('two low-minute seasons push a prospect toward a bust', () => {
    let up = 0;
    let down = 0;
    for (let s = 0; s < 200; s++) {
      up += mean(offseasonPotential(flat(50), flat(70), { age: 21, mpg: 30 }, new Rng(s)).potential);
      down += mean(offseasonPotential(flat(50), flat(70), { age: 21, mpg: 3, lowMinutesSeasons: 2 }, new Rng(s)).potential);
    }
    expect(up).toBeGreaterThan(down + 200);
  });
});

describe('projectCareer / stochasticRound', () => {
  it('a 20-year-old rises then a 33-year-old falls', () => {
    const kid = projectCareer(flat(45), flat(70), { age: 20, season: 2026, years: 5, mpg: 25 });
    expect(kid).toHaveLength(6);
    expect(kid[5]!.overall).toBeGreaterThan(kid[0]!.overall);
    const vet = projectCareer(flat(65), flat(65), { age: 33, season: 2026, years: 3, mpg: 25 });
    expect(vet[3]!.overall).toBeLessThan(vet[0]!.overall);
  });

  it('stochastic rounding is unbiased', () => {
    const rng = new Rng(9);
    let s = 0;
    for (let i = 0; i < 20000; i++) s += stochasticRound(10.3, rng);
    expect(s / 20000).toBeCloseTo(10.3, 1);
  });
});
