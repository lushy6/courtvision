import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { award, inboxMessage, injury, rosterSlot, team, type SaveHandle } from '@nba/schema';
import { eq, inArray, like } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { writeNamespace } from '../save/namespaceStore.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { dismissDeadlineReminder, syncDeadlineReminders } from '../season/deadlineReminders.js';
import { saveMeta } from '@nba/schema';
import { addDays } from '@nba/core';
import { ALL_STAR_NAMESPACE, allStarEvent } from './event.js';
import { playerAccoladesView } from '../history/playerAccolades.js';
import { storedHistoryAwards } from '../history/archive.js';
import { allStarPage, lockDate, pickRosters, processAllStar, seasonAllStar, selectionDate, type SnapshotRow } from './selection.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const league = () => JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const fresh = (seed: number) => { const d = mkdtempSync(join(tmpdir(), 'nba-asel-')); dirs.push(d); const s = createSaveFromLeague(join(d, 's.sqlite'), league(), { name: 'S', saveSeed: seed, userTeamId: 'PHX' }); ensureSchedule(s); return s; };
/** Sim to a date like the UI: acknowledge contract-deadline reminders when the guarded advance stops for them. */
const simTo = (s: SaveHandle, date: string) => {
  for (let i = 0; i < 20 && s.db.select().from(saveMeta).get()!.currentDate < date; i++) {
    const r = advance(s, 'date', date as never);
    if (r.to !== date) for (const m of syncDeadlineReminders(s, r.to)) dismissDeadlineReminder(s, m.id);
  }
  expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(date);
};
const honors = (s: SaveHandle) => s.db.select().from(award).where(inArray(award.type, ['ALL_STAR', 'ALL_STAR_STARTER'])).all();

