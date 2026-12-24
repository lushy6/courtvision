import { deriveSeed } from '@nba/core';
import { describe, expect, it } from 'vitest';
import {
  aggregate, EVIDENCE_GROUPS, evidenceWeight, letterGrade, makeObservation, mediaPrior, prospectRegion, publicRange, scoutBias,
  type GroupValues, type ObserverProfile, type ProspectFacts,
} from './evidence.js';

const truth: GroupValues = { SHOOTING: 70, FINISHING: 62, PLAYMAKING: 55, DEFENSE: 66, REBOUNDING: 48, ATHLETICISM: 74, IQ: 60, POTENTIAL: 82 };
const facts: ProspectFacts = { position: 'SF', pathway: 'NCAA', age: 19 };
const neutral: ObserverProfile = { judgingCurrent: 70, judgingPotential: 70, familiarity: 60, biases: [] };
const biased: ObserverProfile = { ...neutral, biases: [{ type: 'OVERVALUES_ATHLETICISM', magnitude: 4 }, { type: 'UNDERVALUES_SHOOTING', magnitude: 3 }] };
const prior = mediaPrior(60, 5, facts);
const many = (o: ObserverProfile, n: number, type: 'LIVE_GAME' | 'FILM' = 'LIVE_GAME') =>
  Array.from({ length: n }, (_, i) => makeObservation(truth, o, facts, type, deriveSeed(7, 'obs', i)));

describe('scouting evidence model (pure)', () => {
  it('is deterministic per seed and covers only the groups an observation type can see', () => {
    expect(makeObservation(truth, neutral, facts, 'WORKOUT', 11)).toEqual(makeObservation(truth, neutral, facts, 'WORKOUT', 11));
    expect(makeObservation(truth, neutral, facts, 'WORKOUT', 11)).not.toEqual(makeObservation(truth, neutral, facts, 'WORKOUT', 12));
    expect(Object.keys(makeObservation(truth, neutral, facts, 'COMBINE_MEASURE', 1).readings)).toEqual(['ATHLETICISM']);
    expect(Object.keys(makeObservation(truth, neutral, facts, 'FILM', 1).readings)).not.toContain('POTENTIAL');
  });

  it('narrows the public range monotonically as evidence accumulates', () => {
    const obs = many(neutral, 30);
    let last = aggregate(prior, []);
    expect(last).toEqual(prior);
    for (let n = 1; n <= obs.length; n++) {
      const next = aggregate(prior, obs.slice(0, n));
      for (const g of EVIDENCE_GROUPS) expect(next[g].sd).toBeLessThan(last[g].sd);
      last = next;
    }
    const width = (e: { mean: number; sd: number }) => publicRange(e).high - publicRange(e).low;
    expect(width(last.SHOOTING)).toBeLessThan(width(prior.SHOOTING) / 3);
  });

  it('converges on the truth for an unbiased scout and on truth + bias for a biased one', () => {
    const fair = aggregate(prior, many(neutral, 200));
    for (const g of EVIDENCE_GROUPS) expect(Math.abs(fair[g].mean - truth[g])).toBeLessThan(1.5);
    const skewed = aggregate(prior, many(biased, 200));
    expect(Math.abs(skewed.ATHLETICISM.mean - truth.ATHLETICISM - 4)).toBeLessThan(1.2);
    expect(Math.abs(skewed.SHOOTING.mean - truth.SHOOTING + 3)).toBeLessThan(1.2);
    expect(Math.abs(skewed.IQ.mean - truth.IQ)).toBeLessThan(1.5);
    // Bias depends on public facts and scout tendencies, never on the true value.
    expect(scoutBias(biased, 'ATHLETICISM', facts)).toBe(4);
    // Objective combine measurements carry no scout bias.
    const measured = aggregate(prior, Array.from({ length: 100 }, (_, i) => makeObservation(truth, biased, facts, 'COMBINE_MEASURE', i)));
    expect(Math.abs(measured.ATHLETICISM.mean - truth.ATHLETICISM)).toBeLessThan(1);
  });

  it('gives better judges and familiar regions more evidence weight', () => {
    const weak = evidenceWeight('LIVE_GAME', { ...neutral, judgingCurrent: 30, judgingPotential: 30 });
    const strong = evidenceWeight('LIVE_GAME', { ...neutral, judgingCurrent: 90, judgingPotential: 90 });
    const local = evidenceWeight('LIVE_GAME', { ...neutral, familiarity: 95 });
    const remote = evidenceWeight('LIVE_GAME', { ...neutral, familiarity: 10 });
    expect(strong).toBeGreaterThan(weak);
    expect(local).toBeGreaterThan(remote);
    expect(evidenceWeight('COMBINE_MEASURE', { ...neutral, judgingCurrent: 10, judgingPotential: 10 })).toBe(1);
  });

  it('maps regions and grades deterministically', () => {
    expect(prospectRegion('p-1', 'NCAA', ['USA'])).toBe(prospectRegion('p-1', 'NCAA', ['USA']));
    expect(prospectRegion('p-1', 'NCAA', ['USA'])).toMatch(/^NCAA_/);
    expect(prospectRegion('p-2', 'INTERNATIONAL_PRO', ['SRB'])).toBe('EUROPE_BALKANS');
    expect(prospectRegion('p-3', 'PRO_PATHWAY', ['USA'])).toBe('PRO_PATHWAY');
    expect([letterGrade(25), letterGrade(62), letterGrade(99)]).toEqual(['F', 'C_PLUS', 'A_PLUS']);
  });
});
