import { describe, expect, it } from 'vitest';
import type { draftPick, pickProtection, swapRight, capHold } from '@nba/schema';
import type { PickSource } from '../save/pickSource.js';
import { pickToRows } from '../save/picks.js';
import {
  CONDITIONAL_CLAIM, classifyConditionalClaim, assignmentReceipt, type ClaimRows, type PickAssignmentReceipt,
} from './pickAssignments.js';

/**
 * Pure classifier for the Task 2E slice: one existing single-year TOP_N + explicit EXTINGUISH first-round
 * entitlement. All evidence below is labelled synthetic test evidence; it is not a real League transaction.
 */
type PickRow = typeof draftPick.$inferSelect;
type ProtectionRow = typeof pickProtection.$inferSelect;
const SYNTHETIC = 'Synthetic test evidence (fictional fixture, not a real League transaction)';

function claimRecord(over: Record<string, unknown> = {}) {
  return { id: '2028-R1-T00', draftYear: 2028, round: 1 as const, originalOwnerId: 'T00', currentOwnerId: 'T01',
    protection: { kind: 'TOP_N' as const, n: 4 }, ifProtected: { kind: 'EXTINGUISH' as const },
    conditionText: 'T00 2028 first owed to T01, top-4 protected; if protected the obligation is extinguished.', source: SYNTHETIC, ...over };
}
function source(records = [claimRecord()], conditions: PickSource['conditions'] = []): PickSource {
  return { version: 1, season: 2026, asOf: '2026-10-01', records: records as PickSource['records'], conditions };
}
function rowsFor(record = claimRecord(), pickOver: Partial<PickRow> = {}): ClaimRows {
  const { pick, protections } = pickToRows(record as Parameters<typeof pickToRows>[0]);
  const row: PickRow = { frozenTriggerSeason: null, resolvedPickNumber: null, conveyed: null, resolvedPlayerId: null, chainParentId: null, dataQuality: null,
    ...pick, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false, ...pickOver } as PickRow;
  return { pick: row, protections: protections as ProtectionRow[], tupleRows: [row], swaps: [], capHolds: [], transfers: [] };
}
const ctx = (over: Partial<Parameters<typeof classifyConditionalClaim>[1]> = {}) => ({ source: source(), nextDraftYear: 2027, leagueSize: 30, ...over });
const codes = (r: ReturnType<typeof classifyConditionalClaim>) => (r.ok ? [] : r.blockers.map(b => b.code));

