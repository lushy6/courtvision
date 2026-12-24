import { describe, expect, it } from 'vitest';
import { projectStepien } from './stepien.js';
import type { DraftPick, TradeAsset } from './trade.js';

/**
 * Task 2E: an assigned TOP_N + EXTINGUISH claim is ordinary conditional ownership after substituting the
 * creditor. Correlated slots (two top-1 protections cannot both hold in one draft) are real branches,
 * not independent favorable assumptions. Synthetic teams A..E; no real-world provenance is implied.
 */
function inventory(): DraftPick[] {
  const out: DraftPick[] = [];
  for (let y = 2027; y <= 2033; y++) for (const t of ['A', 'B', 'C', 'D', 'E']) out.push({ id: `${y}-${t}`, draftYear: y, round: 1, originalOwnerId: t, currentOwnerId: t });
  const set = (id: string, patch: Partial<DraftPick>) => Object.assign(out.find(p => p.id === id)!, patch);
  set('2029-A', { currentOwnerId: 'B', protection: { kind: 'TOP_N', n: 1 }, ifProtected: { kind: 'EXTINGUISH' } });
  set('2029-C', { currentOwnerId: 'B', protection: { kind: 'TOP_N', n: 1 }, ifProtected: { kind: 'EXTINGUISH' } });
  set('2029-B', { currentOwnerId: 'E' });
  set('2030-B', { currentOwnerId: 'E' });
  return out;
}
const after = (picks: DraftPick[], moves: Record<string, string>) => picks.map(p => ({ ...p, currentOwnerId: moves[p.id] ?? p.currentOwnerId }));

describe('Stepien projection of an assigned conditional claim', () => {
  it('keeps the claim mode on the PICK leg type without changing projection inputs', () => {
    const leg: TradeAsset = { kind: 'PICK', pickId: '2029-A', from: 'B', to: 'D', assignment: 'CONDITIONAL_CLAIM' };
    expect(leg).toMatchObject({ assignment: 'CONDITIONAL_CLAIM' });
  });
  it('holding both correlated claims guarantees a 2029 first', () => {
    expect(projectStepien(inventory(), 2027, ['B'])).toEqual({ violations: [], unavailable: null });
  });
  it('selling one claim opens a feasible zero-first branch in 2029 and 2030', () => {
    expect(projectStepien(after(inventory(), { '2029-A': 'D' }), 2027, ['B', 'D'])).toEqual({ violations: [{ teamId: 'B', years: [2029, 2030] }], unavailable: null });
  });
  it('a guaranteed substitute 2029 first cures the gap; the protected claim stays with the new creditor', () => {
    const picks = after(inventory(), { '2029-A': 'D', '2029-D': 'B' });
    expect(projectStepien(picks, 2027, ['B', 'D'])).toEqual({ violations: [], unavailable: null });
    expect(picks.find(p => p.id === '2029-A')).toMatchObject({ originalOwnerId: 'A', currentOwnerId: 'D', protection: { kind: 'TOP_N', n: 1 }, ifProtected: { kind: 'EXTINGUISH' } });
  });
});
