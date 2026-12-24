import { afterEach, describe, expect, it } from 'vitest';
import { draftPick, player, openSaveDb, capHold, contract } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { fixture, cleanup, openDraft, USER } from './testFixture.js';
import { simulateDraft, selectProspect } from './select.js';
import { draftRoomView } from './room.js';
import { unsignedTradeRights } from './tradeRights.js';
import { draftRights } from './rookies.js';
afterEach(cleanup);
describe('draft rights trade identity', () => {
  it('offers unsigned rights while preserving the drafting franchise and signing ownership across reload', () => {
    const s = fixture(); simulateDraft(s, 'to-user');
    const room = draftRoomView(s), made = selectProspect(s, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
    const right = unsignedTradeRights(s).find(r => r.playerId === made.playerId)!;
    expect(right).toMatchObject({ owner: USER, draftedBy: USER, pickId: made.pickId });
    // Ownership transfer authority is the pick row; original draft pedigree is immutable.
    s.db.update(draftPick).set({ currentOwnerId: 'T00' }).where(eq(draftPick.id, made.pickId)).run();
    expect(draftRights(s, 2027).rights.find(r => r.playerId === made.playerId)!.teamId).toBe('T00');
    expect(s.db.select().from(player).where(eq(player.personId, made.playerId)).get()!.draftTeamId).toBe(USER);
    const reopened = openSaveDb(s.sqlite.serialize());
    try { expect(unsignedTradeRights(reopened).find(r => r.playerId === made.playerId)).toMatchObject({ owner: 'T00', draftedBy: USER }); }
    finally { reopened.close(); }
    expect(s.db.select().from(contract).all()).toHaveLength(0);
    expect(s.db.select().from(capHold).all()).toHaveLength(0);
    s.db.insert(contract).values({ id: 'signed-then-waived', playerId: made.playerId, teamId: 'T00', type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', signedDate: '2027-07-10', startSeason: 2027,
      terminatedDate: '2027-08-01', tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    expect(unsignedTradeRights(s).some(r => r.playerId === made.playerId)).toBe(false);
  });
});
