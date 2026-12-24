import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import { classifyArchetype, type Attributes } from './archetype.js';
import { estimateImpact, winsAboveReplacement } from './impact.js';
import { IMPACT_COEFFICIENTS } from './impactCoefficients.js';
import { overallFromBpm, overallRating } from './overall.js';

const flat = (v: number, over: Partial<Record<AttributeKey, number>> = {}): Attributes =>
  ({ ...Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, v])), ...over }) as Attributes;

describe('estimateImpact', () => {
  it('an all-50 player sits at the intercepts', () => {
    const e = estimateImpact(flat(50));
    expect(e.obpm).toBeCloseTo(IMPACT_COEFFICIENTS.offense.intercept, 9);
    expect(e.dbpm).toBeCloseTo(IMPACT_COEFFICIENTS.defense.intercept, 9);
    expect(e.bpm).toBeCloseTo(e.obpm + e.dbpm, 9);
    expect(e.sd).toBeGreaterThan(0);
  });

  it('better ratings across the board mean more impact', () => {
    expect(estimateImpact(flat(70)).bpm).toBeGreaterThan(estimateImpact(flat(50)).bpm + 2);
    expect(estimateImpact(flat(30)).bpm).toBeLessThan(estimateImpact(flat(50)).bpm - 2);
  });

  it('elite creation moves offense, elite rim protection moves defense', () => {
    const base = estimateImpact(flat(50));
    const creator = estimateImpact(flat(50, { ballHandling: 90, playmaking: 90 }));
    const anchor = estimateImpact(flat(50, { rimProtection: 95, interiorDefense: 90 }));
    expect(creator.obpm).toBeGreaterThan(base.obpm + 1);
    expect(anchor.dbpm).toBeGreaterThan(base.dbpm + 0.5);
  });

  it('WAR = (BPM + 2) × minutes share × 2.7', () => {
    expect(winsAboveReplacement(3, 0.5)).toBeCloseTo(6.75, 9);
    expect(winsAboveReplacement(-2, 0.9)).toBe(0);
  });
});

describe('overallRating (0–99)', () => {
  it('maps BPM monotonically through the calibration anchors', () => {
    expect(overallFromBpm(-1.25)).toBe(69);
    expect(overallFromBpm(5)).toBe(87);
    expect(overallFromBpm(11)).toBe(97);
    expect(overallFromBpm(-50)).toBe(35);
    expect(overallFromBpm(50)).toBe(99);
    let prev = -Infinity;
    for (let b = -12; b <= 14; b += 0.25) {
      const o = overallFromBpm(b);
      expect(o).toBeGreaterThanOrEqual(prev);
      prev = o;
    }
  });

  it('a better all-round player has a higher overall', () => {
    expect(overallRating(flat(70))).toBeGreaterThan(overallRating(flat(50)));
    expect(overallRating(flat(50))).toBeGreaterThan(overallRating(flat(30)));
  });
});

describe('classifyArchetype', () => {
  it('a sharpshooting wing is a shooter archetype', () => {
    const r = classifyArchetype(
      flat(45, { catchShoot3: 92, perimeterContest: 80, lateralQuickness: 78, helpIQ: 75, stealDeflection: 70, shotIQ: 75 }),
      79,
    );
    expect(r.primary).toBe('THREE_AND_D_WING');
  });

  it('a 7-footer shot-blocker is a rim protector; height gates are soft (3 points per inch)', () => {
    const big = flat(45, { rimProtection: 95, interiorDefense: 90, helpIQ: 80, vertical: 75, defRebounding: 80, strength: 70 });
    const tall = classifyArchetype(big, 84);
    expect(tall.primary).toBe('RIM_PROTECTOR');
    // 6-3 is 6 inches under the 6-9 gate: −18 points.
    expect(tall.scores.RIM_PROTECTOR - classifyArchetype(big, 75).scores.RIM_PROTECTOR).toBeCloseTo(18, 9);
  });

  it('nobody good at anything is a tweener', () => {
    expect(classifyArchetype(flat(50), 78).primary).toBe('TWEENER');
  });

  it('reports a secondary archetype exactly when it is within 6 points', () => {
    for (const attrs of [
      flat(50, { playmaking: 90, ballHandling: 85, basketballIQ: 85, pullUp3: 80, midRange: 80, composure: 75 }),
      flat(50, { playmaking: 90, ballHandling: 88, pullUp3: 88, midRange: 88, shotIQ: 85, composure: 85, acceleration: 80 }),
    ]) {
      const r = classifyArchetype(attrs, 75);
      const sorted = Object.values(r.scores).sort((a, b) => b - a);
      expect(r.secondary !== undefined).toBe(sorted[0]! - sorted[1]! <= 6);
    }
    const combo = classifyArchetype(flat(50, { playmaking: 90, ballHandling: 88, pullUp3: 88, midRange: 88, shotIQ: 85, composure: 85, acceleration: 80 }), 75);
    expect(new Set([combo.primary, combo.secondary])).toEqual(new Set(['PRIMARY_INITIATOR', 'SHOT_CREATOR']));
  });
});
