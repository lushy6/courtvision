import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveMeta, tradeOffer, inboxMessage, season, leagueFinancials } from '@nba/schema';
import { fixture, cleanup, USER, financialsRowFor } from './testFixture.js';
import { simulateDraft, selectProspect } from './select.js';
import { draftRoomView } from './room.js';
import { declineDraftOffers } from '../soak/draftOfferPolicy.js';
import { prepareDraftTradeOffers, pendingDraftOffers } from './tradeOffers.js';
import { respondToCpuOffer, cpuOfferLegality } from '../transactions/cpuTrades.js';
import { setOfferDelivery } from '../trades/offerDelivery.js';
import { searchOffers } from '../trades/finder.js';
import { openSaveDb } from '@nba/schema';
vi.mock('../trades/finder.js', () => ({ searchOffers: vi.fn(() => ({ offers: [], inspected: 0, truncated: false, note: '' })) }));
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });
describe('draft offer interruption', () => {
  it('records one bounded solicitation per pick, respects mute, and does not generate during regular simulation', () => {
    const s = fixture(); simulateDraft(s, 'to-user');
    setOfferDelivery(s, { enabled: false });
    prepareDraftTradeOffers(s); expect(searchOffers).not.toHaveBeenCalled();
    setOfferDelivery(s, { enabled: true });
    s.db.update(season).set({ phase: 'DRAFT' }).run(); s.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
    prepareDraftTradeOffers(s); prepareDraftTradeOffers(s);
    expect(searchOffers).toHaveBeenCalledTimes(1);
  });
  it('persists an absolute expiry, blocks selection only while pending, and resumes after reload/expiry', () => {
    vi.useFakeTimers(); vi.setSystemTime('2027-06-20T20:00:00Z');
    const s = fixture(); simulateDraft(s, 'to-user');
    const meta = s.db.select().from(saveMeta).get()!;
    const proposal = { teams: [USER, 'T00'], assets: [{ kind: 'PICK' as const, pickId: 'r1-T02', from: USER, to: 'T00' }] };
    s.db.insert(tradeOffer).values({ id: 'draft-test', createdDate: meta.currentDate, proposerTeamId: 'T00', teamIds: proposal.teams, isUserInvolved: true, status: 'PROPOSED', roundNumber: 1,
      legalityResult: cpuOfferLegality({ proposal, expires: meta.currentDate, window: 'DRAFT', motive: 'BUY', proposer: 'T00', proposerUtility: 1, userUtility: null, draft: { pickId: 'r1-T02', expiresAt: Date.now() + 60000 } }, {}) }).run();
    s.db.insert(inboxMessage).values({ id: 'offer-draft-test', date: meta.currentDate, category: 'TRADE', from: 'GM', subject: 'Draft trade', body: '', actions: [], read: false, resolved: false }).run();
    expect(pendingDraftOffers(s)).toHaveLength(1);
    expect(simulateDraft(s, 'automate')).toMatchObject({ made: 0, stoppedReason: 'USER_ON_CLOCK', reason: expect.stringContaining('trade offer') });
    expect(draftRoomView(s).onClock?.pickId).toBe('r1-T02');
    const reopened = openSaveDb(s.sqlite.serialize());
    try {
      vi.advanceTimersByTime(60001);
      expect(pendingDraftOffers(reopened)).toHaveLength(0);
      expect(respondToCpuOffer(reopened, 'draft-test', 'ACCEPT').status).toBe('EXPIRED');
    } finally { reopened.close(); }
  });
  it('lets the auto-GM explicitly decline an active interruption before retrying the guarded selection', async () => {
    vi.useFakeTimers(); vi.setSystemTime('2027-06-20T20:00:00Z');
    const s = fixture(); simulateDraft(s, 'to-user');
    const meta = s.db.select().from(saveMeta).get()!;
    const room = draftRoomView(s), selection = { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id };
    const proposal = { teams: [USER, 'T00'], assets: [{ kind: 'PICK' as const, pickId: selection.pickId, from: USER, to: 'T00' }] };
    s.db.insert(tradeOffer).values({ id: 'draft-policy', createdDate: meta.currentDate, proposerTeamId: 'T00', teamIds: proposal.teams, isUserInvolved: true, status: 'PROPOSED', roundNumber: 1,
      legalityResult: cpuOfferLegality({ proposal, expires: meta.currentDate, window: 'DRAFT', motive: 'BUY', proposer: 'T00', proposerUtility: 1, userUtility: null, draft: { pickId: selection.pickId, expiresAt: Date.now() + 60000 } }, {}) }).run();
    expect(() => selectProspect(s, selection)).toThrowError(expect.objectContaining({ code: 'DRAFT_OFFER_PENDING' }));
    expect(await declineDraftOffers(async (method, path) => ({ status: 200, json: method === 'GET'
      ? draftRoomView(s) : respondToCpuOffer(s, decodeURIComponent(path.split('/')[3]!), 'DECLINE') }))).toBe(1);
    expect(pendingDraftOffers(s)).toHaveLength(0);
    expect(selectProspect(s, selection).pickId).toBe(selection.pickId);
    expect(Date.now()).toBe(Date.parse('2027-06-20T20:00:00Z'));
  });
});
