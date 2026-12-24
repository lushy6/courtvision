import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildLeagueCalendar } from '@nba/cba';
import { game, openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { and, gte, lte } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { writeNamespace } from '../save/namespaceStore.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { ALL_STAR_NAMESPACE, allStarEvent, allStarView, COURTVISION_FORMAT, defineAllStarEvent, ensureAllStarEvent } from './event.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

describe('All-Star event definition (pure)', () => {
  it('uses the official 2026-27 schedule and a labelled convention for generated seasons, always the versioned CourtVision format', () => {
    const opening = defineAllStarEvent(2026, '2026-10-20' as never);
    expect(opening).toMatchObject({ season: 2026, game: '2027-02-21', weekendStart: '2027-02-19', weekendEnd: '2027-02-21', host: 'Phoenix',
      dateSource: { kind: 'OFFICIAL', url: 'https://www.nba.com/allstar/2027/schedule' }, format: { version: 'COURTVISION_CONFERENCE_V1', label: 'CourtVision format' } });
    // The scheduler's All-Star break is built from the same calendar date.
    expect(buildLeagueCalendar(2026).keyDates.allStarGame).toBe(opening.game);
    const later = defineAllStarEvent(2027, '2027-10-19' as never);
    expect(later).toMatchObject({ game: '2028-02-20', weekendStart: '2028-02-18', host: null, dateSource: { kind: 'COURTVISION_CONVENTION' } });
    expect(COURTVISION_FORMAT.starters + COURTVISION_FORMAT.reserves).toBe(COURTVISION_FORMAT.perConference);
  });
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('All-Star event on a disposable save', { timeout: 300_000 }, () => {
  it('is saved at creation, never rewritten, backfilled before an advance, kept across reopen, with no games on the weekend', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-allstar-')); dirs.push(dir);
    const path = join(dir, 'a.sqlite');
    let s = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'A', saveSeed: 3, userTeamId: 'PHX' });
    const saved = allStarEvent(s, 2026)!;
    expect(saved).toMatchObject({ version: 'ALL_STAR_EVENT_V1', game: '2027-02-21', dateSource: { kind: 'OFFICIAL' } });
    // Idempotent: a later call (even on another date) returns the saved record unchanged.
    expect(s.sqlite.transaction(() => ensureAllStarEvent(s, 2026, '2027-01-01' as never))()).toEqual(saved);
    expect(() => ensureAllStarEvent(s, 2025, '2026-01-01' as never)).toThrow(/write transaction/);
    ensureSchedule(s);
    expect(s.db.select().from(game).where(and(gte(game.date, saved.weekendStart), lte(game.date, saved.weekendEnd))).all()).toHaveLength(0);
    const view = allStarView(s, 2026, today(s) as never);
    expect(view).toMatchObject({ available: true, status: 'UPCOMING', simTo: { date: '2027-02-18', label: 'Sim to All-Star' }, dateLabel: 'Official League schedule · Phoenix' });

    // Legacy save without the record: the view explains, and the next advance writes it once.
    s.sqlite.transaction(() => writeNamespace(s, 'allStar', ({ events: {} })))();
    expect(allStarView(s, 2026, today(s) as never)).toMatchObject({ available: false });
    advance(s, 'day');
    const backfilled = allStarEvent(s, 2026)!;
    expect(backfilled).toMatchObject({ game: '2027-02-21', createdOn: expect.any(String) });
    advance(s, 'day');
    expect(allStarEvent(s, 2026)).toEqual(backfilled);
    s.close();
    s = openSaveDb(path);
    expect(allStarEvent(s, 2026)).toEqual(backfilled);
    expect(allStarView(s, 2026, '2027-02-20' as never)).toMatchObject({ status: 'WEEKEND', simTo: null });
    expect(allStarView(s, 2026, '2027-02-22' as never)).toMatchObject({ status: 'COMPLETE' });
    s.close();
  });
});
