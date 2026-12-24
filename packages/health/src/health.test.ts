import { Rng } from '@nba/core';
import { describe, expect, it } from 'vitest';
import { INJURY_SPECS, injuryFromStatus, injuryHazard, LOAD_BOUNDS, rollInjury, statusLabel } from './health.js';

const base = { minutes: 36, durability: 47.5, age: 27, backToBack: false };

describe('injuryHazard', () => {
  it('is zero for DNPs and scales with minutes', () => {
    expect(injuryHazard({ ...base, minutes: 0 })).toBe(0);
    expect(injuryHazard({ ...base, minutes: 18 })).toBeCloseTo(injuryHazard(base) / 2, 10);
  });

  it('rises with low durability, age past 29 and back-to-backs', () => {
    const h = injuryHazard(base);
    expect(injuryHazard({ ...base, durability: 20 })).toBeGreaterThan(h);
    expect(injuryHazard({ ...base, durability: 85 })).toBeLessThan(h);
    expect(injuryHazard({ ...base, age: 35 })).toBeGreaterThan(h);
    expect(injuryHazard({ ...base, backToBack: true })).toBeGreaterThan(h);
  });

  it('practice load scales the hazard within LOAD_BOUNDS, and load 1 equals no load (Phase 6)', () => {
    const h = injuryHazard(base);
    expect(injuryHazard({ ...base, load: 1 })).toBe(h);
    expect(injuryHazard({ ...base, load: 1.15 })).toBeCloseTo(h * 1.15, 12);
    expect(injuryHazard({ ...base, load: 0.9 })).toBeCloseTo(h * 0.9, 12);
    expect(injuryHazard({ ...base, load: 5 })).toBeCloseTo(h * LOAD_BOUNDS[1], 12);
    expect(injuryHazard({ ...base, load: 0 })).toBeCloseTo(h * LOAD_BOUNDS[0], 12);
    expect(injuryHazard({ ...base, minutes: 0, load: 1.2 })).toBe(0);
    // A heavy-load season stays inside the realistic band of the test below (≤ 25 per team).
    const rng = new Rng(7);
    let heavy = 0;
    for (let i = 0; i < 30 * 82 * 10; i++) if (rng.nextFloat() < injuryHazard({ ...base, minutes: 24, load: 1.15 })) heavy++;
    expect(heavy / 30).toBeLessThan(25);
  });

  it('produces a realistic league season: ~10–25 injuries per team, a handful season-ending', () => {
    const rng = new Rng(7);
    let injuries = 0;
    let seasonEnding = 0;
    // 30 teams × 82 games × ten rotation players averaging 24 minutes.
    for (let i = 0; i < 30 * 82 * 10; i++) {
      if (rng.nextFloat() < injuryHazard({ ...base, minutes: 24 })) {
        injuries++;
        const r = rollInjury(rng, 27);
        if (r.class === 'MAJOR' || r.class === 'CATASTROPHIC') seasonEnding++;
      }
    }
    expect(injuries / 30).toBeGreaterThan(10);
    expect(injuries / 30).toBeLessThan(25);
    expect(seasonEnding).toBeGreaterThanOrEqual(1);
    expect(seasonEnding).toBeLessThanOrEqual(20);
  });
});

describe('rollInjury', () => {
  it('days out stay inside the class range; tears carry permanent athletic losses', () => {
    const rng = new Rng(11);
    let sawMajor = false;
    for (let i = 0; i < 5000; i++) {
      const r = rollInjury(rng, 31);
      const [lo, hi] = INJURY_SPECS[r.class].days;
      expect(r.daysOut).toBeGreaterThanOrEqual(lo);
      expect(r.daysOut).toBeLessThanOrEqual(hi);
      for (const v of Object.values(r.permanentEffects)) expect(v).toBeLessThan(0);
      if (r.class === 'MAJOR' || r.class === 'CATASTROPHIC') {
        sawMajor = true;
        expect(r.permanentEffects.speed).toBeLessThan(0);
        expect(r.permanentEffects.durability).toBeLessThan(0);
      }
      if (r.class === 'MINOR' || r.class === 'MODERATE') expect(r.permanentEffects).toEqual({});
    }
    expect(sawMajor).toBe(true);
  });

  it('is deterministic for a seed', () => {
    expect(rollInjury(new Rng(3), 25)).toEqual(rollInjury(new Rng(3), 25));
  });
});

describe('status labels and imported statuses', () => {
  it('formats like the imported data', () => {
    expect(statusLabel('Ankle', 2, false)).toBe('Day To Day (Ankle)');
    expect(statusLabel('Hamstring', 12, false)).toBe('Out (Hamstring)');
    expect(statusLabel('ACL', 200, true)).toBe('Out For Season (ACL)');
  });

  it('parses imported statuses into injuries', () => {
    const rng = new Rng(1);
    expect(injuryFromStatus('HEALTHY', rng)).toBeNull();
    expect(injuryFromStatus('Day To Day (Back)', rng)).toMatchObject({ class: 'MINOR', bodyPart: 'Back' });
    expect(injuryFromStatus('Out (Knee)', rng)).toMatchObject({ class: 'MODERATE', bodyPart: 'Knee' });
    expect(injuryFromStatus('Out (Meniscus)', rng)).toMatchObject({ class: 'SIGNIFICANT' });
    expect(injuryFromStatus('Out For Season (Achilles)', rng)).toMatchObject({ class: 'CATASTROPHIC' });
    expect(injuryFromStatus('Out For Season (ACL)', rng)).toMatchObject({ class: 'MAJOR' });
  });
});
