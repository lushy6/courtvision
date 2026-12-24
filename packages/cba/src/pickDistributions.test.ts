import { describe, expect, it } from 'vitest';
import { resolveDistributions, type DistributionSelection, type PickDistributionRule } from './pickDistributions.js';

/** Round 2: picks H, I, M, O held by OKC; S held by SAS; P held by PHI; G, X held by WAS. */
const sel = (pickId: string, slot: number, ownerId: string, round: 1 | 2 = 2): DistributionSelection => ({ pickId, round, slot, ownerId });
const base = [sel('H', 5, 'OKC'), sel('I', 20, 'OKC'), sel('M', 12, 'OKC'), sel('O', 28, 'OKC'), sel('S', 25, 'SAS'), sel('P', 10, 'PHI'), sel('G', 15, 'WAS'), sel('X', 3, 'WAS')];
const four: PickDistributionRule = {
  id: 'four', round: 2, assets: [{ pickId: 'H' }, { pickId: 'I' }, { pickId: 'M' }, { pickId: 'O' }], expectedHolders: ['OKC', 'OKC', 'OKC', 'OKC'],
  awards: [{ rank: 1, toTeamId: 'PHI' }, { rank: 2, toTeamId: 'NYK' }, { rank: 3, toTeamId: 'OKC' }, { rank: 4, toTeamId: 'SAS' }], citations: ['test'],
};
const worstOfFive: PickDistributionRule = {
  id: 'five', round: 2, assets: [{ ruleId: 'four', rank: 4 }, { pickId: 'S' }], expectedHolders: ['SAS', 'SAS'],
  awards: [{ rank: 1, toTeamId: 'SAS' }, { rank: 2, toTeamId: 'MIA' }], citations: ['test'],
};
const twoOf: PickDistributionRule = {
  id: 'gx', round: 2, assets: [{ pickId: 'G' }, { pickId: 'X' }], expectedHolders: ['WAS', 'WAS'],
  awards: [{ rank: 1, toTeamId: 'PHI' }, { rank: 2, toTeamId: 'WAS' }], citations: ['test'],
};
const secondOfThree: PickDistributionRule = {
  id: 'three', round: 2, assets: [{ ruleId: 'four', rank: 1 }, { ruleId: 'gx', rank: 1 }, { pickId: 'P' }], expectedHolders: ['PHI', 'PHI', 'PHI'],
  awards: [{ rank: 1, toTeamId: 'PHI' }, { rank: 2, toTeamId: 'WAS' }, { rank: 3, toTeamId: 'PHI' }], citations: ['test'],
};

