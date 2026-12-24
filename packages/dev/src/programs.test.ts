import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import { progressTick, type AttrValues } from './development.js';
import {
  CAMP_FOCI, CAMP_FOCUS_KEYS, CAMP_MAX_GAIN, CAMP_SHARE, effectiveMpg, focusedGrowth, G_LEAGUE_MPG, G_LEAGUE_WEIGHT, isGLeagueEligible,
  isMenteeEligible, isMentorEligible, MENTOR_KEYS, mentorScale, PRACTICE_EFFECTS, seasonMpgWithGLeague, weakestFocus,
} from './programs.js';

const flat = (v: number) => Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])) as AttrValues;
const sum = (a: AttrValues) => ATTRIBUTE_KEYS.reduce((s, k) => s + a[k], 0);

describe('practice effects', () => {
  it('NORMAL is the pre-Phase-6 behaviour and every effect is small and ordered', () => {
    expect(PRACTICE_EFFECTS.NORMAL).toEqual({ development: 1, injury: 1, freshness: { rested: 100, backToBack: 92 } });
    expect(PRACTICE_EFFECTS.LIGHT.development).toBeLessThan(1);
    expect(PRACTICE_EFFECTS.HEAVY.development).toBeGreaterThan(1);
    expect(PRACTICE_EFFECTS.LIGHT.injury).toBeLessThan(1);
    expect(PRACTICE_EFFECTS.HEAVY.injury).toBeGreaterThan(1);
    for (const e of Object.values(PRACTICE_EFFECTS)) {
      expect(Math.abs(e.development - 1)).toBeLessThanOrEqual(0.15 + 1e-9);
      expect(Math.abs(e.injury - 1)).toBeLessThanOrEqual(0.15 + 1e-9);
      expect(e.freshness.backToBack).toBeLessThan(e.freshness.rested);
    }
    expect(PRACTICE_EFFECTS.HEAVY.freshness.backToBack).toBeLessThan(PRACTICE_EFFECTS.NORMAL.freshness.backToBack);
  });

  it('heavy practice grows a young player a little faster in the weekly tick', () => {
    const tick = (practice?: number) => sum(progressTick(flat(55), flat(75), { age: 21, share: 0.014, mpg: 20, ...(practice ? { practice } : {}) }, null).current);
    expect(tick(PRACTICE_EFFECTS.HEAVY.development)).toBeGreaterThan(tick());
    expect(tick(PRACTICE_EFFECTS.LIGHT.development)).toBeLessThan(tick());
    expect(tick(PRACTICE_EFFECTS.NORMAL.development)).toBe(tick());
  });
});

describe('focusedGrowth (camps and mentorship)', () => {
  it('only raises the chosen attributes, within maxGain and never above potential', () => {
    const keys = CAMP_FOCUS_KEYS.SHOOTING;
    for (let seed = 1; seed <= 200; seed++) {
      const cur = flat(50);
      const pot = { ...flat(50), midRange: 51.2, catchShoot3: 80, pullUp3: 70, freeThrow: 50 };
      const r = focusedGrowth(cur, pot, keys, { age: 20, share: CAMP_SHARE, maxGain: CAMP_MAX_GAIN }, new Rng(seed));
      for (const k of ATTRIBUTE_KEYS) {
        expect(r.delta[k]).toBeGreaterThanOrEqual(0);
        expect(r.delta[k]).toBeLessThanOrEqual(CAMP_MAX_GAIN);
        expect(r.current[k]).toBeLessThanOrEqual(Math.max(pot[k], cur[k]) + 1e-9);
        if (!keys.includes(k)) expect(r.delta[k]).toBe(0);
      }
      expect(r.delta.freeThrow).toBe(0); // already at potential
    }
  });

  it('is deterministic for a seed and does nothing for a player at his ceiling', () => {
    const run = () => focusedGrowth(flat(50), flat(70), MENTOR_KEYS, { age: 21, share: 0.08, maxGain: 1.5 }, new Rng(9)).current;
    expect(run()).toEqual(run());
    expect(sum(focusedGrowth(flat(70), flat(70), CAMP_FOCUS_KEYS.DEFENSE, { age: 22, share: 1, maxGain: 5 }, new Rng(1)).delta)).toBe(0);
  });

  it('a camp is worth well under one season of development', () => {
    const season = sum(progressTick(flat(50), flat(75), { age: 21, share: 1, mpg: 20 }, null).delta);
    const camp = Math.max(...CAMP_FOCI.map((f) => sum(focusedGrowth(flat(50), flat(75), CAMP_FOCUS_KEYS[f], { age: 21, share: CAMP_SHARE, maxGain: CAMP_MAX_GAIN }, null).delta)));
    expect(camp).toBeGreaterThan(0);
    expect(camp).toBeLessThan(season * 0.25);
  });

  it('picks the weakest group as the default camp focus', () => {
    expect(weakestFocus({ ...flat(60), midRange: 30, catchShoot3: 30, pullUp3: 30, freeThrow: 30 })).toBe('SHOOTING');
    expect(weakestFocus({ ...flat(60), offRebounding: 20, defRebounding: 20, screenSetting: 20 })).toBe('REBOUNDING');
  });
});

