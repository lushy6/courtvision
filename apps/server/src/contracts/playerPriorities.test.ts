import { describe, expect, it } from 'vitest';
import { APPEAL_SPAN, appealOf, offerScores, priorityWeights } from './playerPriorities.js';

const roleSeeker = priorityWeights({ age: 24, ovr: 72, mpg: 15, injuriesLastTwoSeasons: 0 });
const securitySeeker = priorityWeights({ age: 33, ovr: 58, mpg: 24, injuriesLastTwoSeasons: 2 });
// Two legal offers at the same money: a one-year starting role vs a four-year bench deal, same team record.
const starterOneYear = offerScores({ roleRank: 3, teamWinPct: 0.45, years: 1 });
const benchFourYears = offerScores({ roleRank: 12, teamWinPct: 0.45, years: 4 });

describe('player priorities (plan 2 step 1)', () => {
  it('weights come from evidence and sum to one', () => {
    for (const w of [roleSeeker, securitySeeker]) expect(w.ROLE + w.CONTENTION + w.SECURITY).toBeCloseTo(1, 10);
    expect(roleSeeker.ROLE).toBeGreaterThan(roleSeeker.SECURITY);
    expect(securitySeeker.SECURITY).toBeGreaterThan(securitySeeker.ROLE);
  });

  it('the same two offers appeal differently to a role seeker and a security seeker', () => {
    expect(appealOf(roleSeeker, starterOneYear).multiplier).toBeGreaterThan(appealOf(roleSeeker, benchFourYears).multiplier);
    expect(appealOf(securitySeeker, benchFourYears).multiplier).toBeGreaterThan(appealOf(securitySeeker, starterOneYear).multiplier);
  });

  it('is bounded, deterministic, and explains without exposing weights or figures', () => {
    for (const w of [roleSeeker, securitySeeker]) for (const s of [starterOneYear, benchFourYears]) {
      const a = appealOf(w, s);
      expect(Math.abs(a.multiplier - 1)).toBeLessThanOrEqual(APPEAL_SPAN / 2);
      expect(appealOf(w, s)).toEqual(a);
      expect(a.considerations.length).toBeLessThanOrEqual(2);
      for (const c of a.considerations) expect(c).not.toMatch(/\d/);
    }
    expect(appealOf(roleSeeker, starterOneYear).considerations[0]).toMatch(/role/);
    expect(appealOf(securitySeeker, starterOneYear).considerations.join(' ')).toMatch(/guaranteed years/);
  });

  it('missing team evidence is neutral, not a penalty', () => {
    expect(offerScores({ roleRank: null, teamWinPct: null, years: 3 })).toMatchObject({ ROLE: 0.5, CONTENTION: 0.5 });
  });
});
