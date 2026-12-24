import { Rng } from '@nba/core';
import { computePlayerBadgeBitmask, PLAYER_BADGE_MASK } from '@nba/engine';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import { focusedGrowth } from './programs.js';
import {
  athleticFactor, BADGE_GOALS, BADGE_REQUIREMENTS, badgeOf, badgeProgress, programKeys, TRAINING_PROGRAMS, TRAINING_WEEKLY_MAX_GAIN,
  TRAINING_WEEKLY_SHARE, trainingAgeFactor, trainingMinutesFactor,
} from './training.js';

const flat = (v: number) => Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])) as Record<AttributeKey, number>;
const mask = (a: Record<AttributeKey, number>) => computePlayerBadgeBitmask({ attrs: ATTRIBUTE_KEYS.map((k) => a[k]) } as never);

describe('P10-9 training rules', () => {
  it('badge requirements mirror the Phase 9 derived badge mask exactly', () => {
    expect(mask(flat(60))).toBe(0);
    BADGE_GOALS.forEach((goal, i) => {
      const a = flat(60);
      for (const [k, need] of Object.entries(BADGE_REQUIREMENTS[goal]) as [AttributeKey, number][]) a[k] = need;
      expect(mask(a)).toBe(1 << i);
      expect(badgeProgress(goal, a).met).toBe(true);
      for (const k of Object.keys(BADGE_REQUIREMENTS[goal]) as AttributeKey[]) {
        const short = { ...a, [k]: a[k] - 1 };
        expect(mask(short)).toBe(0);
        expect(badgeProgress(goal, short).missing.map((m) => m.key)).toEqual([k]);
      }
    });
    expect((1 << BADGE_GOALS.length) - 1).toBe(PLAYER_BADGE_MASK); // no unsupported badge or tier
  });

  it('every program maps to known attributes; badge goals map to their three thresholds', () => {
    for (const p of TRAINING_PROGRAMS) {
      expect(programKeys(p).length).toBeGreaterThanOrEqual(3);
      for (const k of programKeys(p)) expect(ATTRIBUTE_KEYS).toContain(k);
      const b = badgeOf(p);
      if (b) expect([...programKeys(p)].sort()).toEqual(Object.keys(BADGE_REQUIREMENTS[b]).sort());
    }
  });

  it('age bands: young highest, 23–26 moderate (late rookies kept higher), 27+ steeply lower', () => {
    expect(trainingAgeFactor(19, 0)).toBe(1);
    expect(trainingAgeFactor(22, 3)).toBe(1);
    expect(trainingAgeFactor(23, 1)).toBe(0.8);
    expect(trainingAgeFactor(23, 5)).toBe(0.65);
    expect(trainingAgeFactor(26, 2)).toBe(0.65);
    expect(trainingAgeFactor(28, 6)).toBe(0.35);
    expect(trainingAgeFactor(33, 12)).toBe(0.2);
    expect(athleticFactor('vertical', 26)).toBe(1);
    expect(athleticFactor('vertical', 27)).toBe(0.25);
    expect(athleticFactor('catchShoot3', 30)).toBe(1);
    expect(trainingMinutesFactor(0)).toBe(0.5);
    expect(trainingMinutesFactor(12)).toBe(0.75);
    expect(trainingMinutesFactor(40)).toBe(1);
  });

  it('a full season of weekly training is bounded and never passes potential', () => {
    const cur = flat(60), pot = flat(66);
    let next = cur;
    for (let w = 0; w < 25; w++) {
      next = focusedGrowth(next, pot, programKeys('CATCH_SHOOT_3'), { age: 20, share: TRAINING_WEEKLY_SHARE, maxGain: TRAINING_WEEKLY_MAX_GAIN }, new Rng(w)).current;
    }
    const gain = next.catchShoot3 - cur.catchShoot3;
    expect(gain).toBeGreaterThan(0);
    expect(gain).toBeLessThan(2);
    for (const k of ATTRIBUTE_KEYS) expect(next[k]).toBeLessThanOrEqual(66);
    expect(next.rimFinishing).toBe(60); // untrained keys untouched
  });
});
