import { describe, expect, it } from 'vitest';
import { REPUTATION_TIEBREAK_CAP, reputationTiebreak } from './contractPromises.js';

const rep = (kept: number, broken: number) => ({ kept, broken, appliedIds: [] });
const userWins = (userValue: number, rivalValue: number, r = rep(0, 0)) => userValue * reputationTiebreak(r) > rivalValue;

describe('F2 reputation tiebreaker calibration', () => {
  it('is neutral without a promise record', () => expect(reputationTiebreak(rep(0, 0))).toBe(1));
  it('breaks a close tie both ways', () => {
    expect(userWins(99.5, 100, rep(2, 0))).toBe(true);
    expect(userWins(100.5, 100, rep(0, 2))).toBe(false);
  });
  it('never overturns a clearly better offer', () => {
    expect(userWins(95, 100, rep(50, 0))).toBe(false);
    expect(userWins(105, 100, rep(0, 50))).toBe(true);
    expect(reputationTiebreak(rep(1000, 0))).toBe(1 + REPUTATION_TIEBREAK_CAP);
    expect(reputationTiebreak(rep(0, 1000))).toBe(1 - REPUTATION_TIEBREAK_CAP);
  });
});