describe('Task 2E conditional claim classifier', () => {
  it('returns a canonical snapshot for an evidenced TOP_N + explicit EXTINGUISH creditor entitlement', () => {
    const rows = rowsFor();
    const before = structuredClone(rows);
    const r = classifyConditionalClaim(rows, ctx());
    expect(r).toMatchObject({ ok: true, claim: { pickId: '2028-R1-T00', debtorTeamId: 'T00', creditorTeamId: 'T01', draftYear: 2028, round: 1,
      condition: { kind: 'TOP_N', n: 4 }, fallback: 'EXTINGUISH', sourceRecordId: '2028-R1-T00', sequence: 0, authority: 'IMPORTED_SOURCE' } });
    if (!r.ok) throw new Error('unreachable');
    expect(r.claim.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(r.claim.termsDigest).toMatch(/^[a-f0-9]{64}$/);
    // Deterministic and pure: same input, same digests, input untouched.
    expect(classifyConditionalClaim(rowsFor(), ctx())).toEqual(r);
    expect(rows).toEqual(before);
    expect(CONDITIONAL_CLAIM).toBe('CONDITIONAL_CLAIM');
  });

  it.each([
    ['rollover fallback', claimRecord({ ifProtected: { kind: 'ROLLOVER', protection: { kind: 'TOP_N', n: 4 } } })],
    ['seconds conversion', claimRecord({ ifProtected: { kind: 'CONVERT_TO_SECONDS', draftYears: [2029] } })],
    ['unspecified fallback', claimRecord({ ifProtected: undefined })],
    ['lottery protection', claimRecord({ protection: { kind: 'LOTTERY' } })],
    ['range protection', claimRecord({ protection: { kind: 'RANGE', min: 1, max: 4 } })],
    ['trivial top-0 threshold', claimRecord({ protection: { kind: 'TOP_N', n: 0 } })],
    ['threshold equal to league size', claimRecord({ protection: { kind: 'TOP_N', n: 30 } })],
    ['unprotected owed pick', claimRecord({ protection: undefined, ifProtected: undefined })],
  ])('refuses %s as an unsupported assignment form', (_label, record) => {
    const r = classifyConditionalClaim(rowsFor(record), ctx({ source: source([record]) }));
    expect(codes(r)).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
  });

  it('refuses a round-2 asset, a self-owned pick and a year outside the seven-draft window', () => {
    const second = claimRecord({ id: '2028-R2-T00', round: 2 });
    expect(codes(classifyConditionalClaim(rowsFor(second), ctx({ source: source([second]) })))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    const own = claimRecord({ currentOwnerId: 'T00' });
    expect(codes(classifyConditionalClaim(rowsFor(own), ctx({ source: source([own]) })))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    expect(codes(classifyConditionalClaim(rowsFor(), ctx({ nextDraftYear: 2029 })))).toContain('PICK_UNAVAILABLE');
    expect(codes(classifyConditionalClaim(rowsFor(), ctx({ nextDraftYear: 2021 })))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
  });

  it.each([
    ['frozen trigger', { frozenTriggerSeason: 2027 }],
    ['permanent freeze', { frozenPermanent: true }],
    ['move-to-end penalty', { penaltyMoveToEnd: true }],
    ['rollover chain parent', { chainParentId: '2027-R1-T00' }],
  ])('refuses the %s flag', (_label, over) => {
    expect(codes(classifyConditionalClaim(rowsFor(claimRecord(), over as Partial<PickRow>), ctx()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
  });

  it.each([
    ['selected', { resolvedPlayerId: 'drafted' }],
    ['finalized conveyance', { conveyed: true }],
    ['positioned draft result', { resolvedPickNumber: 3 }],
    ['extinguished', { extinguished: true }],
  ])('refuses a %s pick as unavailable', (_label, over) => {
    expect(codes(classifyConditionalClaim(rowsFor(claimRecord(), over as Partial<PickRow>), ctx()))).toContain('PICK_UNAVAILABLE');
  });

  it('refuses extra ladder rows, swap pool membership, overlapping tuples and unsigned-rookie holds', () => {
    const ladder = rowsFor();
    ladder.protections = [...ladder.protections, { ...ladder.protections[0]!, id: '2028-R1-T00#1', seq: 1, year: 2029 }];
    expect(codes(classifyConditionalClaim(ladder, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    const pool = rowsFor();
    pool.swaps = [{ id: 'swap', holderTeamId: 'T05', counterpartyTeamId: 'T00', draftYear: 2028, round: 1, kind: 'FAVORABLE', pool: ['2028-R1-T00', '2028-R1-T05'], exercised: null } as typeof swapRight.$inferSelect];
    expect(codes(classifyConditionalClaim(pool, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    const overlap = rowsFor();
    overlap.tupleRows = [...overlap.tupleRows, { ...overlap.pick, id: '2028-R1-T00-dup', currentOwnerId: 'T09' }];
    expect(codes(classifyConditionalClaim(overlap, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    const hold = rowsFor();
    hold.capHolds = [{ id: 'hold', teamId: 'T01', playerId: null, pickId: '2028-R1-T00', amount: 1, season: 2027, renounced: false } as typeof capHold.$inferSelect];
    expect(codes(classifyConditionalClaim(hold, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
  });

  it('keeps a stored source condition touching the pick refused even though the simple protection is valid', () => {
    for (const note of [
      { kind: 'CONDITION' as const, draftYear: 2028, round: 1 as const, originalOwnerId: 'T00', involvedTeamIds: ['T00', 'T01'], conditionText: 'Unmodelled clause', source: SYNTHETIC },
      { kind: 'POOL' as const, draftYear: 2028, round: 1 as const, originalOwnerId: 'T07', involvedTeamIds: ['T00'], conditionText: 'Unmodelled pool', source: SYNTHETIC },
      { kind: 'FALLBACK' as const, draftYear: 2028, round: 1 as const, originalOwnerId: 'T07', modelledPickId: '2028-R1-T00', involvedTeamIds: [], conditionText: 'Unmodelled fallback', source: SYNTHETIC },
      { kind: 'SWAP' as const, draftYear: 2028, round: 1 as const, originalOwnerId: 'T07', currentOwnerId: 'T00', involvedTeamIds: [], conditionText: 'Unmodelled swap', source: SYNTHETIC },
    ]) {
      expect(codes(classifyConditionalClaim(rowsFor(), ctx({ source: source([claimRecord()], [note]) }))), note.kind).toContain('CONDITIONAL_ASSIGNMENT_UNSUPPORTED');
    }
  });

  it('refuses absent source, absent source record and source/row term mismatches as authority gaps', () => {
    expect(codes(classifyConditionalClaim(rowsFor(), ctx({ source: null })))).toContain('PICK_SOURCE_REQUIRED');
    expect(codes(classifyConditionalClaim(rowsFor(), ctx({ source: source([]) })))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    for (const record of [claimRecord({ protection: { kind: 'TOP_N', n: 5 } }), claimRecord({ originalOwnerId: 'T03' }),
      claimRecord({ draftYear: 2029 }), claimRecord({ ifProtected: undefined })]) {
      expect(codes(classifyConditionalClaim(rowsFor(), ctx({ source: source([record]) })))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    }
  });

  describe('receipt chain authority', () => {
    const first = (): PickAssignmentReceipt => {
      const r = classifyConditionalClaim(rowsFor(), ctx());
      if (!r.ok) throw new Error('unreachable');
      return assignmentReceipt(r.claim, { from: 'T01', to: 'T02' }, 'a'.repeat(64));
    };
    it('refuses a current creditor that differs from the imported holder without a receipt', () => {
      const rows = rowsFor(claimRecord(), { currentOwnerId: 'T02' });
      expect(codes(classifyConditionalClaim(rows, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    });
    it('accepts an exact receipted chain, ordered by its own sequence and not by array order', () => {
      const r0 = first();
      const rows = rowsFor(claimRecord(), { currentOwnerId: 'T02' });
      rows.transfers = [{ tradeId: 'trade-1', fromTeamId: 'T01', toTeamId: 'T02', receipt: r0 }];
      const r = classifyConditionalClaim(rows, ctx());
      expect(r).toMatchObject({ ok: true, claim: { creditorTeamId: 'T02', sequence: 1, authority: 'ASSIGNMENT_RECEIPTS' } });
      if (!r.ok) throw new Error('unreachable');
      const r1 = assignmentReceipt(r.claim, { from: 'T02', to: 'T01' }, 'b'.repeat(64));
      expect(r1).toMatchObject({ sequence: 1, previousCreditorId: 'T02', newCreditorId: 'T01' });
      const back = rowsFor(claimRecord(), { currentOwnerId: 'T01' });
      back.transfers = [{ tradeId: 'trade-2', fromTeamId: 'T02', toTeamId: 'T01', receipt: r1 }, { tradeId: 'trade-1', fromTeamId: 'T01', toTeamId: 'T02', receipt: r0 }];
      expect(classifyConditionalClaim(back, ctx())).toMatchObject({ ok: true, claim: { creditorTeamId: 'T01', sequence: 2 } });
    });
    it('refuses unreceipted moves, duplicate sequences, broken links and receipts for other terms', () => {
      const r0 = first();
      const moved = rowsFor(claimRecord(), { currentOwnerId: 'T02' });
      moved.transfers = [{ tradeId: 'trade-x', fromTeamId: 'T01', toTeamId: 'T02', receipt: null }];
      expect(codes(classifyConditionalClaim(moved, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
      const duplicate = rowsFor(claimRecord(), { currentOwnerId: 'T02' });
      duplicate.transfers = [{ tradeId: 't1', fromTeamId: 'T01', toTeamId: 'T02', receipt: r0 }, { tradeId: 't2', fromTeamId: 'T01', toTeamId: 'T02', receipt: r0 }];
      expect(codes(classifyConditionalClaim(duplicate, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
      const broken = rowsFor(claimRecord(), { currentOwnerId: 'T03' });
      // The executed trade asset went to T03 but its receipt names T02: the link is broken.
      broken.transfers = [{ tradeId: 't1', fromTeamId: 'T01', toTeamId: 'T03', receipt: r0 }];
      expect(codes(classifyConditionalClaim(broken, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
      const gap = rowsFor(claimRecord(), { currentOwnerId: 'T03' });
      gap.transfers = [{ tradeId: 't2', fromTeamId: 'T02', toTeamId: 'T03', receipt: { ...r0, sequence: 1, previousCreditorId: 'T02', newCreditorId: 'T03' } }];
      // Sequence 1 without sequence 0: the chain has a missing link.
      expect(codes(classifyConditionalClaim(gap, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
      const otherTerms = rowsFor(claimRecord(), { currentOwnerId: 'T02' });
      otherTerms.transfers = [{ tradeId: 't1', fromTeamId: 'T01', toTeamId: 'T02', receipt: { ...r0, termsDigest: 'f'.repeat(64) } }];
      expect(codes(classifyConditionalClaim(otherTerms, ctx()))).toContain('CONDITIONAL_ASSIGNMENT_AUTHORITY');
    });
  });
});
