import { describe, expect, it } from 'vitest';
import {
  directedPickValue, isProtected, PICK_VALUE_RULES, positionDistribution, regressedPosition, slotValue, slotValueShare, swapValue, valuePick,
} from './picks.js';
import { evaluateTrade, type EvaluationInput, type ValuedPlayer } from './trade.js';

const CAP = 154_647_000;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('PICK_VALUE_V1 slot curve (GAME convention)', () => {
  it('is strictly decreasing over all 60 slots and steeply top-heavy', () => {
    for (let s = 1; s < 60; s++) expect(slotValueShare(s)).toBeGreaterThan(slotValueShare(s + 1));
    expect(slotValueShare(1)).toBeCloseTo(0.4, 10);
    // #1 is worth well over twice #10 and over twelve times #30.
    expect(slotValueShare(1) / slotValueShare(10)).toBeGreaterThan(2.5);
    expect(slotValueShare(1) / slotValueShare(30)).toBeGreaterThan(12);
    // Item 2: #30 is about 3.1% of the cap and #31 2.5%, so the round boundary is no longer a cliff.
    expect(slotValueShare(30)).toBeCloseTo(0.031, 4);
    expect(slotValueShare(31)).toBeCloseTo(0.025, 10);
    // Second-round picks are small: #60 is under half a percent of the cap.
    expect(slotValueShare(60)).toBeLessThan(0.004);
  });
  it('crosses the round boundary smoothly (work-queue Item 2)', () => {
    expect(PICK_VALUE_RULES.firstRound).toEqual({ topShare: 0.4, floorShare: 0.046, decaySlots: 8.5 });
    expect(PICK_VALUE_RULES.secondRound).toEqual({ topShare: 0.025, decaySlots: 15 });
    // Before Item 2, #30 / #31 was 2.68 (5.4% to 2.0%). Now it is 1.24, below 1.25.
    const boundary = slotValueShare(30) / slotValueShare(31);
    expect(boundary).toBeGreaterThan(1);
    expect(boundary).toBeLessThan(1.25);
    // No single-slot drop anywhere past the top ten exceeds the boundary step.
    for (let s = 10; s < 60; s++) expect(slotValueShare(s) / slotValueShare(s + 1)).toBeLessThanOrEqual(boundary + 1e-12);
  });
  it('scales with the cap and refuses impossible slots', () => {
    expect(slotValue(5, 2 * CAP)).toBeCloseTo(2 * slotValue(5, CAP), 6);
    expect(() => slotValueShare(0)).toThrow(RangeError);
    expect(() => slotValueShare(61)).toThrow(RangeError);
    expect(() => slotValueShare(2.5)).toThrow(RangeError);
  });
  it('matches the documented table', () => {
    const table = [1, 5, 10, 14, 20, 30, 31, 45, 60].map(s => Math.round(slotValueShare(s) * 1000) / 10);
    expect(table).toEqual([40, 25.7, 15.1, 10.1, 5.9, 3.1, 2.5, 1, 0.4]);
  });
});

