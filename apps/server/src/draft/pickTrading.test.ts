import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trade } from '@nba/cba';
import { draftPick, leagueFinancials, saveMeta, season, trade, tradeAsset, transactionLedger, swapRight, openSaveDb, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { cleanup, fixture, financialsRowFor, track, USER } from './testFixture.js';
import { draftRoomView } from './room.js';
import { selectProspect, simulateDraft } from './select.js';
import { commitTrade, validateTradeProposal } from '../transactions/tradeService.js';
import { setOfferDelivery } from '../trades/offerDelivery.js';

// Like tradeService.test.ts, isolate ownership/transaction mechanics from CPU valuation.
// No CBA, trade executor, draft selection or draft simulation behavior is mocked.
vi.mock('../transactions/acceptance.js', async importOriginal => ({ ...(await importOriginal<typeof import('../transactions/acceptance.js')>()), counterpartyAcceptanceBlocker: () => null }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
function ready() {
  const s = fixture({ secondRound: 'published' });
  s.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', records: [], conditions: [] } } }).run();
  s.db.update(season).set({ phase: 'DRAFT' }).run();
  setOfferDelivery(s, { enabled: false });
  for (const year of [2028, 2029, 2030, 2031, 2032, 2033, 2034]) for (const teamId of [USER, 'T00', 'T01', 'T07']) for (const round of [1, 2]) s.db.insert(draftPick).values({ id: `${year}-${round}-${teamId}`, draftYear: year, round, originalOwnerId: teamId, currentOwnerId: teamId, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  return s;
}
function swap(outgoing: string, incoming: string, cpu: string): Trade {
  return { teams: [USER, cpu], assets: [{ kind: 'PICK', pickId: outgoing, from: USER, to: cpu }, { kind: 'PICK', pickId: incoming, from: cpu, to: USER }] };
}
function command(s: SaveHandle, proposal: Trade, key: string) {
  const preview = validateTradeProposal(s, proposal);
  expect(preview.blockers).toEqual([]); expect(preview.committable).toBe(true);
  return { proposal, expectedVersion: preview.version, idempotencyKey: key };
}
function contents(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}"`).all().map(row => JSON.stringify(row)).sort()]));
}
function startRound(s: SaveHandle, round: number) {
  while (draftRoomView(s).onClock!.round < round) {
    const room = draftRoomView(s);
    if (room.onClock!.isUser) selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
    else simulateDraft(s, 'round');
  }
}

describe('draft-night pick trades and draft resumption', () => {
  it.each([1, 2])('allows acquiring the on-clock round %i pick and selecting immediately', round => {
    const s = ready(); startRound(s, round);
    const before = draftRoomView(s);
    expect(before.onClock).toMatchObject({ pickId: `r${round}-T00`, teamId: 'T00', number: 1 });
    const cmd = command(s, swap(`r${round}-${USER}`, `r${round}-T00`, 'T00'), `acquire-${round}`);
    commitTrade(s, cmd);
    const room = draftRoomView(s);
    expect(room.available).toEqual(before.available);
    expect(room.onClock).toMatchObject({ pickId: `r${round}-T00`, teamId: USER, isUser: true, number: 1, round });
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, `r${round}-T00`)).get()).toMatchObject({ originalOwnerId: 'T00', currentOwnerId: USER, resolvedPlayerId: null, resolvedPickNumber: 1 });
    selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, `r${round}-T00`)).get()!.resolvedPlayerId).toBe(room.available[0]!.id);
    if (round === 2) {
      expect(simulateDraft(s, 'to-user')).toMatchObject({ made: 29, stoppedReason: 'COMPLETE' });
      expect(draftRoomView(s).status).toBe('COMPLETE');
    }
  });
  it.each([1, 2])('sells the on-clock round %i pick without selecting, rejects its former owner and stops at the acquired later pick', round => {
    const s = ready(); startRound(s, round); simulateDraft(s, 'to-user');
    const before = draftRoomView(s), sold = before.onClock!;
    const cmd = command(s, swap(sold.pickId, `r${round}-T07`, 'T07'), `sell-${round}`);
    commitTrade(s, cmd);
    const after = draftRoomView(s);
    expect(after.onClock).toMatchObject({ pickId: sold.pickId, teamId: 'T07', isUser: false, number: sold.number, overall: sold.overall });
    expect(after.available).toEqual(before.available);
    const unchanged = contents(s);
    expect(() => selectProspect(s, { pickId: sold.pickId, prospectId: before.available[0]!.id })).toThrowError(expect.objectContaining({ code: 'NOT_USER_PICK' }));
    expect(contents(s)).toBe(unchanged);
    let resumed = simulateDraft(s, 'to-user');
    // The conveyed first (#3) and the user's original first (#6) are independent.
    if (round === 1) {
      expect(draftRoomView(s).onClock!.pickId).toBe('r1-T05');
      const room = draftRoomView(s); selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
      resumed = simulateDraft(s, 'to-user');
    }
    expect(resumed.stoppedReason).toBe('USER_ON_CLOCK');
    expect(draftRoomView(s).onClock).toMatchObject({ pickId: `r${round}-T07`, teamId: USER, number: 8 });
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, sold.pickId)).get()!.resolvedPlayerId).not.toBeNull();
  });

  it.each([1, 2])('exchanges upcoming round %i picks while preserving the clock and stopping at the newly acquired pick', round => {
    const s = ready(); startRound(s, round);
    const before = draftRoomView(s);
    const cmd = command(s, swap(`r${round}-${USER}`, `r${round}-T01`, 'T01'), `upcoming-${round}`);
    const negotiating = contents(s);
    validateTradeProposal(s, cmd.proposal); // Reviewing/cancelling a preview is a pure read.
    expect(contents(s)).toBe(negotiating);
    commitTrade(s, cmd);
    expect(draftRoomView(s).onClock).toEqual(before.onClock);
    expect(draftRoomView(s).available).toEqual(before.available);
    expect(simulateDraft(s, 'to-user')).toMatchObject({ made: 1, stoppedReason: 'USER_ON_CLOCK' });
    const room = draftRoomView(s);
    expect(room.onClock).toMatchObject({ pickId: `r${round}-T01`, teamId: USER, number: 2 });
    selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
  });

  it('restores negotiation and completed three-team current/future packages with identical replay and stable lineage', () => {
    vi.useFakeTimers(); vi.setSystemTime('2027-06-20T12:00:00Z');
    const s = ready();
    const proposal: Trade = { teams: [USER, 'T00', 'T01'], assets: [
      { kind: 'PICK', pickId: 'r1-T05', from: USER, to: 'T00' },
      { kind: 'PICK', pickId: 'r1-T00', from: 'T00', to: 'T01' },
      { kind: 'PICK', pickId: 'r1-T01', from: 'T01', to: USER },
      { kind: 'PICK', pickId: '2028-2-T00', from: 'T00', to: USER },
    ] };
    const cmd = command(s, proposal, 'multi-draft');
    const negotiating = track(openSaveDb(s.sqlite.serialize()));
    expect(draftRoomView(negotiating)).toEqual(draftRoomView(s));
    commitTrade(s, cmd); commitTrade(negotiating, cmd);
    expect(draftRoomView(negotiating)).toEqual(draftRoomView(s));
    expect(negotiating.db.select().from(tradeAsset).all()).toEqual(s.db.select().from(tradeAsset).all());
    expect(negotiating.db.select().from(transactionLedger).all()).toEqual(s.db.select().from(transactionLedger).all());
    const restored = track(openSaveDb(s.sqlite.serialize()));
    const completed = contents(restored);
    expect(commitTrade(restored, cmd)).toMatchObject({ applied: false });
    expect(contents(restored)).toBe(completed);
    expect(restored.db.select().from(trade).all()).toHaveLength(1);
    expect(restored.db.select().from(transactionLedger).all().filter(row => row.type === 'TRADE')).toHaveLength(3);
    expect(draftRoomView(restored).onClock).toMatchObject({ pickId: 'r1-T00', teamId: 'T01', number: 1 });
    for (const id of ['r1-T00', 'r1-T01', 'r1-T05']) {
      const row = restored.db.select().from(draftPick).where(eq(draftPick.id, id)).get()!;
      expect(row).toMatchObject({ id, draftYear: 2027, round: 1, originalOwnerId: id.slice(3), resolvedPlayerId: null, resolvedPickNumber: Number(id.slice(4)) + 1 });
    }
    expect(simulateDraft(restored, 'to-user')).toMatchObject({ made: 1, stoppedReason: 'USER_ON_CLOCK' });
    expect(draftRoomView(restored).onClock!.pickId).toBe('r1-T01');
  });

  it('rolls back an on-clock exchange after ownership writes and before the final ledger row', () => {
    const s = ready(); simulateDraft(s, 'to-user');
    const cmd = command(s, swap('r1-T02', 'r1-T07', 'T07'), 'rollback-draft');
    s.sqlite.exec("CREATE TRIGGER reject_draft_trade BEFORE INSERT ON transaction_ledger WHEN NEW.type='TRADE' AND NEW.team_id='T07' BEGIN SELECT RAISE(ABORT,'injected draft trade failure'); END");
    const before = contents(s), room = draftRoomView(s);
    expect(() => commitTrade(s, cmd)).toThrow('injected draft trade failure');
    expect(contents(s)).toBe(before); expect(draftRoomView(s)).toEqual(room);
    s.sqlite.exec('DROP TRIGGER reject_draft_trade');
    commitTrade(s, cmd); expect(commitTrade(s, cmd).applied).toBe(false);
    expect(s.db.select().from(trade).all()).toHaveLength(1);
  });

  it('rejects a previously validated trade after selection wins the race without losing or duplicating a slot', () => {
    const s = ready(); simulateDraft(s, 'to-user');
    const cmd = command(s, swap('r1-T02', '2028-2-T00', 'T00'), 'selection-first');
    const room = draftRoomView(s);
    const chosen = selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
    const before = contents(s);
    expect(() => commitTrade(s, cmd)).toThrowError(expect.objectContaining({ code: 'STALE_TRADE' }));
    expect(contents(s)).toBe(before);
    expect(s.db.select().from(draftPick).all().filter(row => row.resolvedPlayerId === chosen.playerId)).toHaveLength(1);
    expect(validateTradeProposal(s, cmd.proposal).committable).toBe(false);
  });

  it('routes four teams across numbered current picks and future picks with one replayable ledger per team', () => {
    const s = ready();
    const proposal: Trade = { teams: [USER, 'T00', 'T01', 'T07'], assets: [
      { kind: 'PICK', pickId: 'r1-T05', from: USER, to: 'T00' },
      { kind: 'PICK', pickId: 'r1-T00', from: 'T00', to: 'T01' },
      { kind: 'PICK', pickId: 'r1-T01', from: 'T01', to: 'T07' },
      { kind: 'PICK', pickId: 'r1-T07', from: 'T07', to: USER },
      { kind: 'PICK', pickId: '2028-2-T00', from: 'T00', to: USER },
      { kind: 'PICK', pickId: '2029-2-T07', from: 'T07', to: 'T01' },
    ] };
    const before = draftRoomView(s);
    const cmd = command(s, proposal, 'four-team-draft');
    commitTrade(s, cmd); expect(commitTrade(s, cmd).applied).toBe(false);
    const rows = s.db.select().from(draftPick).all();
    for (const leg of proposal.assets) {
      if (leg.kind !== 'PICK') throw new Error('Fixture requires pick legs');
      expect(rows.find(p => p.id === leg.pickId)).toMatchObject({ currentOwnerId: leg.to, resolvedPlayerId: null });
    }
    expect(draftRoomView(s).available).toEqual(before.available);
    expect(draftRoomView(s).onClock).toMatchObject({ pickId: 'r1-T00', teamId: 'T01', number: 1 });
    expect(s.db.select().from(trade).all()).toHaveLength(1);
    expect(s.db.select().from(tradeAsset).all()).toHaveLength(6);
    expect(s.db.select().from(transactionLedger).all().filter(row => row.type === 'TRADE').map(row => row.teamId).sort()).toEqual([...proposal.teams].sort());
    const reopened = track(openSaveDb(s.sqlite.serialize()));
    const stored = contents(reopened);
    expect(commitTrade(reopened, cmd).applied).toBe(false); expect(contents(reopened)).toBe(stored);
  });

  it('counts retained and certified swap replacements, but refuses incomplete swap evidence', () => {
    const s = ready();
    const proposal: Trade = { teams: [USER, 'T00'], assets: [
      { kind: 'PICK', pickId: 'r1-T02', from: USER, to: 'T00' },
      { kind: 'PICK', pickId: `2028-1-${USER}`, from: USER, to: 'T00' },
      { kind: 'PICK', pickId: 'r2-T00', from: 'T00', to: USER },
    ] };
    // The user's unselected original first (#6) is retained even though the conveyed #3 moves.
    expect(validateTradeProposal(s, proposal).committable).toBe(true);
    s.db.insert(swapRight).values({ id: 'unverified-current-swap', holderTeamId: 'T01', counterpartyTeamId: USER, draftYear: 2027, round: 1, kind: 'FAVORABLE', pool: ['r1-T05', 'r1-T01'] }).run();
    expect(validateTradeProposal(s, proposal).committable).toBe(true); // The existing certifier proves the complete swap.
    s.db.update(swapRight).set({ pool: ['r1-T05', 'missing-first'] }).where(eq(swapRight.id, 'unverified-current-swap')).run();
    const before = contents(s);
    const preview = validateTradeProposal(s, proposal);
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'DRAFT_STEPIEN_AUTHORITY_UNVERIFIED', detail: expect.stringContaining('evidence is unavailable') }));
    expect(() => commitTrade(s, { proposal, expectedVersion: preview.version, idempotencyKey: 'unverified-swap' })).toThrowError(expect.objectContaining({ code: 'TRADE_REJECTED' }));
    expect(contents(s)).toBe(before);
  });

});
