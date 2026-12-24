import { describe, expect, it } from 'vitest';
import { resolveDraft, type DraftSwapRule } from './picks.js';
import { projectStepien } from './stepien.js';
import type { DraftPick } from './trade.js';

/**
 * Ruling U15 (2F3): the first supported optional-protection swap form is "protected -> no exchange".
 * FICTIONAL EVIDENCE: every sourceRef below is a labelled test fixture, not an imported League clause.
 */
const teams = ['A', 'B', 'C', 'D'];
const picks: DraftPick[] = teams.map((id) => ({ id, draftYear: 2027, round: 1, originalOwnerId: id, currentOwnerId: id }));
const FICTIONAL = 'FICTIONAL-TEST-EVIDENCE: B may swap with A unless A lands #1';
const protectedRule = (over: Partial<DraftSwapRule> = {}): DraftSwapRule => ({
  id: 'ab', holderTeamId: 'B', pickIds: ['A', 'B'], preference: 'MOST_FAVORABLE', priority: 1,
  protection: { pickId: 'A', protection: { kind: 'TOP_N', n: 1 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL }, ...over,
});
const run = (swaps: DraftSwapRule[], order = teams) => resolveDraft(2027, order, [], picks, { swaps });

describe('U15 protected exchange: protected -> no exchange (explicit branch with receipt)', () => {
  it('inside the protection the swap does not occur, each team keeps its own pick, and a receipt is written', () => {
    const before = JSON.stringify(picks);
    const r = run([protectedRule()]);
    expect(r.selections.map((s) => s.ownerId)).toEqual(['A', 'B', 'C', 'D']);
    expect(r.swapResolutions).toEqual([{ ruleId: 'ab', exercised: false, receivedPickId: 'B', returnedPickId: 'B', outcome: 'PROTECTED_NO_EXCHANGE', protectedPickId: 'A', sourceRef: FICTIONAL }]);
    expect(r.unresolved).toEqual([]);
    expect(JSON.stringify(picks)).toBe(before);
  });

  it('outside the protection (threshold N+1) the exchange is evaluated normally and the receipt says so', () => {
    const r = run([protectedRule()], ['B', 'A', 'C', 'D']);
    // A is #2 (not top-1 protected): B already holds the better pick #1, so the exchange is declined on merit.
    expect(r.swapResolutions[0]).toMatchObject({ exercised: false, outcome: 'PROTECTION_NOT_TRIGGERED', protectedPickId: 'A' });
    const worst = run([protectedRule({ preference: 'LEAST_FAVORABLE' })], ['B', 'A', 'C', 'D']);
    expect(worst.selections.find((s) => s.pickId === 'A')!.ownerId).toBe('B');
    expect(worst.swapResolutions[0]).toMatchObject({ exercised: true, receivedPickId: 'A', returnedPickId: 'B', outcome: 'PROTECTION_NOT_TRIGGERED' });
  });

  it('exact threshold: TOP_N 2 protects #2 but not #3', () => {
    const top2 = protectedRule({ protection: { pickId: 'A', protection: { kind: 'TOP_N', n: 2 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL }, preference: 'LEAST_FAVORABLE' });
    expect(run([top2], ['C', 'A', 'B', 'D']).swapResolutions[0]!.outcome).toBe('PROTECTED_NO_EXCHANGE');
    expect(run([top2], ['C', 'B', 'A', 'D']).swapResolutions[0]!.outcome).toBe('PROTECTION_NOT_TRIGGERED');
  });

  it('a later overlapping exchange sees the ownership left by the protected branch', () => {
    const second: DraftSwapRule = { id: 'ca', holderTeamId: 'C', pickIds: ['A', 'C'], preference: 'MOST_FAVORABLE', priority: 2 };
    const r = run([second, protectedRule()]);
    // Protected: A keeps #1; then C swaps into it.
    expect(r.selections.map((s) => s.ownerId)).toEqual(['C', 'B', 'A', 'D']);
    expect(r.swapResolutions.map((e) => e.ruleId)).toEqual(['ab', 'ca']);
  });

  it('refuses any other form, unsourced terms, or a protected pick outside the pool (whole component unresolved)', () => {
    const bad = (protection: unknown) => run([protectedRule({ protection: protection as NonNullable<DraftSwapRule['protection']> })]);
    for (const protection of [
      { pickId: 'A', protection: { kind: 'TOP_N', n: 1 }, outcome: 'RETURN_ASSET', sourceRef: FICTIONAL },
      { pickId: 'A', protection: { kind: 'TOP_N', n: 1 }, outcome: 'NO_EXCHANGE', sourceRef: '' },
      { pickId: 'A', protection: { kind: 'TOP_N', n: 1 }, outcome: 'NO_EXCHANGE' },
      { pickId: 'C', protection: { kind: 'TOP_N', n: 1 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL },
      { pickId: 'A', protection: { kind: 'TOP_N', n: 31 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL },
    ]) {
      const r = bad(protection);
      expect(r.swapResolutions).toEqual([]);
      expect(r.unresolved[0]!.reason).toMatch(/protected exchange/i);
      expect(r.selections.map((s) => s.ownerId)).toEqual(['A', 'B', 'C', 'D']);
    }
  });

  it('frozen members are still refused before any protected branch is taken', () => {
    const frozen = picks.map((p) => (p.id === 'A' ? { ...p, frozen: true } : p));
    const r = resolveDraft(2027, teams, [], frozen, { swaps: [protectedRule()] });
    expect(r.unresolved[0]!.reason).toMatch(/Frozen/);
  });
});

describe('U15 protected exchange in the Stepien projection', () => {
  const own = (team: string, year: number, owner = team): DraftPick => ({ id: `${team}-${year}`, draftYear: year, round: 1, originalOwnerId: team, currentOwnerId: owner });
  const base = () => Array.from({ length: 7 }, (_, i) => own('A', 2027 + i));
  const swap = (over: Partial<DraftSwapRule> = {}): DraftSwapRule => ({
    id: 's', holderTeamId: 'A', pickIds: ['A-2028', 'B-2028'], preference: 'MOST_FAVORABLE', priority: 1,
    protection: { pickId: 'B-2028', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL }, ...over,
  });
  it('both branches preserve each team\'s first count, so a sourced protected exchange projects without violations', () => {
    expect(projectStepien([...base(), own('B', 2028)], 2027, ['A'], [swap()])).toEqual({ violations: [], unavailable: null });
    // Count preservation is real: A trading away its 2029 first still shows the 2028 first in BOTH branches, so only 2029-2030 matters.
    const gap = [...base(), own('B', 2028)].map((p) => (p.id === 'A-2029' || p.id === 'A-2030' ? { ...p, currentOwnerId: 'C' } : p));
    expect(projectStepien(gap, 2027, ['A'], [swap()]).violations).toEqual([{ teamId: 'A', years: [2029, 2030] }]);
  });
  it('unsupported or unsourced protected terms stay unavailable', () => {
    const picks = [...base(), own('B', 2028)];
    expect(projectStepien(picks, 2027, ['A'], [swap({ protection: { pickId: 'B-2028', protection: { kind: 'TOP_N', n: 4 }, outcome: 'RETURN_ASSET' as never, sourceRef: FICTIONAL } })]).unavailable).toMatch(/protected exchange/i);
    expect(projectStepien(picks, 2027, ['A'], [swap({ protection: { pickId: 'B-2028', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef: ' ' } })]).unavailable).toMatch(/protected exchange/i);
    expect(projectStepien(picks, 2027, ['A'], [swap({ protection: { pickId: 'Z', protection: { kind: 'TOP_N', n: 4 }, outcome: 'NO_EXCHANGE', sourceRef: FICTIONAL } })]).unavailable).toMatch(/protected exchange/i);
  });
});