describe('expected position and regression', () => {
  it('centers next year on the projected rank and regresses far-future picks toward the middle', () => {
    expect(regressedPosition(1, 0)).toBe(1);
    expect(regressedPosition(1, 1)).toBeCloseTo(15.5 - 14.5 * 0.6, 10);
    expect(regressedPosition(30, 3)).toBeCloseTo(15.5 + 14.5 * 0.216, 10);
    expect(regressedPosition(15.5, 4)).toBe(15.5);
  });
  it('is a proper distribution whose spread grows with years out', () => {
    for (const y of [0, 1, 3, 6]) expect(sum(positionDistribution(4, y))).toBeCloseTo(1, 12);
    expect(Math.max(...positionDistribution(4, 0))).toBeGreaterThan(Math.max(...positionDistribution(4, 3)));
  });
  it('values a weak team’s pick above a strong team’s, with the gap shrinking for far-future years', () => {
    const v = (position: number, yearsOut: number) => valuePick({ round: 1, yearsOut, expectedPosition: position }, CAP).value;
    expect(v(1, 0)).toBeGreaterThan(v(15, 0));
    expect(v(15, 0)).toBeGreaterThan(v(30, 0));
    expect(v(1, 0) / v(30, 0)).toBeGreaterThan(v(1, 4) / v(30, 4));
    // Second-rounders follow the same order but are an order of magnitude smaller.
    const r2 = valuePick({ round: 2, yearsOut: 0, expectedPosition: 1 }, CAP).value;
    expect(r2).toBeLessThan(v(30, 0));
    expect(r2).toBeGreaterThan(valuePick({ round: 2, yearsOut: 0, expectedPosition: 30 }, CAP).value);
  });
  it('uses a resolved position or the #30 penalty lock exactly', () => {
    expect(valuePick({ round: 1, yearsOut: 0, expectedPosition: 2, resolvedPosition: 7 }, CAP).value).toBeCloseTo(slotValue(7, CAP), 6);
    expect(valuePick({ round: 1, yearsOut: 2, expectedPosition: 1, lockedToLast: true }, CAP).value).toBeCloseTo(slotValue(30, CAP), 6);
  });
});

describe('protections remove the protected probability mass', () => {
  it('TOP_N, RANGE and LOTTERY cover the documented positions', () => {
    expect([3, 4].map(p => isProtected(p, { kind: 'TOP_N', n: 3 }))).toEqual([true, false]);
    expect([4, 5, 9, 10].map(p => isProtected(p, { kind: 'RANGE', min: 5, max: 9 }))).toEqual([false, true, true, false]);
    expect([14, 15].map(p => isProtected(p, { kind: 'LOTTERY' }))).toEqual([true, false]);
    expect(isProtected(1)).toBe(false);
  });
  it('value = unprotected value minus the protected mass, and the mass is reported', () => {
    const input = { round: 1 as const, yearsOut: 1, expectedPosition: 6 };
    const open = valuePick(input, CAP);
    const top10 = valuePick({ ...input, protection: { kind: 'TOP_N', n: 10 } }, CAP);
    const removed = open.distribution.slice(0, 10).reduce((n, p, i) => n + p * slotValue(i + 1, CAP), 0);
    expect(top10.value).toBeCloseTo(open.value - removed, 6);
    expect(top10.protectedMass).toBeCloseTo(sum(open.distribution.slice(0, 10)), 12);
    expect(open.protectedMass).toBe(0);
    // A protection the pick cannot reach costs (almost) nothing; a full protection leaves nothing.
    const strong = { round: 1 as const, yearsOut: 0, expectedPosition: 30 };
    expect(valuePick({ ...strong, protection: { kind: 'TOP_N', n: 3 } }, CAP).value).toBeCloseTo(valuePick(strong, CAP).value, 0);
    expect(valuePick({ ...input, protection: { kind: 'TOP_N', n: 30 } }, CAP).value).toBe(0);
  });
});

describe('swaps are the expected difference', () => {
  it('a favorable swap is worth E[max(0, v(other) - v(own))] and least-favorable is its mirror liability', () => {
    const own = positionDistribution(20, 0), other = positionDistribution(5, 0);
    const fav = swapValue(own, other, 1, CAP, 'FAVORABLE');
    expect(fav).toBeGreaterThan(0);
    // With the other pick almost surely better, the right is close to the plain difference of expectations.
    const diff = valuePick({ round: 1, yearsOut: 0, expectedPosition: 5 }, CAP).value - valuePick({ round: 1, yearsOut: 0, expectedPosition: 20 }, CAP).value;
    expect(fav).toBeGreaterThanOrEqual(diff - 1);
    expect(fav).toBeLessThan(diff * 1.1);
    expect(swapValue(other, own, 1, CAP, 'LEAST_FAVORABLE')).toBeCloseTo(-fav, 6);
    // Swapping with an identical, certain pick is worth nothing.
    const point = Array.from({ length: 30 }, (_, i) => (i === 9 ? 1 : 0));
    expect(swapValue(point, point, 2, CAP, 'FAVORABLE')).toBe(0);
  });
});

