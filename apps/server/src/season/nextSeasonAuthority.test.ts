import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar, projectedRookieScaleFor } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { contract, contractYear, game, inboxMessage, openSaveDb, saveMeta, season, type SaveHandle } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { resolveFinancials } from '../draft/financials.js';
import { draftRights } from '../draft/rookies.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { rolloverReadiness } from '../offseason/rollover.js';
import { offseasonSettings } from '../offseason/store.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { readProjectedRookieScale, seasonFinancials } from '../save/financials.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance } from './loop.js';
import { championId } from './postseason.js';
import { dismissDeadlineReminder, syncDeadlineReminders } from './deadlineReminders.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
const SCALE_INBOX = 'rookie-scale-projection-2027';
const CAP_EVENT = '2026:CAP_PROJECTION:2027', SCALE_EVENT = '2026:ROOKIE_SCALE_PROJECTION:2027';

const settings = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.settings;
const changes = (s: SaveHandle) => s.sqlite.prepare('SELECT total_changes() n').get();
// Every logical row of every table (rollback may leave different unused page bytes, never different rows).
const allRows = (s: SaveHandle) => JSON.stringify((s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
  .map(({ name }) => [name, s.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
const inboxCount = (s: SaveHandle, id: string) => s.db.select().from(inboxMessage).where(eq(inboxMessage.id, id)).all().length;
const actual = (s: SaveHandle) => ({ contracts: s.db.select().from(contract).all(), years: s.db.select().from(contractYear).all() });
const pendingDraft = (_s: SaveHandle, year: number) => ({ year, complete: false, unresolvedPickIds: [] });

// One real-league postseason, played day by day with the scale write sabotaged so that the
// clinching day itself is the injected-failure case; later checks use disk copies of the result.
describe.skipIf(!hasLeague)('season-complete boundary persists next-season cap and labelled GAME rookie scale', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'nba-next-season-'));
  const preFinals = join(dir, 'pre-finals.sqlite'), completed = join(dir, 'completed.sqlite');
  const open: SaveHandle[] = [];
  const track = (s: SaveHandle) => { open.push(s); return s; };
  let copies = 0;
  /** Each test opens its own copy; the pristine backups are never opened or written. */
  const fresh = (src: string) => { const path = join(dir, `copy-${copies++}.sqlite`); copyFileSync(src, path); return track(openSaveDb(path)); };
  let rollback: { threw: string; champion: string | null; offseason: Record<string, unknown>; scaleInbox: number; capInbox: number; date: string; beforeDate: string };
  let clinchResult: ReturnType<typeof advance>;
  let contractsBefore: ReturnType<typeof actual>;

  beforeAll(async () => {  // ~1 simulated postseason
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const save = track(createSaveFromLeague(':memory:', league, { name: 'finals-boundary', saveSeed: 21, userTeamId: 'BOS' }));
    await buildApp(save).close(); // host startup generates the schedule, as in postseason.test.ts
    const end = buildLeagueCalendar(2026).keyDates.regularSeasonEnd;
    const rest = save.db.select().from(game).where(and(eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'SCHEDULED'))).orderBy(asc(game.id)).all();
    rest.forEach((g, i) => {
      if (g.date === end) return;
      const home = 100 + ((i * 7) % 25); let away = 100 + ((i * 11) % 23); if (away === home) away++;
      save.db.update(game).set({ status: 'FINAL', homeScore: home, awayScore: away, periods: 4 }).where(eq(game.id, g.id)).run();
    });
    save.db.update(saveMeta).set({ currentDate: end }).run();
    // The synthetic season jump also skips user contract decisions; explicitly acknowledge
    // final-game two-way reminders before exercising the Finals financial authority boundary.
    for (const reminder of save.sqlite.transaction(() => syncDeadlineReminders(save, end))()) dismissDeadlineReminder(save, reminder.id);
    expect(advance(save, 'month').stoppedReason).toBe('REGULAR_SEASON_END');
    contractsBefore = actual(save);
    save.sqlite.exec(`CREATE TRIGGER fail_scale BEFORE INSERT ON inbox_message WHEN NEW.id='${SCALE_INBOX}' BEGIN SELECT RAISE(ABORT,'scale boundary failed'); END`);
    let threw = '';
    for (let i = 0; i < 120 && !threw; i++) {
      const date = save.db.select().from(saveMeta).get()!.currentDate;
      try { advance(save, 'day'); } catch (e) { threw = (e as Error).message; rollback = { threw, beforeDate: date, date: '', champion: null, offseason: {}, scaleInbox: 0, capInbox: 0 }; }
    }
    rollback.date = save.db.select().from(saveMeta).get()!.currentDate;
    rollback.champion = championId(save, 2026);
    rollback.offseason = (settings(save).offseason ?? {}) as Record<string, unknown>;
    rollback.scaleInbox = inboxCount(save, SCALE_INBOX); rollback.capInbox = inboxCount(save, 'cap-projection-2027');
    save.sqlite.exec('DROP TRIGGER fail_scale');
    await save.sqlite.backup(preFinals);
    clinchResult = advance(save, 'day');
    await save.sqlite.backup(completed);
  }, 300_000);
  afterAll(() => { for (const s of open) if (s.sqlite.open) s.close(); rmSync(dir, { recursive: true, force: true }); });

  it('rolls the whole clinching day back on an injected scale failure: no champion, announcement or scale', () => {
    expect(rollback.threw).toMatch(/scale boundary failed/);
    expect(rollback.champion).toBeNull();
    expect(rollback.date).toBe(rollback.beforeDate);
    // Only the season-start projection (persisted before the clinch day) remains; nothing from the rolled-back day.
    expect(Object.keys(rollback.offseason.financials ?? {})).toEqual(['2027']);
    expect(rollback.offseason.rookieScaleProjections).toBeUndefined();
    expect(Object.keys((rollback.offseason.events ?? {}) as object)).not.toEqual(expect.arrayContaining([CAP_EVENT]));
    expect(Object.keys((rollback.offseason.events ?? {}) as object)).not.toContain(SCALE_EVENT);
    expect(rollback.scaleInbox).toBe(0); expect(rollback.capInbox).toBe(0);
  });

  it('completing the Finals persists the cap projection and the secondary-anchored GAME scale once, with labels and events', () => {
    const s = fresh(completed);
    expect(clinchResult.stoppedReason).toBe('SEASON_COMPLETE');
    expect(championId(s, 2026)).toBeTruthy();
    expect(s.db.select().from(season).get()!.phase).toBe('POST_FINALS_PRE_DRAFT');
    const off = offseasonSettings(s);
    // Persisted at season start (option A); the close reuses it: no second draw, announced once at the clinch.
    expect(off.financials?.[2027]).toMatchObject({ version: 1, season: 2027, lf: { isProjection: true } });
    expect(off.financials![2027]!.date < clinchResult.to).toBe(true);
    const scale = off.rookieScaleProjections![2027]!;
    expect(scale.provenance).toMatchObject({ algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', anchor: { kind: 'SECONDARY_USER_APPROVED', official: false } });
    expect(readProjectedRookieScale(s, 2027)).toEqual(scale);
    expect(off.events?.[CAP_EVENT]).toMatchObject({ kind: 'CAP_PROJECTION', date: clinchResult.to });
    expect(off.events?.[SCALE_EVENT]).toMatchObject({ kind: 'ROOKIE_SCALE_PROJECTION', date: clinchResult.to,
      summary: expect.stringContaining('secondary-sourced, user-approved 2026-27 rookie scale (not an official League/NBPA table)') });
    expect(inboxCount(s, SCALE_INBOX)).toBe(1); expect(inboxCount(s, 'cap-projection-2027')).toBe(1);
    expect(s.db.select().from(inboxMessage).where(eq(inboxMessage.id, SCALE_INBOX)).get()!.body).toMatch(/secondary-sourced, user-approved/);
    expect(JSON.stringify(scale)).not.toMatch(/"official":true|"OFFICIAL"/);
    expect(actual(s)).toEqual(contractsBefore);
  });

  it('draft rights and readiness reads right after the Finals see the scale and write nothing', async () => {
    const s = fresh(completed);
    const before = settings(s), count = changes(s);
    const fin = resolveFinancials(s, 2027);
    expect(fin).toMatchObject({ ok: true, projected: true, gameScale: true,
      scaleSource: { kind: 'PROJECTED_GAME_SCALE', anchor: 'SECONDARY_USER_APPROVED', label: expect.stringMatching(/secondary-sourced, user-approved/) } });
    expect(JSON.stringify(draftRights(s, 2027))).not.toMatch(/cap figures are not in this save yet|rookie scale is not loaded/);
    // rolloverReadiness is an always-rolled-back preview (see the route loop below): no logical row change.
    const rowsBeforeReadiness = allRows(s), nBeforeReadiness = (changes(s) as { n: number }).n;
    const codes = rolloverReadiness(s).blockers.map((b) => b.code);
    expect(allRows(s)).toBe(rowsBeforeReadiness);
    let preflightChanges = (changes(s) as { n: number }).n - nBeforeReadiness;
    expect(codes).not.toContain('ROOKIE_SCALE_MISSING'); expect(codes).not.toContain('NEXT_SEASON_FINANCIALS_MISSING');
    const app = buildApp(s);
    try {
      for (const url of ['/api/draft/rights', '/api/offseason', '/api/offseason/rollover', '/api/draft/room']) {
        // GET /api/offseason runs tomorrow as a dry run and always rolls it back (user ruling 2026-11-07
        // readiness preflight). SQLite's total_changes() counts rolled-back writes, so that route is held
        // to "no logical row changes" instead; every other GET still executes no write at all.
        // /api/offseason/rollover is the same always-rolled-back readiness preview: since 1C5a its settlement
        // publishes next-season EXTENSION_WINDOWS authority inside that rollback, so it gets the same check.
        const rows = url === '/api/offseason' || url === '/api/offseason/rollover' ? allRows(s) : null;
        const n = (changes(s) as { n: number }).n;
        const body = (await app.inject({ method: 'GET', url })).body;
        expect(body, url).not.toMatch(/cap figures are not in this save yet|rookie scale is not loaded|ROOKIE_SCALE_MISSING/);
        if (rows !== null) { expect(allRows(s), url).toBe(rows); preflightChanges += (changes(s) as { n: number }).n - n; }
      }
    } finally { await app.close(); }
    expect(settings(s)).toEqual(before);
    expect((changes(s) as { n: number }).n - preflightChanges).toEqual((count as { n: number }).n);
  });

  it('replaying the completed season and the calendar fallback write no second scale, projection or event', () => {
    const s = fresh(completed);
    const off = offseasonSettings(s);
    const count = changes(s);
    expect(advance(s, 'week')).toMatchObject({ stoppedReason: 'SEASON_COMPLETE', daysAdvanced: 0 });
    expect(changes(s)).toEqual(count);
    expect(advanceOffseason(s, pendingDraft, 'day').daysAdvanced).toBe(1);
    const after = offseasonSettings(s);
    expect(after.financials).toEqual(off.financials);
    expect(after.rookieScaleProjections).toEqual(off.rookieScaleProjections);
    expect(after.events?.[CAP_EVENT]).toEqual(off.events?.[CAP_EVENT]);
    expect(after.events?.[SCALE_EVENT]).toEqual(off.events?.[SCALE_EVENT]);
    expect(inboxCount(s, SCALE_INBOX)).toBe(1); expect(inboxCount(s, 'cap-projection-2027')).toBe(1);
  });

  it('rewinding to the pre-Finals backup and replaying the clinch reproduces identical bytes', () => {
    const replay = fresh(preFinals);
    expect(offseasonSettings(replay).rookieScaleProjections).toBeUndefined();
    expect(advance(replay, 'day').stoppedReason).toBe('SEASON_COMPLETE');
    const original = fresh(completed);
    expect(offseasonSettings(replay).rookieScaleProjections).toEqual(offseasonSettings(original).rookieScaleProjections);
    expect(offseasonSettings(replay).financials).toEqual(offseasonSettings(original).financials);
  });

  it('reopens and restores from disk with identical scale bytes and no writes on open/GET', async () => {
    const s = fresh(completed);
    const copy = join(dir, 'restored.sqlite');
    await s.sqlite.backup(copy);
    const expected = readProjectedRookieScale(s, 2027);
    for (const r of [s, track(openSaveDb(copy))]) {
      const count = changes(r);
      expect(readProjectedRookieScale(r, 2027)).toEqual(expected);
      expect(seasonFinancials(r, 2027)).toMatchObject({ ok: true, rookieScaleProjection: expected });
      expect(changes(r)).toEqual(count);
    }
  });

  it('leaves an existing NBA2024_ANNUAL_CENTS_V1 scale untouched when the Finals complete', () => {
    const s = fresh(preFinals);
    // Model an older save that already holds 2027 financials and a V1 scale before its Finals.
    const replay = fresh(completed);
    const projection = offseasonSettings(replay).financials![2027]!;
    const capChain = [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 154_647_000 }, { season: 2026, cap: 164_961_000 }, { season: 2027, cap: projection.lf.cap }];
    const v1 = projectedRookieScaleFor(2027, projection.lf, { franchiseStartSeason: 2026, capChain })!;
    const legacy = { ...v1, provenance: { ...v1.provenance, franchiseStartSeason: 2026, capSources: [
      { season: 2024, cap: 140_588_000, source: 'https://pr.nba.com/2024-25-nba-season-salary-cap/', projected: false },
      { season: 2025, cap: 154_647_000, source: 'https://pr.nba.com/nba-salary-cap-2025-26-season/', projected: false },
      { season: 2026, cap: 164_961_000, source: 'https://pr.nba.com/2026-27-salary-cap/', projected: false },
      { season: 2027, cap: projection.lf.cap, projected: true, source: 'save:settings.offseason.financials/2027' },
    ] } };
    const all = settings(s);
    s.db.update(saveMeta).set({ settings: { ...all, offseason: { financials: { 2027: projection }, rookieScaleProjections: { 2027: legacy } } } }).run();
    const bytes = JSON.stringify(offseasonSettings(s).rookieScaleProjections);
    expect(advance(s, 'day').stoppedReason).toBe('SEASON_COMPLETE');
    expect(JSON.stringify(offseasonSettings(s).rookieScaleProjections)).toBe(bytes);
    expect(offseasonSettings(s).events?.[SCALE_EVENT]).toBeUndefined();
    // A projection saved before the Finals is announced at the close, with its figures untouched.
    expect(offseasonSettings(s).events?.[CAP_EVENT]).toMatchObject({ kind: 'CAP_PROJECTION' });
    expect(offseasonSettings(s).financials![2027]).toEqual(projection);
    expect(inboxCount(s, 'cap-projection-2027')).toBe(1);
    expect(inboxCount(s, SCALE_INBOX)).toBe(0);
    expect(resolveFinancials(s, 2027)).toMatchObject({ ok: true, scaleSource: { algorithm: 'NBA2024_ANNUAL_CENTS_V1', anchor: 'NBA2024_OFFICIAL' } });
  });
});
