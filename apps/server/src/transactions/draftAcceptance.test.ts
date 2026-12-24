import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { Trade } from '@nba/cba';
import { draftPick, saveMeta, season, trade, transactionLedger, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from './acceptanceFixture.js';
import { commitTrade, validateTradeProposal } from './tradeService.js';
import { registerTradeRoutes } from './routes.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
/** Numbered synthetic draft slots, not a claim about a real League draft result. */
function fixture() {
  const s = acceptanceFixture(); saves.push(s);
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2027-06-24', settings: { ...meta.settings, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', records: [], conditions: [] } } }).run();
  s.db.update(season).set({ phase: 'DRAFT' }).run();
  for (const year of [2027, 2028, 2029, 2030, 2031, 2032, 2033, 2034]) for (const id of ['A', 'B', 'C']) for (const round of [1, 2]) s.db.insert(draftPick).values({
    id: `${year}-${round}-${id}`, draftYear: year, round, originalOwnerId: id, currentOwnerId: id,
    resolvedPickNumber: year === 2027 ? id === 'A' ? 1 : id === 'B' ? 30 : 15 : null,
    frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false,
  }).run();
  return s;
}

describe('current-draft picks through real CPU acceptance (no mocks)', () => {
  it('accepts a legal numbered-pick upgrade, commits through HTTP and replays once', async () => {
    const s = fixture(), app = Fastify(); registerTradeRoutes(app, s);
    const proposal: Trade = { teams: ['A', 'B'], assets: [
      { kind: 'PICK', pickId: '2027-1-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2027-1-B', from: 'B', to: 'A' },
      { kind: 'PICK', pickId: '2034-2-A', from: 'A', to: 'B' }, // Preserve the existing seventh-future-draft availability.
    ] };
    try {
      const preview = validateTradeProposal(s, proposal);
      expect(preview.validation.violations).toEqual([]);
      expect(preview.blockers).toEqual([]);
      expect(preview.acceptance).toMatchObject({ accepted: true, reasons: [{ code: 'AI_ACCEPTED' }] });
      const command = { proposal, expectedVersion: preview.version, idempotencyKey: 'draft-accepted' };
      const result = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command });
      expect(result.statusCode).toBe(200); expect(result.json().applied).toBe(true);
      expect((await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command })).json().applied).toBe(false);
      expect(s.db.select().from(draftPick).all().find(p => p.id === '2027-1-A')).toMatchObject({ currentOwnerId: 'B', originalOwnerId: 'A', resolvedPickNumber: 1, resolvedPlayerId: null });
      expect(s.db.select().from(trade).all()).toHaveLength(1);
      expect(s.db.select().from(transactionLedger).all()).toHaveLength(2);
    } finally { await app.close(); }
  });

  it('rejects a CBA-legal token offer for a numbered first without changing ownership or execution history', () => {
    const s = fixture();
    const proposal: Trade = { teams: ['A', 'B'], assets: [
      { kind: 'PICK', pickId: '2027-2-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2027-1-B', from: 'B', to: 'A' },
    ] };
    const before = s.db.select().from(draftPick).all();
    const preview = validateTradeProposal(s, proposal);
    expect(preview.validation.violations).toEqual([]);
    expect(preview.acceptance).toMatchObject({ accepted: false });
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'COUNTERPARTY_REJECTED' }));
    expect(() => commitTrade(s, { proposal, expectedVersion: preview.version, idempotencyKey: 'draft-rejected' })).toThrowError(expect.objectContaining({ code: 'TRADE_REJECTED' }));
    expect(s.db.select().from(draftPick).all()).toEqual(before);
    expect(s.db.select().from(trade).all()).toHaveLength(0);
    expect(s.db.select().from(transactionLedger).all()).toHaveLength(0);
  });
  it('blocks an AI-accepted trade that loses the unselected current and next first, without any writes', () => {
    const s = fixture();
    const proposal: Trade = { teams: ['A', 'B'], assets: [
      { kind: 'PICK', pickId: '2027-1-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2028-1-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2027-2-B', from: 'B', to: 'A' },
    ] };
    const before = s.sqlite.serialize();
    const preview = validateTradeProposal(s, proposal);
    expect(preview.validation.violations).toEqual([]); // Existing future-only projection remains intact.
    expect(preview.acceptance).toMatchObject({ accepted: true });
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'DRAFT_STEPIEN_AUTHORITY_UNVERIFIED' }));
    expect(preview.committable).toBe(false);
    expect(() => commitTrade(s, { proposal, expectedVersion: preview.version, idempotencyKey: 'uncertain-draft' })).toThrowError(expect.objectContaining({ code: 'TRADE_REJECTED', blockers: expect.arrayContaining([expect.objectContaining({ code: 'DRAFT_STEPIEN_AUTHORITY_UNVERIFIED' })]) }));
    expect(s.sqlite.serialize()).toEqual(before);
  });

  it('clears the uncertainty with an acquired replacement first accepted by every CPU participant', () => {
    const s = fixture();
    const proposal: Trade = { teams: ['A', 'B', 'C'], assets: [
      { kind: 'PICK', pickId: '2027-1-A', from: 'A', to: 'C' },
      { kind: 'PICK', pickId: '2027-1-C', from: 'C', to: 'A' },
      { kind: 'PICK', pickId: '2028-1-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2027-2-B', from: 'B', to: 'A' },
    ] };
    const preview = validateTradeProposal(s, proposal);
    expect(preview.validation.violations).toEqual([]); expect(preview.blockers).toEqual([]);
    expect(preview.acceptances).toHaveLength(2); expect(preview.acceptances!.every(a => a.accepted)).toBe(true);
    expect(commitTrade(s, { proposal, expectedVersion: preview.version, idempotencyKey: 'replacement-first' }).applied).toBe(true);
    expect(s.db.select().from(draftPick).all().find(p => p.id === '2027-1-C')).toMatchObject({ currentOwnerId: 'A', resolvedPlayerId: null });
  });

  it.each(['DRAFT', 'PRE_FREE_AGENCY'] as const)('keeps ordinary future-first trades on the existing horizon in %s', phase => {
    const s = fixture(); s.db.update(season).set({ phase }).run();
    const proposal: Trade = { teams: ['A', 'B'], assets: [
      { kind: 'PICK', pickId: '2028-1-A', from: 'A', to: 'B' },
      { kind: 'PICK', pickId: '2029-2-B', from: 'B', to: 'A' },
    ] };
    const preview = validateTradeProposal(s, proposal);
    expect(preview.blockers).toEqual([]); expect(preview.committable).toBe(true);
    expect(preview.acceptance).toMatchObject({ accepted: true });
  });

});