describe('mentorship and Development League rules', () => {
  it('eligibility thresholds and mentor scale bounds', () => {
    expect(isMentorEligible({ age: 31, yos: 10 })).toBe(true);
    expect(isMentorEligible({ age: 29, yos: 10 })).toBe(false);
    expect(isMentorEligible({ age: 33, yos: 5 })).toBe(false);
    expect(isMenteeEligible({ age: 21, yos: 2 })).toBe(true);
    expect(isMenteeEligible({ age: 24, yos: 1 })).toBe(false);
    expect(isMenteeEligible({ age: null, yos: 0 })).toBe(false);
    expect(mentorScale(flat(50))).toBe(1);
    expect(mentorScale(flat(99))).toBe(1.5);
    expect(mentorScale(flat(0))).toBe(0.5);
  });

  it('two-ways and players with 3 or fewer years of service can be assigned; assignment supplies development minutes', () => {
    expect(isGLeagueEligible({ slotType: 'TWO_WAY', yos: 6 })).toBe(true);
    expect(isGLeagueEligible({ slotType: 'STANDARD', yos: 3 })).toBe(true);
    expect(isGLeagueEligible({ slotType: 'STANDARD', yos: 4 })).toBe(false);
    expect(effectiveMpg(3, true)).toBeCloseTo(G_LEAGUE_MPG * G_LEAGUE_WEIGHT);
    expect(effectiveMpg(30, true)).toBe(30);
    expect(effectiveMpg(3, false)).toBe(3);
    expect(seasonMpgWithGLeague(4, 0)).toBe(4);
    expect(seasonMpgWithGLeague(4, 100)).toBeCloseTo(G_LEAGUE_MPG * G_LEAGUE_WEIGHT);
    expect(seasonMpgWithGLeague(4, 12.5)).toBeCloseTo((4 + G_LEAGUE_MPG * G_LEAGUE_WEIGHT) / 2);
  });
});

describe('P10-1 growth context', () => {
  it('bounds young assignees to 1.18–1.25 and leaves everyone else at 1', async () => {
    const { developmentGrowthMultiplier: g } = await import('./programs.js');
    const base = { overall: 70, healthy: true };
    expect(g({ ...base, age: 19, assigned: true })).toBeCloseTo(1.25);
    expect(g({ ...base, age: 23, assigned: true })).toBeCloseTo(1.18);
    expect(g({ ...base, age: 21, assigned: true })).toBeGreaterThan(1.18);
    expect(g({ ...base, age: 21, assigned: true, overall: 75 })).toBe(1);
    expect(g({ ...base, age: 24, assigned: true })).toBe(1);
    expect(g({ ...base, age: 21, assigned: true, healthy: false })).toBe(1);
    expect(g({ ...base, age: 21, assigned: false })).toBe(1);
  });
  it('scales positive growth only: decline is unchanged', () => {
    const cur = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 60])) as AttrValues;
    const pot = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 80])) as AttrValues;
    const young = (m?: number) => progressTick(cur, pot, { age: 20, share: 1, mpg: 20, ...(m ? { growthMultiplier: m } : {}) }, null).delta;
    const k = ATTRIBUTE_KEYS[0]!;
    expect(young(1.25)[k]).toBeCloseTo(young()[k] * 1.25);
    const old = (m?: number) => progressTick(cur, pot, { age: 35, share: 1, mpg: 20, ...(m ? { growthMultiplier: m } : {}) }, null).delta;
    expect(old(0.85)).toEqual(old());
  });
});

describe('P10-2 mentorship split', () => {
  it('weekly and offseason halves add up to the one seasonal share (no double counting)', async () => {
    const m = await import('./programs.js');
    expect(m.MENTOR_WEEKLY_SHARE * m.WEEKS_PER_SEASON + m.MENTOR_OFFSEASON_SHARE).toBeCloseTo(m.MENTOR_SHARE, 12);
    expect(m.MENTEE_FRUSTRATION_FACTOR).toBe(0.6);
  });
  it('25 weekly applications deliver about the same growth as the offseason half', async () => {
    const m = await import('./programs.js');
    const cur = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 40])) as AttrValues;
    const pot = Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 99])) as AttrValues;
    let weekly = cur;
    for (let w = 0; w < m.WEEKS_PER_SEASON; w++) weekly = m.focusedGrowth(weekly, pot, m.MENTOR_KEYS, { age: 20, share: m.MENTOR_WEEKLY_SHARE, maxGain: m.MENTOR_MAX_GAIN }, null).current;
    const once = m.focusedGrowth(cur, pot, m.MENTOR_KEYS, { age: 20, share: m.MENTOR_OFFSEASON_SHARE, maxGain: m.MENTOR_MAX_GAIN }, null).current;
    for (const k of m.MENTOR_KEYS) {
      expect(weekly[k] - 40).toBeGreaterThan(0);
      expect((weekly[k] - 40) / (once[k] - 40)).toBeCloseTo(1, 1);
    }
  });
});
