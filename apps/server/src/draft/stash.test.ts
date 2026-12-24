import { inboxMessage, saveMeta, type SaveHandle } from '@nba/schema';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRights, signRookieScale, stashDraftRights } from './rookies.js';
import { changes, cleanup, expectAction, fixture, insertFinancials, runDraft, testRookieScale } from './testFixture.js';

afterEach(cleanup);

const opts = { scaleProvider: testRookieScale };
function drafted() { const save = fixture({ financials: 'scale', secondRound: 'published' }); runDraft(save); return save; }
const mine = (save: SaveHandle, year = 2027) => draftRights(save, year, opts).rights.filter((r) => r.isUser && r.round === 1);
const setDate = (save: SaveHandle, d: string) => save.db.update(saveMeta).set({ currentDate: d }).run();

describe('P10-4 draft-and-stash (no-sign election)', () => {
  it('removes the hold and bars signing in the cap year, keeps the rights, and is offered only to unsigned first-rounders', () => {
    const save = drafted();
    const [r] = mine(save);
    expect(r!.canStash).toBe(true);
    const stashed = stashDraftRights(save, { playerId: r!.playerId });
    expect(stashed).toMatchObject({ status: 'RETAINED', canStash: false, stash: { electedOn: '2027-06-20', holdReturns: '2028-07-01', active: true } });
    expect(stashed.terms).toBeNull();
    expect(stashed.signBlockedReason).toMatch(/Stash election/);
    expect(save.db.select().from(inboxMessage).all().some((m) => m.subject.includes('stashed'))).toBe(true);
    expectAction(() => signRookieScale(save, { playerId: r!.playerId }, opts), 409, 'SIGNING_UNAVAILABLE');
    expectAction(() => stashDraftRights(save, { playerId: r!.playerId }), 409, 'ALREADY_RETAINED');
    const second = draftRights(save, 2027, opts).rights.find((x) => x.isUser && x.round === 2);
    if (second) expectAction(() => stashDraftRights(save, { playerId: second.playerId }), 409, 'SIGNING_UNAVAILABLE');
  });

  it('closes once the regular season opens, without writes', () => {
    const save = drafted();
    setDate(save, '2027-11-01');
    const [r] = mine(save);
    expect(r!.canStash).toBe(false);
    const before = changes(save);
    expectAction(() => stashDraftRights(save, { playerId: r!.playerId }), 409, 'SIGNING_UNAVAILABLE');
    expect(changes(save)).toBe(before);
  });

  it('after July 1 the right is still listed in later drafts and signing is no longer barred by the election', () => {
    const save = drafted();
    const [r] = mine(save);
    stashDraftRights(save, { playerId: r!.playerId });
    setDate(save, '2028-07-05');
    const later = draftRights(save, 2028, opts).rights.find((x) => x.playerId === r!.playerId)!;
    expect(later).toBeDefined();
    expect(later.stash).toMatchObject({ active: false });
    expect(later.reason).toMatch(/hold is back/);
    expect(later.signBlockedReason ?? '').not.toMatch(/Stash election/);
    // With 2028-29 figures in the save he signs at his ORIGINAL pick's 2028 scale, starting that season.
    insertFinancials(save, 2028, testRookieScale());
    const ready = draftRights(save, 2028, opts).rights.find((x) => x.playerId === r!.playerId)!;
    expect(ready.terms).toMatchObject({ season: 2028, salaries: testRookieScale()[r!.number! - 1]!.slice(0, 4).map((a) => Math.round(a * 1.2)) });
    const signed = signRookieScale(save, { playerId: r!.playerId }, opts);
    expect(signed.terms.season).toBe(2028);
    expect(draftRights(save, 2028, opts).rights.some((x) => x.playerId === r!.playerId)).toBe(false); // stash cleared
  });
});