describe('direction discounting', () => {
  it('discounts by years out and weights rebuilding teams above contenders', () => {
    expect(directedPickValue(10e6, 0, 'BALANCED', 0.88)).toBe(10e6);
    expect(directedPickValue(10e6, 2, 'BALANCED', 0.88)).toBeCloseTo(10e6 * 0.88 ** 2, 6);
    expect(directedPickValue(10e6, 1, 'REBUILD', 0.92)).toBeGreaterThan(directedPickValue(10e6, 1, 'CONTEND', 0.82));
    expect(PICK_VALUE_RULES.pickWeight.REBUILD).toBeGreaterThan(PICK_VALUE_RULES.pickWeight.CONTEND);
  });
});

describe('evaluateTrade with picks (additive to V3)', () => {
  const p = (id: string, bpm: number, salary = 10e6): ValuedPlayer => ({ id, position: 'PG', bpm, salaries: [salary] });
  const base = (): EvaluationInput => ({ saveSeed: 41, dayIndex: 80, date: '2026-12-20', teamId: 'B', financials: { cap: 170e6, minimumSalary: 1_357_763 },
    roster: [{ id: 'b', position: 'PG', yos: 4 }, { id: 'x', position: 'PG', yos: 4 }], incoming: [p('a', 1)], outgoing: [p('b', 1)], cashIn: 0, cashOut: 0 });

  it('leaves a pick-free evaluation byte-identical when the pick arrays are empty', () => {
    const plain = evaluateTrade(base());
    expect(evaluateTrade({ ...base(), incomingPicks: [], outgoingPicks: [] })).toEqual(plain);
    expect(plain.pickModel).toBeUndefined();
  });
  it('counts an incoming pick as surplus that can clear the edge, and labels the model', () => {
    const plain = evaluateTrade(base());
    expect(plain.accepted).toBe(false);
    const withPick = evaluateTrade({ ...base(), incomingPicks: [{ id: '2027-R2-A', value: 4e6, yearsOut: 0 }] });
    expect(withPick.pickModel).toBe('PICK_VALUE_V1');
    // The pick is the second incoming asset, so the V3 depth weight (0.85) applies to it.
    expect(withPick.utility - plain.utility).toBeCloseTo(0.85 * 4e6, 0);
    expect(withPick.accepted).toBe(true);
    expect(withPick.components.find(c => c.id === '2027-R2-A')).toMatchObject({ kind: 'PICK', side: 'IN', salaryDollars: 0 });
  });
  it('allows a player-for-pick exchange but keeps the star floors: a second-rounder never buys a star', () => {
    const star = { ...base(), incoming: [], outgoing: [p('b', 7, 30e6)], incomingPicks: [{ id: 'r2', value: 3e6, yearsOut: 0 }], cashIn: 50e6 };
    const e = evaluateTrade(star);
    expect(e.checks.exchange).toBe(true);
    expect(e).toMatchObject({ accepted: false, checks: { concentration: false } });
  });
  it('includes pick ids in the cooldown key', () => {
    const memory = { rejections: [{ date: '2026-12-18', incoming: ['a', 'r2'], outgoing: ['b'], cashDelta: 0 }], legs: [] };
    expect(evaluateTrade({ ...base(), incomingPicks: [{ id: 'r2', value: 4e6, yearsOut: 0 }], memory }).checks.cooldown).toBe(false);
    expect(evaluateTrade({ ...base(), incomingPicks: [{ id: 'r3', value: 4e6, yearsOut: 0 }], memory }).checks.cooldown).toBe(true);
  });
});
