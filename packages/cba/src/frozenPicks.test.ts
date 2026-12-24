import { describe, expect, it } from 'vitest';
import {
  evaluateFrozenPickLifecycle,
  FROZEN_PICK_PENALTY_THRESHOLD,
  FROZEN_PICK_WINDOW,
} from './frozenPicks.js';
import { FROZEN_PICK_OFFSET, frozenPickDraftYear } from './seasonEnd.js';
import type { ApronHistory } from './apronHistory.js';

describe('evaluateFrozenPickLifecycle (User ruling B8, Art. VII §2(f))', () => {
  it('defines correct constants', () => {
    expect(FROZEN_PICK_OFFSET).toBe(7);
    expect(FROZEN_PICK_WINDOW).toBe(4);
    expect(FROZEN_PICK_PENALTY_THRESHOLD).toBe(2);
    // PROVISIONAL (A7): START-year season Y freezes draft Y + 8 (§2(f)(2)(i): 2024-25 → 2032).
    expect(frozenPickDraftYear(2024)).toBe(2032);
  });

  const trigger = 2026;
  const draft = 2034;

  it('stays frozen while undecided in seasons Y+1 and Y+2', () => {
    // Y+1 (2027) is SECOND_APRON: 1 above, 3 remaining
    const h1: ApronHistory = { 2027: 'SECOND_APRON' };
    const r1 = evaluateFrozenPickLifecycle(h1, trigger, 2027);
    expect(r1).toMatchObject({
      outcome: 'FROZEN',
      triggerSeason: trigger,
      draftYear: draft,
      seasonsAbove: [2027],
      seasonsBelow: [],
      remainingSeasons: [2028, 2029, 2030],
    });

    // Y+1 (2027) is NONE: 0 above, 1 below, 3 remaining
    const h2: ApronHistory = { 2027: 'NONE' };
    const r2 = evaluateFrozenPickLifecycle(h2, trigger, 2027);
    expect(r2).toMatchObject({
      outcome: 'FROZEN',
      seasonsAbove: [],
      seasonsBelow: [2027],
      remainingSeasons: [2028, 2029, 2030],
    });

    // Y+1 NONE, Y+2 NONE: 0 above, 2 below, 2 remaining (0 + 2 = 2 >= 2, still mathematically reachable)
    const h3: ApronHistory = { 2027: 'NONE', 2028: 'NONE' };
    const r3 = evaluateFrozenPickLifecycle(h3, trigger, 2028);
    expect(r3.outcome).toBe('FROZEN');
    expect(r3.seasonsBelow).toEqual([2027, 2028]);
  });

  it('drops to #30 (MOVED_TO_END) as soon as 2 of 4 seasons finish above Second Apron', () => {
    // 2-of-2: above in 2027 and 2028
    const h1: ApronHistory = { 2027: 'SECOND_APRON', 2028: 'SECOND_APRON' };
    const r1 = evaluateFrozenPickLifecycle(h1, trigger, 2028);
    expect(r1).toMatchObject({
      outcome: 'MOVED_TO_END',
      triggerSeason: trigger,
      draftYear: draft,
      seasonsAbove: [2027, 2028],
    });

    // 2-of-3: 2027 NONE, 2028 SECOND_APRON, 2029 SECOND_APRON
    const h2: ApronHistory = { 2027: 'NONE', 2028: 'SECOND_APRON', 2029: 'SECOND_APRON' };
    const r2 = evaluateFrozenPickLifecycle(h2, trigger, 2029);
    expect(r2).toMatchObject({
      outcome: 'MOVED_TO_END',
      seasonsAbove: [2028, 2029],
      seasonsBelow: [2027],
    });

    // 2-of-4: 2027 SECOND_APRON, 2028 NONE, 2029 NONE, 2030 SECOND_APRON
    const h3: ApronHistory = { 2027: 'SECOND_APRON', 2028: 'FIRST_APRON', 2029: 'TAX', 2030: 'SECOND_APRON' };
    const r3 = evaluateFrozenPickLifecycle(h3, trigger, 2030);
    expect(r3).toMatchObject({
      outcome: 'MOVED_TO_END',
      seasonsAbove: [2027, 2030],
      seasonsBelow: [2028, 2029],
    });
  });

  it('unfreezes when 2-of-4 can no longer be reached (below in Y+1, Y+2, Y+3)', () => {
    // 3 below: 2027 NONE, 2028 TAX, 2029 FIRST_APRON -> remaining is 1 (2030), max possible is 1 < 2
    const h: ApronHistory = { 2027: 'NONE', 2028: 'TAX', 2029: 'FIRST_APRON' };
    const r = evaluateFrozenPickLifecycle(h, trigger, 2029);
    expect(r).toMatchObject({
      outcome: 'UNFROZEN',
      triggerSeason: trigger,
      draftYear: draft,
      seasonsAbove: [],
      seasonsBelow: [2027, 2028, 2029],
      remainingSeasons: [2030],
    });
  });

  it('unfreezes at the end of the 4-season window if 2-of-4 was not reached', () => {
    // 1 above (2027), 3 below (2028, 2029, 2030)
    const h: ApronHistory = { 2027: 'SECOND_APRON', 2028: 'NONE', 2029: 'NONE', 2030: 'NONE' };
    const r = evaluateFrozenPickLifecycle(h, trigger, 2030);
    expect(r).toMatchObject({
      outcome: 'UNFROZEN',
      seasonsAbove: [2027],
      seasonsBelow: [2028, 2029, 2030],
      remainingSeasons: [],
    });
  });

  it('retains a frozen pick when elapsed evaluation seasons have no proven apron history', () => {
    // Missing tax-history defaults do not establish below-apron evidence for a recorded freeze.
    const empty: ApronHistory = {};
    const r = evaluateFrozenPickLifecycle(empty, trigger, 2029);
    expect(r).toMatchObject({
      outcome: 'FROZEN',
      seasonsAbove: [],
      seasonsBelow: [],
      unknownSeasons: [2027, 2028, 2029],
    });
  });
});
