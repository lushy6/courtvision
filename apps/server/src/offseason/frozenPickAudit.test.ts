import { copyFileSync, readFileSync } from 'node:fs';
import { buildLeagueCalendar } from '@nba/cba';
import { draftPick, game, openSaveDb, saveMeta, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { changes, cleanup, fixture, tempPath, track } from '../draft/testFixture.js';
import { draftOrder } from '../draft/order.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { pickToRows } from '../save/picks.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { advance } from '../season/loop.js';
import { syncDeadlineReminders, dismissDeadlineReminder } from '../season/deadlineReminders.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';
import { offseasonSettings } from './store.js';

afterEach(cleanup);
const end = buildLeagueCalendar(2026).keyDates.regularSeasonEnd;
const picks = (s: SaveHandle) => s.db.select().from(draftPick).orderBy(asc(draftPick.id)).all();
const snapshots = (s: SaveHandle) => s.db.select().from(teamSeasonSnapshot).orderBy(asc(teamSeasonSnapshot.id)).all();
function closing(path = ':memory:') {
  // Required approved dataset; missing provisioning fails instead of skipping this audit.
  const s = track(createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')),
    { name: 'Frozen pick audit', saveSeed: 7, userTeamId: 'BOS' }));
  s.db.update(saveMeta).set({ currentDate: end }).run();
  s.db.insert(game).values({ id: 'last', season: 2026, seasonType: 'REGULAR_SEASON', date: end,
    homeTeamId: 'ATL', awayTeamId: 'BOS', status: 'SCHEDULED', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  // Explicit fixture acknowledgement before testing the final-day writer and its rollback.
  for (const reminder of syncDeadlineReminders(s, end)) expect(dismissDeadlineReminder(s, reminder.id)).toBe(true);
  // An explicit test-only trigger marker: not inferred history and never a seed-data edit.
  s.db.update(draftPick).set({ frozenTriggerSeason: 2024 }).where(eq(draftPick.id, '2032-R1-BOS')).run();
  expect(s.db.select().from(draftPick).where(eq(draftPick.id, '2032-R1-BOS')).get())
    .toMatchObject({ frozenTriggerSeason: 2024, frozenPermanent: false, penaltyMoveToEnd: false });
  return s;
}
function unresolved(s: SaveHandle, before: ReturnType<typeof picks>, history: ReturnType<typeof snapshots>) {
  expect(picks(s)).toEqual(before);
  expect(snapshots(s)).toEqual(history);
  const off = offseasonSettings(s);
  expect(off.lastRegularSeasonGameBooks?.[2026]?.BOS?.status).toBe('RAW_BOOKS_CAPTURED');
  expect(off.seasonCloseBooks?.[2026]?.status).toBe('BOOKS_CAPTURED');
  expect(Object.values(off.events ?? {}).map(e => e.kind)).not.toContain('FROZEN_PICK');
}

describe('frozen-pick lifecycle audit: unproven history remains unresolved', () => {
  it.each([undefined, false, true])('does not turn operational apron2Above=%s into legal history or pick effects', flag => {
    const s = closing();
    if (flag !== undefined) for (const season of [2023, 2024, 2025, 2026]) {
      s.db.insert(teamSeasonSnapshot).values({ id: `operational-${season}`, teamId: 'BOS', season,
        hardCapLevel: 'NONE', usedRoomThisSeason: false, isRepeater: false, apron2Above: flag }).run();
    }
    const before = picks(s), history = snapshots(s);
    advance(s, 'day');
    unresolved(s, before, history);
    // A replay of the raw archive cannot freeze, unfreeze, reposition or certify a season.
    const writes = changes(s);
    s.sqlite.transaction(() => captureSeasonCloseBooks(s, 2026, end)).immediate();
    expect(changes(s)).toBe(writes);
    unresolved(s, before, history);
  });

  it('keeps refusal and raw evidence deterministic after late rollback, reopen and backup restore', () => {
    const path = tempPath(), backup = tempPath(); let s = closing(path);
    const before = picks(s), history = snapshots(s);
    s.sqlite.prepare('VACUUM INTO ?').run(backup);
    s.sqlite.exec("CREATE TRIGGER fail_audit BEFORE UPDATE ON season BEGIN SELECT RAISE(ABORT, 'audit late failure'); END");
    expect(() => advance(s, 'day')).toThrow('audit late failure');
    expect(picks(s)).toEqual(before);
    expect(snapshots(s)).toEqual(history);
    expect(offseasonSettings(s).lastRegularSeasonGameBooks).toBeUndefined();
    expect(offseasonSettings(s).seasonCloseBooks).toBeUndefined();
    s.sqlite.exec('DROP TRIGGER fail_audit');
    advance(s, 'day');
    unresolved(s, before, history);
    const evidence = offseasonSettings(s);
    s.close(); s = track(openSaveDb(path));
    unresolved(s, before, history);
    expect(offseasonSettings(s)).toEqual(evidence);
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    advance(s, 'day');
    unresolved(s, before, history);
    expect(offseasonSettings(s)).toEqual(evidence);
  });

  it('preserves an imported frozen marker without treating its synthetic season as a CBA trigger', () => {
    const imported = pickToRows({ id: '2032-R1-BOS', draftYear: 2032, round: 1,
      originalOwnerId: 'BOS', currentOwnerId: 'BOS', frozen: true }).pick;
    expect(imported).toMatchObject({ frozenTriggerSeason: 2031, frozenPermanent: false, penaltyMoveToEnd: false });
    // Current import encoding is a boolean round-trip marker, NOT the source-backed 2024 trigger.
    const s = closing();
    s.db.update(draftPick).set(imported).where(eq(draftPick.id, imported.id)).run();
    const before = picks(s), history = snapshots(s);
    advance(s, 'day');
    unresolved(s, before, history);
  });

  it('keeps an explicit position penalty blocked and never repositions a merely frozen pick on read', () => {
    const s = fixture();
    s.db.update(draftPick).set({ frozenTriggerSeason: 2024 }).where(eq(draftPick.id, 'r1-T00')).run();
    s.db.update(draftPick).set({ penaltyMoveToEnd: true, frozenPermanent: true }).where(eq(draftPick.id, 'r1-T01')).run();
    const before = picks(s), writes = changes(s);
    const order = draftOrder(s, 2027);
    expect(order.find(p => p.pickId === 'r1-T00')).toMatchObject({ number: 1 });
    expect(order.find(p => p.pickId === 'r1-T01')).toMatchObject({ number: 2, status: 'BLOCKED', blockedReason: expect.stringContaining('apron penalty') });
    expect(picks(s)).toEqual(before);
    expect(changes(s)).toBe(writes);
  });
});