describe('rank distributions', () => {
  it.each([4, 5, 30])('checks a protected award against its ranked pick slot %i', (slot) => {
    const rule: PickDistributionRule = { id: 'protected-pool', round: 1,
      assets: [{ pickId: 'MIL' }, { pickId: 'NOP' }], expectedHolders: ['NOP', 'NOP'],
      awards: [{ rank: 1, toTeamId: 'NOP' }, { rank: 2, toTeamId: 'ATL',
        slotCondition: { min: 5, max: 30, otherwisePending: 'Top-four protection: fallback not established.' } }], citations: ['official-test'] };
    const selections = [sel('MIL', 1, 'NOP', 1), sel('NOP', slot, 'NOP', 1)];
    const before = structuredClone({ rule, selections });
    const result = resolveDistributions(selections, [rule]);
    expect(result.owners).toEqual(slot === 4 ? { MIL: 'NOP' } : { MIL: 'NOP', NOP: 'ATL' });
    expect(result.pending).toEqual(slot === 4 ? [{ ruleId: rule.id, pickId: 'NOP', reason: 'Top-four protection: fallback not established.' }] : []);
    expect({ rule, selections }).toEqual(before);
  });

  it('does not expose a protected pending rank to a dependent distribution', () => {
    const protectedRule: PickDistributionRule = { ...twoOf,
      awards: [{ rank: 1, toTeamId: 'PHI', slotCondition: { min: 5, max: 30, otherwisePending: 'Protected' } }, { rank: 2, toTeamId: 'WAS' }] };
    const dependent: PickDistributionRule = { ...secondOfThree, assets: [{ ruleId: 'gx', rank: 1 }, { pickId: 'P' }],
      expectedHolders: ['PHI', 'PHI'], awards: [{ rank: 1, toTeamId: 'WAS' }, { rank: 2, toTeamId: 'PHI' }] };
    const result = resolveDistributions(base, [dependent, protectedRule]);
    expect(result.owners).toEqual({ G: 'WAS' });
    expect(result.unresolved).toEqual([{ ruleId: 'three', pickIds: [], reason: expect.stringMatching(/gx.*unresolved/) }]);
  });

  it.each([NaN, 0, 1, 4.5, 31])('rejects unavailable or duplicate slots before evaluating a protected award: %s', (slot) => {
    const rule: PickDistributionRule = { ...twoOf, awards: [{ rank: 1, toTeamId: 'PHI' },
      { rank: 2, toTeamId: 'WAS', slotCondition: { min: 5, max: 30, otherwisePending: 'Protected' } }] };
    const result = resolveDistributions([sel('G', 1, 'WAS'), sel('X', slot, 'WAS')], [rule]);
    expect(result.owners).toEqual({});
    expect(result.unresolved[0]?.reason).toMatch(/slot/i);
  });

  it.each([{ min: 0, max: 30 }, { min: 5, max: 31 }, { min: 5.5, max: 30 }, { min: 6, max: 5 }, { min: 5, max: 30, otherwisePending: '' }])('rejects an invalid award slot condition %j before any awards', (bounds) => {
    const rule: PickDistributionRule = { ...twoOf, awards: [{ rank: 1, toTeamId: 'PHI' },
      { rank: 2, toTeamId: 'WAS', slotCondition: { otherwisePending: 'Unsupported branch', ...bounds } }] };
    const result = resolveDistributions(base, [rule]);
    expect(result.owners).toEqual({});
    expect(result.unresolved[0]?.reason).toMatch(/slot condition/i);
  });

  it('awards each rank of a pool by slot and conserves every asset', () => {
    const result = resolveDistributions(base, [four]);
    expect(result.owners).toEqual({ H: 'PHI', M: 'NYK', I: 'OKC', O: 'SAS' });
    expect(result.applied[0]!.ranked).toEqual(['H', 'M', 'I', 'O']);
    expect(result.unresolved).toEqual([]);
  });

  it('resolves nested pools after their dependencies regardless of input order, without mutating inputs', () => {
    const rules = [secondOfThree, worstOfFive, twoOf, four];
    const before = JSON.stringify({ base, rules });
    const result = resolveDistributions(base, rules);
    // four: H->PHI, M->NYK, I->OKC, O->SAS. five: S(25) beats O(28): SAS keeps S, MIA gets O.
    // gx: X(3)->PHI, G->WAS. three: X(3), H(5), P(10): second most favorable H -> WAS.
    expect(result.owners).toEqual({ H: 'WAS', M: 'NYK', I: 'OKC', O: 'MIA', S: 'SAS', X: 'PHI', G: 'WAS', P: 'PHI' });
    expect(resolveDistributions(base, [four, twoOf, worstOfFive, secondOfThree])).toEqual(result);
    expect(JSON.stringify({ base, rules })).toBe(before);
    const counts = (owners: Record<string, string>) => Object.values({ ...Object.fromEntries(base.map((s) => [s.pickId, s.ownerId])), ...owners }).length;
    expect(counts(result.owners)).toBe(base.length);
  });

  it('expresses a swap right as a two-holder distribution', () => {
    const swap: PickDistributionRule = { id: 'swap', round: 1, assets: [{ pickId: 'HOU' }, { pickId: 'BKN' }], expectedHolders: ['HOU', 'BKN'], awards: [{ rank: 1, toTeamId: 'HOU' }, { rank: 2, toTeamId: 'BKN' }], citations: [] };
    expect(resolveDistributions([sel('HOU', 20, 'HOU', 1), sel('BKN', 4, 'BKN', 1)], [swap]).owners).toEqual({ BKN: 'HOU', HOU: 'BKN' });
    expect(resolveDistributions([sel('HOU', 2, 'HOU', 1), sel('BKN', 4, 'BKN', 1)], [swap]).owners).toEqual({ HOU: 'HOU', BKN: 'BKN' });
  });

  it('fails closed when recorded holders changed, and cascades to dependents', () => {
    const moved = base.map((s) => (s.pickId === 'I' ? { ...s, ownerId: 'UTA' } : s));
    const result = resolveDistributions(moved, [four, worstOfFive]);
    expect(result.owners).toEqual({});
    expect(result.unresolved.map((u) => u.ruleId)).toEqual(['four', 'five']);
    expect(result.unresolved[0]!.reason).toMatch(/Holders/);
    expect(result.unresolved[1]!.reason).toMatch(/four/);
  });

  it('waits on a blocked asset and leaves an explicitly pending rank with its holder', () => {
    expect(resolveDistributions(base, [four], new Map([['M', 'source condition']])).unresolved[0]).toMatchObject({ ruleId: 'four', reason: expect.stringMatching(/M.*source condition/) });
    const partial: PickDistributionRule = { ...twoOf, awards: [{ rank: 1, toTeamId: 'PHI' }, { rank: 2, pending: 'protection wording is ambiguous' }] };
    const result = resolveDistributions(base, [partial]);
    expect(result.owners).toEqual({ X: 'PHI' });
    expect(result.pending).toEqual([{ ruleId: 'gx', pickId: 'G', reason: 'protection wording is ambiguous' }]);
  });

  it('rejects malformed rules: missing ranks, shared direct assets, missing picks, mixed rounds, cycles', () => {
    const bad = (rule: PickDistributionRule, sels = base) => resolveDistributions(sels, [rule]).unresolved[0]?.reason;
    expect(bad({ ...four, awards: four.awards.slice(1) })).toMatch(/rank/);
    expect(resolveDistributions(base, [four, { ...twoOf, id: 'dup', assets: [{ pickId: 'H' }, { pickId: 'G' }] }]).unresolved.map((u) => u.ruleId).sort()).toEqual(['dup', 'four']);
    expect(bad({ ...twoOf, assets: [{ pickId: 'G' }, { pickId: 'NOPE' }] })).toMatch(/NOPE/);
    expect(bad(twoOf, base.map((s) => (s.pickId === 'G' ? { ...s, round: 1 as const } : s)))).toMatch(/round/);
    const a: PickDistributionRule = { ...twoOf, id: 'a', assets: [{ ruleId: 'b', rank: 1 }, { pickId: 'G' }] };
    const b: PickDistributionRule = { ...twoOf, id: 'b', assets: [{ ruleId: 'a', rank: 1 }, { pickId: 'X' }] };
    expect(resolveDistributions(base, [a, b]).unresolved.map((u) => u.reason)).toEqual([expect.stringMatching(/cycle/), expect.stringMatching(/cycle/)]);
  });
});
