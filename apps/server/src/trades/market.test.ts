import { afterEach, describe, expect, it } from 'vitest';
import { draftPick, openSaveDb, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { parseTradeMarket, setMarketTag, tradeMarketView } from './market.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
function fixture() {
  const s = acceptanceFixture(); saves.push(s);
  s.db.update(saveMeta).set({ userTeamId: 'B' }).run();
  s.db.insert(draftPick).values({ id: 'pick', draftYear: 2028, round: 2, originalOwnerId: 'B', currentOwnerId: 'B', frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  return s;
}
describe('trade market persistence', () => {
  it('treats missing, malformed and unknown versions as empty', () => {
    for (const raw of [undefined, null, [], {}, { version: 2, tags: [] }, { version: 1, tags: [null] }, { version: 1, tags: [{ kind: 'BAD' }] }])
      expect(parseTradeMarket(raw)).toEqual({ version: 1, tags: [] });
    expect(tradeMarketView(fixture())).toEqual({ version: 1, tags: [] });
  });
  it('preserves other settings, replaces/clears a tag, and survives reopen', () => {
    const s = fixture(); const before = s.db.select().from(saveMeta).get()!.settings;
    setMarketTag(s, { kind: 'PLAYER', assetId: 'b', status: 'UNTOUCHABLE' });
    const view = setMarketTag(s, { kind: 'PLAYER', assetId: 'b', status: 'ON_THE_BLOCK' });
    expect(view.tags).toEqual([{ teamId: 'B', kind: 'PLAYER', assetId: 'b', status: 'ON_THE_BLOCK' }]);
    expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject(before);
    const restored = openSaveDb(s.sqlite.serialize()); saves.push(restored); expect(tradeMarketView(restored)).toEqual(view);
    expect(setMarketTag(s, { kind: 'PLAYER', assetId: 'b', status: null }).tags).toEqual([]);
  });
  it('refuses rival/unknown assets without writes and ignores tags after ownership changes', () => {
    const s = fixture(); const bytes = s.sqlite.serialize();
    expect(() => setMarketTag(s, { kind: 'PLAYER', assetId: 'c', status: 'UNTOUCHABLE' })).toThrow();
    expect(s.sqlite.serialize()).toEqual(bytes);
    setMarketTag(s, { kind: 'PLAYER', assetId: 'b', status: 'UNTOUCHABLE' });
    setMarketTag(s, { kind: 'PICK', assetId: 'pick', status: 'ON_THE_BLOCK' });
    s.db.update(rosterSlot).set({ teamId: 'C' }).where(eq(rosterSlot.playerId, 'b')).run();
    s.db.update(draftPick).set({ currentOwnerId: 'C' }).where(eq(draftPick.id, 'pick')).run();
    expect(tradeMarketView(s).tags).toEqual([]);
  });
  it('enforces a 15-tag bound per kind without leaking a rejected write', () => {
    const s = fixture();
    for (let n = 0; n < 16; n++) {
      const id = `pick-${n}`;
      s.db.insert(draftPick).values({ id, draftYear: 2028, round: 2, originalOwnerId: 'B', currentOwnerId: 'B', frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
      if (n < 15) setMarketTag(s, { kind: 'PICK', assetId: id, status: 'UNTOUCHABLE' });
    }
    const bytes = s.sqlite.serialize();
    expect(() => setMarketTag(s, { kind: 'PICK', assetId: 'pick-15', status: 'UNTOUCHABLE' })).toThrow(expect.objectContaining({ code: 'MARKET_TAG_LIMIT' }));
    expect(s.sqlite.serialize()).toEqual(bytes);
  });
});
