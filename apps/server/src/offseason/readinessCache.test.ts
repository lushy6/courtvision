import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSaveDb, playoffSeries, saveMeta, season, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { preflightOffseasonDay, preflightPreviewCount } from './calendar.js';
import { offseasonContext } from './options.js';
import { listQualifyingOffers } from './qualifyingOffers.js';
import { registerOffseasonRoutes } from './routes.js';
import { offseasonView } from './service.js';
import { offseasonSettings } from './store.js';
import type { DraftReadinessProvider, OffseasonCalendarDto } from './types.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const handles: SaveHandle[] = [];
const apps: FastifyInstance[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const s of handles.splice(0)) if (s.sqlite.open) { if (s.sqlite.inTransaction) s.sqlite.exec('ROLLBACK'); s.close(); }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const draftDone: DraftReadinessProvider = (_s, year) => ({ year, complete: true, unresolvedPickIds: [] });

/** The real league on a file save, the day before the QO deadline (tomorrow advances). */
function fileSave(): { path: string; save: SaveHandle } {
  const dir = mkdtempSync(join(tmpdir(), 'nba-preflight-cache-'));
  dirs.push(dir);
  const path = join(dir, 'save.sqlite');
  const save = createSaveFromLeague(path, league, { name: 'Preflight cache', saveSeed: 41, userTeamId: 'CHI' });
  handles.push(save);
  save.db.update(saveMeta).set({ currentDate: '2027-06-28' }).run();
  save.db.update(season).set({ phase: 'PRE_FREE_AGENCY' }).where(eq(season.season, 2026)).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
    highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
    gameIds: [], highWins: 4, lowWins: 0, winnerTeamId: 'OKC' }).run();
  return { path, save };
}

function reopen(path: string): SaveHandle {
  const h = openSaveDb(path, { migrate: false, skipChecks: true });
  handles.push(h);
  return h;
}

function routes(save: SaveHandle) {
  const app = Fastify();
  apps.push(app);
  registerOffseasonRoutes(app, save, { draftReadiness: draftDone });
  const get = async () => (await app.inject({ method: 'GET', url: '/api/offseason' })).json() as { date: string; calendar: OffseasonCalendarDto };
  return { app, get };
}

const totalChanges = (s: SaveHandle) => s.sqlite.prepare('SELECT total_changes()').pluck().get() as number;
/** A fail-closed saved state: tomorrow's day throws on the malformed 2027 projection. */
function malformFinancials(s: SaveHandle) {
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...offseasonSettings(s), financials: { 2027: { malformed: true } as never } } } }).run();
}
const BLOCKED = { canAdvance: false, blockerCode: 'OFFSEASON_DAY_FAILED', retryable: false };
const OPEN = { canAdvance: true, blockerCode: null, retryable: false };

