import { afterEach, describe, expect, it } from 'vitest';
import { saveMeta, tradeOffer } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { fixture, cleanup, USER } from '../draft/testFixture.js';
import { cpuOfferLegality } from '../transactions/cpuTrades.js';
import { counterofferView, saveCounteroffer } from './counteroffers.js';
import { openSaveDb } from '@nba/schema';
afterEach(cleanup);
describe('counteroffer persistence', () => {
  it('keeps the original immutable and restores edited assets on reopen', () => {
    const s = fixture(), meta = s.db.select().from(saveMeta).get()!;
    const original = { teams: [USER, 'T00'], assets: [{ kind: 'PICK' as const, pickId: 'r1-T02', from: USER, to: 'T00' }] };
    s.db.insert(tradeOffer).values({ id: 'parent', createdDate: meta.currentDate, proposerTeamId: 'T00', teamIds: original.teams, isUserInvolved: true, status: 'PROPOSED', roundNumber: 1,
      legalityResult: cpuOfferLegality({ proposal: original, expires: '2027-06-30', window: 'DRAFT', motive: 'BUY', proposer: 'T00', proposerUtility: 1, userUtility: null }, {}) }).run();
    const edit = { teams: [USER, 'T00', 'T01'], assets: [...original.assets, { kind: 'CASH' as const, from: 'T01', to: USER, amount: 10000 }] };
    saveCounteroffer(s, 'parent', edit);
    expect(counterofferView(s, 'parent')).toMatchObject({ original, proposal: edit });
    expect(s.db.select().from(tradeOffer).where(eq(tradeOffer.id, 'parent')).get()!.status).toBe('PROPOSED');
    const reopened = openSaveDb(s.sqlite.serialize());
    try { expect(counterofferView(reopened, 'parent')).toEqual(counterofferView(s, 'parent')); } finally { reopened.close(); }
  });
  it('refuses an unrelated or closed offer without modifying the save', () => {
    const s = fixture(), before = s.sqlite.serialize();
    expect(() => saveCounteroffer(s, 'unknown', { teams: [USER, 'T00'], assets: [] })).toThrow();
    expect(s.sqlite.serialize()).toEqual(before);
  });
});
