import { describe, expect, it } from 'vitest';
import { isProtected, resolveDraft } from './picks.js';
import type { DraftPick } from './trade.js';

const TEAMS = Array.from({ length: 30 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
const pick = (p: Partial<DraftPick> & Pick<DraftPick, 'id' | 'originalOwnerId' | 'currentOwnerId'>): DraftPick => ({
  draftYear: 2027,
  round: 1,
  ...p,
});

describe('isProtected', () => {
  it('TOP_N, LOTTERY and RANGE', () => {
    expect(isProtected({ kind: 'TOP_N', n: 4 }, 4)).toBe(true);
    expect(isProtected({ kind: 'TOP_N', n: 4 }, 5)).toBe(false);
    expect(isProtected({ kind: 'LOTTERY' }, 14)).toBe(true);
    expect(isProtected({ kind: 'LOTTERY' }, 15)).toBe(false);
    expect(isProtected({ kind: 'RANGE', min: 15, max: 30 }, 22)).toBe(true);
    expect(isProtected({ kind: 'RANGE', min: 15, max: 30 }, 3)).toBe(false);
    expect(isProtected(undefined, 1)).toBe(false);
  });
});

describe('resolveDraft', () => {
  it('untraded slots belong to their original owner; overall numbers run 1–60', () => {
    const r = resolveDraft(2027, TEAMS, TEAMS, []);
    expect(r.selections).toHaveLength(60);
    expect(r.selections[0]).toMatchObject({ round: 1, slot: 1, overall: 1, ownerId: 'T01' });
    expect(r.selections[30]).toMatchObject({ round: 2, slot: 1, overall: 31, ownerId: 'T01' });
    expect(r.resolutions).toEqual([]);
  });

  it('an unprotected traded pick conveys', () => {
    const r = resolveDraft(2027, TEAMS, TEAMS, [pick({ id: 'p1', originalOwnerId: 'T05', currentOwnerId: 'T20' })]);
    expect(r.selections[4]).toMatchObject({ ownerId: 'T20', pickId: 'p1' });
    expect(r.resolutions).toEqual([{ pickId: 'p1', outcome: 'CONVEYED', slot: 5, toTeamId: 'T20' }]);
    expect(r.consumed).toEqual(['p1']);
  });

  it('a top-4 protected pick landing at #3 stays and rolls over with lighter protection', () => {
    const order = ['T01', 'T02', 'T05', ...TEAMS.filter((t) => !['T01', 'T02', 'T05'].includes(t))];
    const p = pick({
      id: 'p1',
      originalOwnerId: 'T05',
      currentOwnerId: 'T20',
      protection: { kind: 'TOP_N', n: 4 },
      ifProtected: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 1 }, then: { kind: 'CONVERT_TO_SECONDS', draftYears: [2029, 2030] } },
    });
    const r = resolveDraft(2027, order, TEAMS, [p]);
    expect(r.selections[2]).toMatchObject({ slot: 3, ownerId: 'T05' });
    expect(r.resolutions[0]).toMatchObject({ outcome: 'PROTECTED', slot: 3 });
    expect(r.created).toEqual([
      {
        id: 'p1>2028',
        draftYear: 2028,
        round: 1,
        originalOwnerId: 'T05',
        currentOwnerId: 'T20',
        protection: { kind: 'TOP_N', n: 1 },
        ifProtected: { kind: 'CONVERT_TO_SECONDS', draftYears: [2029, 2030] },
      },
    ]);
  });

  it('the rolled pick resolves the following year with its own protection', () => {
    const rolled: DraftPick = {
      id: 'p1>2028',
      draftYear: 2028,
      round: 1,
      originalOwnerId: 'T05',
      currentOwnerId: 'T20',
      protection: { kind: 'TOP_N', n: 1 },
      ifProtected: { kind: 'CONVERT_TO_SECONDS', draftYears: [2029, 2030] },
    };
    const order = ['T05', ...TEAMS.filter((t) => t !== 'T05')];
    const own2030: DraftPick = { id: 's30', draftYear: 2030, round: 2, originalOwnerId: 'T05', currentOwnerId: 'T05' };
    const r = resolveDraft(2028, order, TEAMS, [rolled, own2030]);
    expect(r.selections[0]).toMatchObject({ ownerId: 'T05' });
    // 2029 has no record (still implicitly T05's); 2030 has one.
    expect(r.transfers).toEqual([
      { pickId: '2029-R2-T05', fromTeamId: 'T05', toTeamId: 'T20' },
      { pickId: 's30', fromTeamId: 'T05', toTeamId: 'T20' },
    ]);
    expect(r.warnings).toEqual([]);
  });

  it('conversion warns when the 2nd-rounder is already gone', () => {
    const p = pick({
      id: 'p1',
      originalOwnerId: 'T01',
      currentOwnerId: 'T20',
      protection: { kind: 'LOTTERY' },
      ifProtected: { kind: 'CONVERT_TO_SECONDS', draftYears: [2028] },
    });
    const gone: DraftPick = { id: 's28', draftYear: 2028, round: 2, originalOwnerId: 'T01', currentOwnerId: 'T09' };
    const r = resolveDraft(2027, TEAMS, TEAMS, [p, gone]);
    expect(r.transfers).toEqual([]);
    expect(r.warnings[0]).toMatch(/no longer owns/);
  });

  it('a protection outside the range conveys; no fallback means extinguished', () => {
    const p = pick({ id: 'p1', originalOwnerId: 'T03', currentOwnerId: 'T20', protection: { kind: 'TOP_N', n: 2 } });
    expect(resolveDraft(2027, TEAMS, TEAMS, [p]).selections[2]!.ownerId).toBe('T20');
    const q = pick({ id: 'q1', originalOwnerId: 'T25', currentOwnerId: 'T02', round: 2, protection: { kind: 'RANGE', min: 21, max: 30 } });
    const r = resolveDraft(2027, TEAMS, TEAMS, [q]);
    expect(r.selections[30 + 24]!.ownerId).toBe('T25');
    expect(r.resolutions[0]).toMatchObject({ outcome: 'PROTECTED', fallback: { kind: 'EXTINGUISH' } });
    expect(r.created).toEqual([]);
  });

  it("a rolled-over pick outranks the owner's own record for that year", () => {
    const own: DraftPick = { id: 'own28', draftYear: 2028, round: 1, originalOwnerId: 'T05', currentOwnerId: 'T05' };
    const rolled: DraftPick = { id: 'p1>2028', draftYear: 2028, round: 1, originalOwnerId: 'T05', currentOwnerId: 'T20' };
    const r = resolveDraft(2028, TEAMS, TEAMS, [own, rolled]);
    expect(r.selections[4]).toMatchObject({ ownerId: 'T20', pickId: 'p1>2028' });
    expect(r.consumed).toEqual(expect.arrayContaining(['own28', 'p1>2028']));
    expect(r.warnings).toEqual([]);
  });

  it('rejects an order listing a team twice', () => {
    expect(() => resolveDraft(2027, [...TEAMS.slice(0, 29), 'T01'], TEAMS, [])).toThrow(RangeError);
  });

  it('exchanges a favorable pick from an explicit pool', () => {
    const assets = ['T01', 'T02', 'T03'].map((id) => pick({ id, originalOwnerId: id, currentOwnerId: id }));
    const result = resolveDraft(2027, TEAMS, TEAMS, assets, { swaps: [{ id: 'pool', holderTeamId: 'T03', pickIds: assets.map((p) => p.id), preference: 'MOST_FAVORABLE', priority: 1 }] });
    expect(result.selections[0]?.ownerId).toBe('T03');
    expect(result.selections[2]?.ownerId).toBe('T01');
  });
  it('moves an explicitly penalized first to #30', () => {
    const result = resolveDraft(2027, TEAMS, TEAMS, [], { movedToEndOriginalTeamIds: ['T05'] });
    expect(result.selections.filter((s) => s.round === 1).at(-1)).toMatchObject({ originalOwnerId: 'T05', ownerId: 'T05', slot: 30 });
    expect(new Set(result.selections.filter((s) => s.round === 1).map((s) => s.slot)).size).toBe(30);
  });
});
