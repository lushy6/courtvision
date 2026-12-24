import { describe, expect, it } from 'vitest';
import { evaluateFrozenPickLifecycle } from './frozenPicks.js';

describe('frozen picks require proven evaluation-season history', () => {
  it('keeps a freeze after three elapsed seasons with no saved evidence', () => {
    expect(evaluateFrozenPickLifecycle({}, 2026, 2029)).toMatchObject({
      outcome: 'FROZEN', seasonsAbove: [], seasonsBelow: [],
      unknownSeasons: [2027, 2028, 2029], remainingSeasons: [2030],
      reason: expect.stringMatching(/missing|unknown/i),
    });
  });

  it('does not use an unknown middle season as the third proven below-apron season', () => {
    expect(evaluateFrozenPickLifecycle({ 2027: 'NONE', 2029: 'FIRST_APRON' }, 2026, 2029)).toMatchObject({
      outcome: 'FROZEN', seasonsAbove: [], seasonsBelow: [2027, 2029],
      unknownSeasons: [2028], remainingSeasons: [2030],
    });
  });

  it('keeps a completed-window freeze when an unknown season can decide the penalty', () => {
    expect(evaluateFrozenPickLifecycle({ 2027: 'SECOND_APRON', 2029: 'NONE', 2030: 'NONE' }, 2026, 2030)).toMatchObject({
      outcome: 'FROZEN', seasonsAbove: [2027], seasonsBelow: [2029, 2030],
      unknownSeasons: [2028], remainingSeasons: [],
    });
  });

  it('imposes a proven two-above penalty even when a different elapsed year is unknown', () => {
    expect(evaluateFrozenPickLifecycle({ 2027: 'SECOND_APRON', 2029: 'SECOND_APRON' }, 2026, 2029)).toMatchObject({
      outcome: 'MOVED_TO_END', seasonsAbove: [2027, 2029], seasonsBelow: [],
      unknownSeasons: [2028], remainingSeasons: [2030],
    });
  });

  it('unfreezes with three proven below seasons even when the fourth season remains unknown', () => {
    expect(evaluateFrozenPickLifecycle({ 2027: 'NONE', 2029: 'TAX', 2030: 'FIRST_APRON' }, 2026, 2030)).toMatchObject({
      outcome: 'UNFROZEN', seasonsAbove: [], seasonsBelow: [2027, 2029, 2030],
      unknownSeasons: [2028], remainingSeasons: [],
    });
  });
});