describe('All-Star roster picking (pure)', () => {
  it('fills 5 starters (2 G + 3 FC) and 7 reserves per conference, best scores first', () => {
    const rows: SnapshotRow[] = [];
    for (const conference of ['EAST', 'WEST'] as const) for (let i = 0; i < 20; i++)
      rows.push({ playerId: `${conference}${String(i).padStart(2, '0')}`, teamId: 'X', conference, group: i % 3 ? 'FC' : 'G', gp: 40, mpg: 30, ppg: 20, rpg: 5, apg: 5, score: 100 - i });
    const sel = pickRosters(rows);
    for (const c of ['EAST', 'WEST'] as const) {
      const mine = sel.filter((s) => s.conference === c);
      expect(mine).toHaveLength(12);
      expect(mine.filter((s) => s.role === 'STARTER').map((s) => s.slot).sort()).toEqual(['FC', 'FC', 'FC', 'G', 'G']);
      expect(mine.filter((s) => s.slot === 'WILD')).toHaveLength(2);
    }
    expect(pickRosters([...rows].reverse())).toEqual(sel);
  });
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('All-Star selections on disposable saves', { timeout: 900_000 }, () => {
  it('selects once from the saved snapshot, writes duplicate-proof honors, replays identically, and replaces an injured All-Star at the lock', () => {
    const a = fresh(11), b = fresh(11);
    const ev = allStarEvent(a, 2026)!;
    const sel = selectionDate(ev);
    for (const s of [a, b]) simTo(s, addDays(sel, 1));
    const ra = seasonAllStar(a, 2026)!, rb = seasonAllStar(b, 2026)!;
    expect(ra.selection).toMatchObject({ status: 'SELECTED', date: sel });
    if (ra.selection?.status !== 'SELECTED') throw new Error('not selected');
    expect(ra.selection.selected).toHaveLength(24);
    expect(rb.selection).toEqual(ra.selection); // same seed, same snapshot and rosters
    expect(honors(a)).toHaveLength(34); // 24 ALL_STAR + 10 ALL_STAR_STARTER
    expect(a.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'all-star-selections-2026')).all()).toHaveLength(1);
    // Re-running the day hook (retry) never duplicates honors or rewrites the selection.
    a.sqlite.transaction(() => processAllStar(a, sel))();
    expect(honors(a)).toHaveLength(34);
    expect(seasonAllStar(a, 2026)!.selection).toEqual(ra.selection);

    // Lock eligibility: the two best-ranked unselected candidates of the starter's conference lose eligibility
    // (one moves to a two-way slot, one is traded to the other conference); neither may be named a replacement.
    const conf = (c: string) => c === 'EAST' ? 'WEST' : 'EAST';
    const picked = new Set(ra.selection.selected.map((x) => x.playerId));
    const cands = ra.selection.snapshot.filter((r) => !picked.has(r.playerId))
      .sort((x, y) => y.score - x.score || x.playerId.localeCompare(y.playerId));
    const starter0 = ra.selection.selected.find((s) => s.role === 'STARTER')!;
    const [twoWay, traded] = cands.filter((r) => r.conference === starter0.conference);
    const otherTeam = a.db.select().from(team).all().find((t) => t.conference === conf(starter0.conference))!.id;
    a.db.update(rosterSlot).set({ slotType: 'TWO_WAY' }).where(eq(rosterSlot.playerId, twoWay!.playerId)).run();
    a.db.update(rosterSlot).set({ teamId: otherTeam }).where(eq(rosterSlot.playerId, traded!.playerId)).run();
    // Injure a starter through the game, then reach the lock: he keeps his honors, a replacement is named once.
    const starter = ra.selection.selected.find((s) => s.role === 'STARTER')!;
    a.db.insert(injury).values({ id: 'test-as-injury', playerId: starter.playerId, class: 'MAJOR', bodyPart: 'knee', gameId: null,
      dateOccurred: sel, expectedReturn: '2027-04-01', actualReturn: null, permanentEffects: null, earlyReturnOverride: false } as never).run();
    simTo(a, addDays(lockDate(ev), 1));
    const after = seasonAllStar(a, 2026)!;
    expect(after.availability?.players.find((p) => p.playerId === starter.playerId)).toMatchObject({ available: false });
    expect(after.replacements).toHaveLength(after.availability!.players.filter((p) => !p.available).length);
    const rep = after.replacements!.find((r) => r.replacedPlayerId === starter.playerId)!;
    expect(rep.conference).toBe(starter.conference);
    expect(after.replacements!.map((r) => r.replacementPlayerId)).not.toContain(twoWay!.playerId);
    expect(after.replacements!.map((r) => r.replacementPlayerId)).not.toContain(traded!.playerId);
    expect(seasonAllStar(a, 2026)!.selection).toEqual(ra.selection); // original selection preserved
    expect(ra.selection.selected.some((s) => s.playerId === rep.replacementPlayerId)).toBe(false);
    const hs = honors(a);
    expect(hs.filter((h) => h.personId === starter.playerId).map((h) => h.type).sort()).toEqual(['ALL_STAR', 'ALL_STAR_STARTER']);
    expect(hs.filter((h) => h.personId === rep.replacementPlayerId).map((h) => h.type)).toEqual(['ALL_STAR']);
    // History reuse: the honor reaches the archive and the player's accolades, once per season even after a retry.
    const allStars = (id: string) => playerAccoladesView(a, id)!.trophies.find((t) => t.label === 'All-Star')!.count;
    const before = allStars(rep.replacementPlayerId);
    expect(before).toBeGreaterThanOrEqual(1);
    expect(storedHistoryAwards(a).filter((h) => h.type === 'ALL_STAR' && h.season === 2026)).toHaveLength(hs.filter((h) => h.type === 'ALL_STAR').length);
    a.sqlite.transaction(() => processAllStar(a, lockDate(ev)))();
    expect(allStars(rep.replacementPlayerId)).toBe(before);
    expect(honors(a)).toHaveLength(hs.length);
    expect(seasonAllStar(a, 2026)!.replacements).toEqual(after.replacements);
    expect(after.participation).toBeNull();
    a.close(); b.close();
  });

  it('legacy save whose event was first saved after selection day keeps the event but grants no honors', () => {
    const s = fresh(12);
    const ev = allStarEvent(s, 2026)!;
    s.sqlite.transaction(() => writeNamespace(s, 'allStar', ({ events: { 2026: { ...ev, createdOn: '2027-02-10' } } })))();
    expect(allStarPage(s, 2026, '2027-02-12' as never)).toMatchObject({ selections: { status: 'SKIPPED_NO_EVIDENCE' } });
    s.sqlite.transaction(() => processAllStar(s, selectionDate(ev)))();
    expect(seasonAllStar(s, 2026)!.selection).toMatchObject({ status: 'SKIPPED_NO_EVIDENCE' });
    s.sqlite.transaction(() => processAllStar(s, lockDate(ev)))();
    expect(seasonAllStar(s, 2026)!.availability).toBeNull();
    expect(honors(s)).toHaveLength(0);
    expect(s.db.select().from(inboxMessage).where(like(inboxMessage.id, 'all-star-%')).all()).toHaveLength(0);
    expect(allStarEvent(s, 2026)!.game).toBe(ev.game);
    // A save first opened after the whole window: nothing is processed, and the page says the evidence is unavailable.
    s.sqlite.transaction(() => writeNamespace(s, 'allStar', ({ events: { 2026: { ...ev, createdOn: '2027-03-01' } } })))();
    s.sqlite.transaction(() => processAllStar(s, '2027-03-02' as never))();
    expect(seasonAllStar(s, 2026)).toBeNull();
    expect(allStarPage(s, 2026, '2027-03-02' as never)).toMatchObject({ status: 'COMPLETE', selections: { status: 'SKIPPED_NO_EVIDENCE', players: [] } });
    expect(allStarPage(s, 2026, selectionDate(ev))).toMatchObject({ selections: null });
    s.close();
  });
});
