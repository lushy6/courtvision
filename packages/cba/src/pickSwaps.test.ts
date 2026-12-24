import type { DraftPick } from './trade.js';
import { describe, expect, it } from 'vitest';
import { resolveDraft, type DraftSwapRule } from './picks.js';
const teams = ['A', 'B', 'C', 'D'];
const picks: DraftPick[] = teams.map((id) => ({ id, draftYear: 2027, round: 1, originalOwnerId: id, currentOwnerId: id }));
const rule = (over: Partial<DraftSwapRule> = {}): DraftSwapRule => ({ id: 'ab', holderTeamId: 'B', pickIds: ['A', 'B'], preference: 'MOST_FAVORABLE', priority: 1, ...over });
const run = (swaps: DraftSwapRule[], assets = picks) => resolveDraft(2027, teams, [], assets, { swaps });
describe('explicit swap components', () => {
  it('exchanges the favorable pick and conserves ownership counts without mutating inputs', () => {
    const swaps = [rule()]; const before = JSON.stringify({ picks, swaps });
    const result = run(swaps);
    expect(result.selections.map((s) => s.ownerId)).toEqual(['B', 'A', 'C', 'D']);
    expect(result.swapResolutions).toEqual([{ ruleId: 'ab', exercised: true, receivedPickId: 'A', returnedPickId: 'B' }]);
    expect(result.unresolved).toEqual([]);
    expect(JSON.stringify({ picks, swaps })).toBe(before);
    expect(run(swaps)).toEqual(result);
  });
  it('allocates least favorable from a three-team exchange pool', () => {
    expect(run([rule({ holderTeamId: 'A', pickIds: ['C', 'A', 'B'], preference: 'LEAST_FAVORABLE' })]).selections.map((s) => s.ownerId)).toEqual(['C', 'B', 'A', 'D']);
  });
  it('declines an exchange when the holder already has the preferred asset', () => {
    expect(run([rule({ holderTeamId: 'A' })]).swapResolutions[0]).toMatchObject({ exercised: false, receivedPickId: 'A', returnedPickId: 'A' });
  });
  it('applies explicit precedence using ownership after the earlier exchange', () => {
    const first = rule();
    const second = rule({ id: 'bc', holderTeamId: 'C', pickIds: ['A', 'C'], priority: 2 });
    const result = run([second, first]);
    expect(result.selections.map((s) => s.ownerId)).toEqual(['C', 'A', 'B', 'D']);
    expect(run([first, second])).toEqual(result);
  });
  it.each([
    [rule({ pickIds: ['A', 'missing'] })],
    [rule(), rule({ id: 'bc', holderTeamId: 'C', pickIds: ['B', 'C'] })],
    [rule({ holderTeamId: 'X' })],
    [rule({ pickIds: ['A', 'A'] })],
  ])('preserves an incomplete component with a reason: %j', (...swaps) => {
    const result = run(swaps);
    expect(result.selections.map((s) => s.ownerId)).toEqual(teams);
    expect(result.unresolved.length).toBeGreaterThan(0);
    expect(result.unresolved.every((u) => u.reason.length > 0)).toBe(true);
    expect(result.swapResolutions).toEqual([]);
  });
  it('rolls an entire connected component back if a later holder has no exchange asset', () => {
    const result = run([rule(), rule({ id: 'bad', holderTeamId: 'X', pickIds: ['A', 'C'], priority: 2 })]);
    expect(result.selections.map((s) => s.ownerId)).toEqual(teams);
    expect(result.unresolved).toHaveLength(2);
  });
  it('preserves protected retention rather than exchanging a protected asset', () => {
    const assets = picks.map((p) => p.id === 'A' ? { ...p, currentOwnerId: 'D', protection: { kind: 'TOP_N' as const, n: 2 } } : p);
    const result = run([rule()], assets);
    expect(result.selections[0]?.ownerId).toBe('A');
    expect(result.unresolved[0]?.reason).toMatch(/protect/i);
  });
});
describe('moved-to-end positioning', () => {
  it('moves only an explicitly penalized first, retains ownership and leaves round two intact', () => {
    const assets = picks.map((p) => p.id === 'A' ? { ...p, currentOwnerId: 'D', frozen: true } : p);
    const result = resolveDraft(2027, teams, teams, assets, { movedToEndOriginalTeamIds: ['A'] });
    expect(result.selections.slice(0, 4).map((s) => s.originalOwnerId)).toEqual(['B', 'C', 'D', 'A']);
    expect(result.selections[3]).toMatchObject({ slot: 4, ownerId: 'D', pickId: 'A' });
    expect(result.selections.slice(4).map((s) => s.originalOwnerId)).toEqual(teams);
    expect(resolveDraft(2027, teams, [], assets).selections[0]?.originalOwnerId).toBe('A');
  });
  it('orders multiple penalties by inverse winning percentage and explicit tie rank', () => {
    const options = { movedToEndOriginalTeamIds: ['A', 'B', 'C'], penaltyRecords: [
      { teamId: 'A', wins: 60, losses: 22, tieBreakRank: 1 },
      { teamId: 'B', wins: 20, losses: 62, tieBreakRank: 2 },
      { teamId: 'C', wins: 20, losses: 62, tieBreakRank: 1 },
    ] };
    expect(resolveDraft(2027, teams, [], picks, options).selections.map((s) => s.originalOwnerId)).toEqual(['D', 'C', 'B', 'A']);
    expect(() => resolveDraft(2027, teams, [], picks, { ...options, penaltyRecords: [] })).toThrow(/record/i);
    expect(() => resolveDraft(2027, teams, [], picks, { ...options, penaltyRecords: options.penaltyRecords.map((r) => ({ ...r, tieBreakRank: 1 })) })).toThrow(/tie/i);
  });
});

describe('ambiguous obligations', () => {
  it('rejects multiple owed records instead of choosing a claimant by input order', () => {
    const assets = [
      { ...picks[0]!, currentOwnerId: 'B' },
      { ...picks[0]!, id: 'other-A', currentOwnerId: 'C' },
    ];
    expect(() => resolveDraft(2027, teams, [], assets)).toThrow(/owed pick records/);
  });
});