describe('readiness preflight cache', () => {
  it.each([-1024, 2048, -131072])('temporarily budgets preview pages and restores cache_size %s after rollback', original => {
    const { save } = fileSave();
    save.sqlite.pragma(`cache_size = ${original}`);
    const before = save.sqlite.serialize();
    let observed: number | undefined;
    const result = preflightOffseasonDay(save, (h, year) => {
      observed = h.sqlite.pragma('cache_size', { simple: true }) as number;
      return draftDone(h, year);
    });
    expect(result.ok).toBe(true);
    expect(observed).toBe(original === -131072 ? original : -65536);
    expect(save.sqlite.pragma('cache_size', { simple: true })).toBe(original);
    expect(save.sqlite.serialize()).toEqual(before);
  });

  it('restores the page budget after a failed preview as well', () => {
    const { save } = fileSave();
    save.sqlite.pragma('cache_size = -1024');
    const before = save.sqlite.serialize();
    const result = preflightOffseasonDay(save, () => { throw new Error('preview failure'); });
    expect(result).toMatchObject({ ok: false, code: 'OFFSEASON_DAY_FAILED', reason: 'preview failure' });
    expect(save.sqlite.pragma('cache_size', { simple: true })).toBe(-1024);
    expect(save.sqlite.serialize()).toEqual(before);
  });
  it('a repeated GET is a cache hit: no second day preview, and total_changes() is stable', async () => {
    const { save } = fileSave();
    const { get } = routes(save);
    const n0 = preflightPreviewCount();
    const first = await get();
    expect(first.calendar).toMatchObject(OPEN);
    expect(preflightPreviewCount()).toBe(n0 + 1);
    const changes = totalChanges(save);
    const second = await get();
    expect(second).toEqual(first);
    expect(preflightPreviewCount()).toBe(n0 + 1);
    expect(totalChanges(save)).toBe(changes);
  });

  it('caches a deterministic domain blocker, and a local mutation (a QO decision) invalidates it', async () => {
    const { save } = fileSave();
    const { app, get } = routes(save);
    malformFinancials(save);
    const n0 = preflightPreviewCount();
    expect((await get()).calendar).toMatchObject(BLOCKED);
    expect((await get()).calendar).toMatchObject(BLOCKED);
    expect(preflightPreviewCount()).toBe(n0 + 1); // the blocker was cached

    const pending = listQualifyingOffers(save, offseasonContext(save)).find(q => q.status === 'PENDING')!;
    const res = await app.inject({ method: 'POST', url: `/api/offseason/qualifying-offers/${pending.playerId}`, payload: { tender: false } });
    expect(res.statusCode).toBe(200);
    expect(preflightPreviewCount()).toBe(n0 + 2); // the POST's fresh view re-ran the day
    // A direct local write (no POST) invalidates as well.
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...offseasonSettings(save), financials: {} } } }).run();
    expect((await get()).calendar).toMatchObject(OPEN);
    expect(preflightPreviewCount()).toBe(n0 + 3);
  });

  it('a commit from a second connection on the same file invalidates (data_version)', async () => {
    const { path, save } = fileSave();
    const { get } = routes(save);
    expect((await get()).calendar).toMatchObject(OPEN);
    const other = reopen(path);
    malformFinancials(other);
    const n0 = preflightPreviewCount();
    expect((await get()).calendar).toMatchObject(BLOCKED);
    expect(preflightPreviewCount()).toBe(n0 + 1);
  });

  it('a date change invalidates: after advance the next day is previewed afresh', async () => {
    const { save } = fileSave();
    const { app, get } = routes(save);
    await get();
    const res = await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { result: { to: string } }).result.to).toBe('2027-06-29');
    // Reset the date by hand to the cached day: a different key from the cached one, so it must re-run.
    const n0 = preflightPreviewCount();
    save.db.update(saveMeta).set({ currentDate: '2027-06-28' }).run();
    await get();
    expect(preflightPreviewCount()).toBe(n0 + 1);
    expect((await get()).date).toBe('2027-06-28');
    expect(preflightPreviewCount()).toBe(n0 + 1);
  });

  it('reopening or restoring the save (a new connection) never sees the old entry', async () => {
    const { path, save } = fileSave();
    const snapshot = `${path}.snapshot`;
    save.sqlite.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
    await routes(save).get();
    save.close();

    const reopened = reopen(path);
    const n0 = preflightPreviewCount();
    expect((await routes(reopened).get()).calendar).toMatchObject(OPEN);
    expect(preflightPreviewCount()).toBe(n0 + 1);
    malformFinancials(reopened);
    expect((await routes(reopened).get()).calendar).toMatchObject(BLOCKED);
    reopened.close();

    // Restore: the snapshot (taken before the malformed write) replaces the file, then a fresh open.
    copyFileSync(snapshot, path);
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    const restored = reopen(path);
    const n1 = preflightPreviewCount();
    expect((await routes(restored).get()).calendar).toMatchObject(OPEN);
    expect(preflightPreviewCount()).toBe(n1 + 1);
  });

  it('no stale result survives an ambient transaction that is rolled back', () => {
    const { save } = fileSave();
    expect(offseasonView(save, draftDone).calendar).toMatchObject(OPEN);
    save.sqlite.exec('BEGIN');
    malformFinancials(save);
    const n0 = preflightPreviewCount();
    // Inside the ambient transaction: always previewed live, never read from or written to the cache.
    expect(offseasonView(save, draftDone).calendar).toMatchObject(BLOCKED);
    expect(offseasonView(save, draftDone).calendar).toMatchObject(BLOCKED);
    expect(preflightPreviewCount()).toBe(n0 + 2);
    save.sqlite.exec('ROLLBACK');
    // The rollback restored the open day without moving total_changes back: the view must say so.
    expect(offseasonView(save, draftDone).calendar).toMatchObject(OPEN);
  });
});

describe('readiness probe busy timeout', () => {
  it('fails fast and retryable while another connection holds BEGIN IMMEDIATE, is not cached, and restores busy_timeout', async () => {
    const { path, save } = fileSave();
    const { app, get } = routes(save);
    const normal = save.sqlite.pragma('busy_timeout', { simple: true }) as number;
    const normalCache = save.sqlite.pragma('cache_size', { simple: true }) as number;
    expect(normal).toBe(5000);
    const other = reopen(path);
    other.sqlite.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    const busy = await get();
    const elapsed = performance.now() - t0;
    expect(busy.calendar).toMatchObject({ canAdvance: false, blockerCode: 'SAVE_BUSY', retryable: true });
    expect(busy.calendar.reason).toMatch(/busy.*retry/i);
    expect(busy.calendar.reason).not.toMatch(/cannot advance/);
    expect(elapsed).toBeLessThan(250);
    expect(save.sqlite.pragma('busy_timeout', { simple: true })).toBe(normal);
    expect(save.sqlite.pragma('cache_size', { simple: true })).toBe(normalCache);

    const n0 = preflightPreviewCount();
    expect((await get()).calendar.blockerCode).toBe('SAVE_BUSY'); // still busy, asked again (not cached)
    expect(preflightPreviewCount()).toBe(n0 + 1);
    other.sqlite.exec('ROLLBACK');
    expect((await get()).calendar).toMatchObject(OPEN);
    expect(preflightPreviewCount()).toBe(n0 + 2);
    expect(save.sqlite.pragma('busy_timeout', { simple: true })).toBe(normal);

    // The real advance keeps the normal timeout and its own authoritative checks.
    const res = await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
    expect(res.statusCode).toBe(200);
  });
});
