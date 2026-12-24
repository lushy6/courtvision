import { describe, expect, it } from 'vitest';
import { saveMeta, openSaveDb, tradeOffer } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { captureOfferDelivery, isMutedOffer, offerDeliveryView, setOfferDelivery, pruneMutedOffers } from './offerDelivery.js';

describe('offer delivery preferences', () => {
  it('prunes resolved identities but retains pending muted offers', () => {
    const s = acceptanceFixture();
    try {
      setOfferDelivery(s, { enabled: false });
      for (const [id, status] of [['pending', 'PROPOSED'], ['expired', 'EXPIRED'], ['resolved', 'REJECTED']] as const) {
        s.db.insert(tradeOffer).values({ id, createdDate: '2026-12-20', proposerTeamId: 'B', teamIds: ['A', 'B'], isUserInvolved: true, status, roundNumber: 1, parentOfferId: null }).run();
        captureOfferDelivery(s, id);
      }
      pruneMutedOffers(s);
      expect((s.db.select().from(saveMeta).get()!.settings.cpuOfferDelivery as { mutedOfferIds: string[] }).mutedOfferIds).toEqual(['pending']);
      expect(isMutedOffer(s, 'expired')).toBe(true); expect(isMutedOffer(s, 'resolved')).toBe(true);
    } finally { s.close(); }
  });

  it('defaults malformed or missing settings to enabled', () => {
    const s = acceptanceFixture();
    try {
      const meta = s.db.select().from(saveMeta).get()!;
      for (const raw of [undefined, null, {}, { version: 2, enabled: false }, { version: 1, enabled: 'no' }]) {
        s.db.update(saveMeta).set({ settings: { ...meta.settings, cpuOfferDelivery: raw } }).run();
        expect(offerDeliveryView(s)).toEqual({ enabled: true });
      }
    } finally { s.close(); }
  });
  it('preserves namespaces and muted identity across toggles and reopen', () => {
    const s = acceptanceFixture();
    try {
      const original = s.db.select().from(saveMeta).get()!.settings;
      setOfferDelivery(s, { enabled: false }); expect(captureOfferDelivery(s, 'old')).toBe(false);
      setOfferDelivery(s, { enabled: true }); expect(captureOfferDelivery(s, 'old')).toBe(false);
      expect(captureOfferDelivery(s, 'new')).toBe(true);
      expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject(original);
      const reopened = openSaveDb(s.sqlite.serialize());
      try { expect(isMutedOffer(reopened, 'old')).toBe(true); expect(offerDeliveryView(reopened).enabled).toBe(true); } finally { reopened.close(); }
      const before = s.sqlite.serialize(); expect(() => setOfferDelivery(s, { enabled: 'false' })).toThrow(); expect(s.sqlite.serialize()).toEqual(before);
    } finally { s.close(); }
  });
});
