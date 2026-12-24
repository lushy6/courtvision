import { migrateLargeNamespaces } from './save/namespaceStore.js';
import { registerExecutiveRoutes } from './executive/routes.js';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import {
  createBackup,
  exportSaveToBuffer,
  getLatestQuarantine,
  importSaveFromBuffer,
  listBackups,
  openSaveDb,
  quarantineSave,
  SaveError,
  saveMeta,
  verifySave,
  type SaveHandle,
} from '@nba/schema';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { buildApp } from './app.js';
import { createSaveFromLeague } from './save/newSave.js';
import { readOfficialSchedule, scheduleSourceOf } from './season/officialSchedule.js';
import { ensureSchedule } from './season/loop.js';
import { registerAdvanceRoute } from './season/advanceRoutes.js';
import { applyRealResults, readRealResults } from './season/realResults.js';
import { franchiseInfo, gameSettings, type FranchiseInfo, type GameSettings } from './save/gameSettings.js';
import { SaveReader } from './save/readModel.js';
import { isSandboxSave, materializeSandbox, quickStartFixturePath } from './sandbox/quickStart.js';
import { standings } from './season/views.js';

/**
 * The save host: owns a folder of franchise saves and serves the menu/save-manager routes. Every
 * other /api route is forwarded in-process to the `buildApp` instance of the loaded save, so the
 * game API itself stays unaware that saves can be switched.
 */

export interface SaveSummary {
  name: string;
  displayName: string;
  userTeamId: string | null;
  team: { id: string; city: string; name: string } | null;
  season: number;
  currentDate: string;
  phase: string;
  record: { wins: number; losses: number } | null;
  playtimeMs: number;
  lastPlayedAt: string | null;
  sizeBytes: number;
  loaded: boolean;
  restorePoints: number;
  /** Set when the file can't be read (corrupt, or from an incompatible build): a sentence for the player. */
  error?: string | undefined;
  /** Machine-readable reason, set together with `error`. */
  errorCode?: SaveProblem | undefined;
  /** Latest quarantine copy of a damaged save (the original file is never moved). */
  quarantineInfo?: {
    quarantinedAt: string;
    sha256: string;
    reason: string;
  } | undefined;
  availableBackup?: {
    id: string;
    createdAt: string;
    schemaVersion: number;
  } | null | undefined;
}

export interface RestorePoint { id: string; createdAt: string; currentDate: string; record: string | null; sizeBytes: number }

export interface SetupTeam {
  id: string; city: string; name: string; conference: string; division: string;
  payroll: number; capStatus: string; rosterCount: number;
  /** Mean overall of the top-8 rotation — the wizard's strength rating. */
  ovr: number;
  stars: { id: string; name: string; overall: number | null; positions: string[] }[];
}

/** `autoload`: a save name, `'@last'` for the last-played franchise (if it still exists), or null. */
export interface HostOptions {
  savesDir: string;
  leaguePath: string;
  autoload?: string | null | undefined;
  logger?: boolean | undefined;
  backupsDir?: string | undefined;
  quarantineDir?: string | undefined;
  /** Real-world calendar day (YYYY-MM-DD) for the "Today (real date)" start; injectable for tests. */
  today?: (() => string) | undefined;
  /** P11-5 official schedule file; new saves opt in only when this is set and the file checks out. */
  schedulePath?: string | undefined;
  /** Pre-baked Quick Start snapshot; defaults to quickstart-2026-27.sqlite next to the league file. */
  quickStartPath?: string | undefined;
}

export type SaveProblem = 'CORRUPT_SAVE' | 'SAVE_TOO_NEW' | 'UNREADABLE_SAVE';
const SAVE_ERROR_TEXT: Record<SaveProblem, string> = {
  CORRUPT_SAVE: 'This franchise file is damaged. It has not been changed; restore it from a verified backup.',
  SAVE_TOO_NEW: 'This franchise was saved by a newer version of the game. Update the game to open it; the file has not been changed.',
  UNREADABLE_SAVE: 'This franchise file cannot be read by this build. Choose another franchise or restore a healthy save point.',
};
/** Typed schema errors map to their code; anything else that stops a save opening is "unreadable". */
const saveErrorCode = (e: unknown): SaveProblem =>
  e instanceof HttpError && (e.code === 'CORRUPT_SAVE' || e.code === 'SAVE_TOO_NEW') ? e.code
    : e instanceof SaveError && e.code !== 'DUPLICATE_NAME' ? e.code
      : 'UNREADABLE_SAVE';
const BACKUP_RETENTION = 5;
const IMPORT_LIMIT = 256 * 1024 * 1024;
const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
/** Session name of the Quick Start sandbox. Fails NAME on purpose: no slot, rename, backup or delete route can reach it. */
const SANDBOX = '.quick-start';
const slugify = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'franchise';
const stamp = (date = new Date()) => date.toISOString().replace(/[:.]/g, '-');

class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) { super(message); }
}

export async function buildHost(opts: HostOptions): Promise<FastifyInstance> {
  const { savesDir, leaguePath } = opts;
  mkdirSync(savesDir, { recursive: true });
  const backupsDir = opts.backupsDir ?? join(dirname(savesDir), 'backups');
  const quarantineDir = opts.quarantineDir ?? join(savesDir, 'quarantine');
  mkdirSync(backupsDir, { recursive: true });
  mkdirSync(quarantineDir, { recursive: true });
  const fileOf = (name: string) => join(savesDir, `${name}.sqlite`);
  const restoreDir = (name: string) => join(savesDir, '.restore', name);
  const sandboxDir = join(savesDir, '.sandbox');
  const quickStartFixture = opts.quickStartPath ?? quickStartFixturePath(leaguePath);
  const pathOf = (name: string) => name === SANDBOX ? join(sandboxDir, 'quick-start.sqlite') : fileOf(name);

  let league: LeagueFile | null = null;
  const leagueFile = () => (league ??= JSON.parse(readFileSync(leaguePath, 'utf8')) as LeagueFile);

  let current: { name: string; save: SaveHandle; app: FastifyInstance; since: number } | null = null;

  // ── settings JSON helpers (save_meta.settings) ──
  const readSettings = (h: SaveHandle) => (h.db.select().from(saveMeta).get()?.settings ?? {}) as Record<string, unknown>;
  const writeSettings = (h: SaveHandle, patch: (s: Record<string, unknown>) => Record<string, unknown>) => {
    h.db.update(saveMeta).set({ settings: patch(readSettings(h)) }).run();
  };
  const patchFranchise = (h: SaveHandle, f: Partial<FranchiseInfo>) => writeSettings(h, (s) => ({ ...s, franchise: { ...(s.franchise as object ?? {}), ...f } }));

  /** Adds wall-clock time since the last flush to the loaded franchise's playtime. */
  const flushPlaytime = () => {
    if (!current) return;
    const now = Date.now();
    const info = franchiseInfo(readSettings(current.save), current.name);
    patchFranchise(current.save, { playtimeMs: info.playtimeMs + (now - current.since), lastPlayedAt: new Date(now).toISOString() });
    current.since = now;
  };
  const tick = setInterval(flushPlaytime, 60_000);
  tick.unref();

  function summarize(name: string, h: SaveHandle, loaded: boolean): SaveSummary {
    const reader = new SaveReader(h);
    const lg = reader.league();
    const team = lg.userTeamId ? reader.teams().find((t) => t.id === lg.userTeamId) ?? null : null;
    let record: SaveSummary['record'] = null;
    try {
      const row = standings(h).conferences.flatMap((c) => c.rows).find((r) => r.teamId === lg.userTeamId);
      if (row) record = { wins: row.wins, losses: row.losses };
    } catch { /* saves from builds without a schedule */ }
    const settings = readSettings(h);
    const info = franchiseInfo(settings, team ? `${team.city} ${team.name}` : name);
    return {
      name, displayName: info.displayName, userTeamId: lg.userTeamId,
      team: team ? { id: team.id, city: team.city, name: team.name } : null,
      season: lg.season, currentDate: lg.currentDate, phase: lg.phase, record,
      playtimeMs: info.playtimeMs + (loaded && current ? Date.now() - current.since : 0),
      lastPlayedAt: info.lastPlayedAt,
      sizeBytes: statSync(pathOf(name)).size, loaded,
      restorePoints: listRestorePoints(name).length,
    };
  }

  function withSave<T>(name: string, fn: (h: SaveHandle, loaded: boolean) => T): T {
    if (current?.name === name) return fn(current.save, true);
    const h = openSaveDb(fileOf(name), { migrate: false, backupsDir });
    try { return fn(h, false); } finally { h.close(); }
  }

  /** Listing is read-only: it reports a damaged save and the newest verified backup, but never quarantines or restores. */
  function listSaves(): SaveSummary[] {
    const names = readdirSync(savesDir).filter((f) => f.endsWith('.sqlite')).map((f) => f.slice(0, -'.sqlite'.length)).filter((n) => NAME.test(n));
    return names.map((name): SaveSummary => {
      try { return withSave(name, (h, loaded) => summarize(name, h, loaded)); } catch (e) {
        const errorCode = saveErrorCode(e);
        const available = errorCode === 'SAVE_TOO_NEW' ? undefined : listBackups(name, backupsDir).find((b) => b.verified);
        const q = getLatestQuarantine(name, quarantineDir);
        return {
          name, displayName: name, userTeamId: null, team: null, season: 0, currentDate: '', phase: '', record: null, playtimeMs: 0, lastPlayedAt: null,
          sizeBytes: existsSync(fileOf(name)) ? statSync(fileOf(name)).size : 0, loaded: false, restorePoints: listRestorePoints(name).length,
          error: SAVE_ERROR_TEXT[errorCode], errorCode,
          quarantineInfo: q ? { quarantinedAt: q.quarantinedAt, sha256: q.sha256, reason: q.reason } : undefined,
          // A too-new save is never offered a restore: replacing it would modify a file from a newer build.
          availableBackup: available ? { id: available.id, createdAt: available.createdAt, schemaVersion: available.schemaVersion } : null,
        };
      }
    }).sort((a, b) => (b.lastPlayedAt ?? '').localeCompare(a.lastPlayedAt ?? '') || a.displayName.localeCompare(b.displayName));
  }

  function requireSave(name: string) {
    if (!NAME.test(name) || !existsSync(fileOf(name))) throw new HttpError(404, 'SAVE_NOT_FOUND', `No save named ${name}`);
  }

  async function unload() {
    if (!current) return;
    flushPlaytime();
    const c = current; current = null;
    await c.app.close();
    c.save.close();
  }

  async function prepareSave(path: string, open: { backupBeforeMigrate?: boolean } = {}) {
    let save: SaveHandle | undefined;
    let app: FastifyInstance | undefined;
    try {
      save = openSaveDb(path, { backupsDir, backupBeforeMigrate: open.backupBeforeMigrate ?? true });
      // An empty SQLite file is not a franchise, even if it can be opened and migrated.
      new SaveReader(save).league();
      // Rewriting a legacy settings row is a save write: take a verified backup first (never write saves/ without one).
      const opened = save;
      migrateLargeNamespaces(opened, ['publicStatsSource', 'allStar'], () => { createBackup({ savePath: path, sqlite: opened.sqlite, backupsDir, retention: BACKUP_RETENTION }); });
      // The configured league file is the only source that can recover pick conditions for older saves.
      app = buildApp(save, { logger: false, pickSourcePath: leaguePath, ...(opts.schedulePath ? { schedulePath: opts.schedulePath } : {}) });
      await app.ready();
      return { save, app };
    } catch (error) {
      await app?.close();
      save?.close();
      const code = saveErrorCode(error);
      throw new HttpError(422, code, SAVE_ERROR_TEXT[code]);
    }
  }

  async function load(name: string) {
    requireSave(name);
    if (current?.name === name) return;
    let next: { save: SaveHandle; app: FastifyInstance };
    try {
      next = await prepareSave(fileOf(name));
    } catch (err) {
      // Only a damaged file is quarantined, as a copy: the original stays where it is. A too-new save
      // (or one this build merely can't use) is left completely alone.
      if (err instanceof HttpError && err.code === 'CORRUPT_SAVE' && existsSync(fileOf(name))) {
        try { quarantineSave(fileOf(name), quarantineDir, 'CORRUPT_SAVE: failed open-time check on load'); } catch { /* best effort; the load still fails safely */ }
      }
      throw err;
    }
    try {
      patchFranchise(next.save, { lastPlayedAt: new Date().toISOString() });
      const sessionFile = join(savesDir, '.session.json');
      writeFileSync(`${sessionFile}.tmp`, JSON.stringify({ last: name }));
      renameSync(`${sessionFile}.tmp`, sessionFile);
      await unload();
      current = { name, ...next, since: Date.now() };
    } catch (error) {
      await next.app.close();
      next.save.close();
      throw error;
    }
  }

  /** Quick Start: copy the static snapshot and open it. Never touches .session.json, slots or backups. */
  async function startSandbox() {
    // The open sandbox file must be closed before it can be replaced (Windows file locks).
    if (current?.name === SANDBOX) await unload();
    const path = materializeSandbox(quickStartFixture, sandboxDir);
    const next = await prepareSave(path, { backupBeforeMigrate: false });
    if (!isSandboxSave(next.save)) { await next.app.close(); next.save.close(); throw new HttpError(500, 'BAD_SANDBOX', 'Quick Start snapshot is not flagged as a sandbox.'); }
    try { await unload(); current = { name: SANDBOX, ...next, since: Date.now() }; }
    catch (error) { await next.app.close(); next.save.close(); throw error; }
  }

  async function restoreSave(name: string, backupId?: string): Promise<SaveSummary> {
    if (!NAME.test(name)) throw new HttpError(400, 'BAD_NAME', 'Invalid save name');
    const verifiedBackups = listBackups(name, backupsDir).filter((b) => b.verified);
    if (verifiedBackups.length === 0) {
      throw new HttpError(404, 'NO_VERIFIED_BACKUP', `No verified backups found for ${name}`);
    }
    const backup = backupId ? verifiedBackups.find((b) => b.id === backupId) : verifiedBackups[0];
    if (!backup) {
      throw new HttpError(404, 'BACKUP_NOT_FOUND', `Backup ${backupId} not found or failed verification`);
    }

    const target = fileOf(name);
    const wasLoaded = current?.name === name;
    const targetState = !existsSync(target) || wasLoaded ? 'ok' as const
      : (() => { try { verifySave(target); return 'ok' as const; } catch (e) { return saveErrorCode(e); } })();
    // A save from a newer build is never replaced.
    if (targetState === 'SAVE_TOO_NEW') throw new HttpError(409, 'SAVE_TOO_NEW', SAVE_ERROR_TEXT.SAVE_TOO_NEW);

    // Dot-prefixed so a crash mid-restore never leaves something the save list would pick up.
    const staged = join(savesDir, `.${name}.restore-${randomUUID()}.sqlite`);
    try {
      // Stage first: preserving the current file below may prune old backups, including this one.
      copyFileSync(backup.sqlitePath, staged);
      if (sha256File(staged) !== backup.backupSha256) throw new HttpError(422, 'CORRUPT_SAVE', 'The backup changed while it was being restored.');
      // Migrates an older backup and proves it opens as a franchise. No pre-migration backup of the
      // staging copy: the chosen backup itself is that copy.
      const verified = await prepareSave(staged, { backupBeforeMigrate: false });
      await verified.app.close();
      verified.save.close();

      // Preserve what is being replaced: a healthy save gets a fresh backup, a damaged one a quarantine copy.
      if (existsSync(target)) {
        if (wasLoaded) {
          flushPlaytime();
          createBackup({ savePath: target, sqlite: current!.save.sqlite, backupsDir, retention: BACKUP_RETENTION });
        } else if (targetState === 'ok') {
          createBackup({ savePath: target, backupsDir, retention: BACKUP_RETENTION });
        } else {
          quarantineSave(target, quarantineDir, `${targetState}: replaced by explicit restore of backup ${backup.id}`);
        }
      }

      if (wasLoaded) await unload();
      for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true }); // already preserved above
      renameSync(staged, target);

      // Round-trip check: an independent connection reopens the restored file from disk.
      verifySave(target, { full: true });
      openSaveDb(target, { migrate: false }).close();

      if (wasLoaded) await load(name);
      return withSave(name, (h, loaded) => summarize(name, h, loaded));
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${staged}${suffix}`, { force: true });
    }
  }

  // ── restore points (manual "Save" = consistent snapshot via VACUUM INTO) ──
  function listRestorePoints(name: string): RestorePoint[] {
    const dir = restoreDir(name);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
      try {
        const meta = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Omit<RestorePoint, 'sizeBytes'>;
        if (!meta || typeof meta.id !== 'string' || meta.id !== f.slice(0, -5) || !/^[A-Za-z0-9_-]+$/.test(meta.id)
          || typeof meta.createdAt !== 'string' || !Number.isFinite(Date.parse(meta.createdAt))
          || typeof meta.currentDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(meta.currentDate)
          || !(meta.record === null || typeof meta.record === 'string')) return [];
        const file = join(dir, `${meta.id}.sqlite`);
        return [{ ...meta, sizeBytes: existsSync(file) ? statSync(file).size : 0 }];
      } catch { return []; } // One damaged sidecar must not hide every healthy franchise or snapshot.
    }).filter((p) => p.sizeBytes > 0).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function createRestorePoint(): RestorePoint {
    if (!current) throw new HttpError(409, 'NO_SAVE', 'No franchise loaded');
    if (current.name === SANDBOX) throw new HttpError(409, 'SANDBOX', 'Quick Start is a sandbox: it cannot be saved. Start a new franchise to keep progress.');
    flushPlaytime();
    const { name, save } = current;
    const dir = restoreDir(name); mkdirSync(dir, { recursive: true });
    let createdAt = new Date();
    let id = stamp(createdAt);
    while (existsSync(join(dir, `${id}.sqlite`)) || existsSync(join(dir, `${id}.json`))) {
      createdAt = new Date(createdAt.getTime() + 1);
      id = stamp(createdAt);
    }
    save.sqlite.prepare('VACUUM INTO ?').run(join(dir, `${id}.sqlite`));
    const s = summarize(name, save, true);
    const point = { id, createdAt: createdAt.toISOString(), currentDate: s.currentDate, record: s.record ? `${s.record.wins}-${s.record.losses}` : null };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(point));
    // Rotate: keep the newest N, per the franchise's setting.
    const keep = gameSettings(readSettings(save)).restorePoints;
    for (const old of listRestorePoints(name).slice(keep)) {
      rmSync(join(dir, `${old.id}.sqlite`), { force: true }); rmSync(join(dir, `${old.id}.json`), { force: true });
    }
    return { ...point, sizeBytes: statSync(join(dir, `${id}.sqlite`)).size };
  }

  const removeFiles = (name: string) => {
    for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm']) rmSync(join(savesDir, `${name}${suffix}`), { force: true });
  };

  // ── preview league for the New Franchise wizard (built once, in memory) ──
  type StartOption = { id: string; label: string; date: string; simulateFrom?: string };
  let preview: { teams: SetupTeam[]; startOptions: StartOption[]; seasonEnd: string | null } | null = null;
  /** The real-world date on this machine (local calendar day). */
  const realToday = opts.today ?? (() => new Date().toLocaleDateString('en-CA'));
  /**
   * Start choices: opening night, the dataset's real-results date, and (when the real calendar is past
   * the dataset and still inside the regular season) today's real date, reached by simulating the gap.
   */
  function setup() {
    const base = setupBase();
    const results = opts.schedulePath ? readRealResults(join(dirname(opts.schedulePath), 'results-2026-27.json')) : undefined;
    const realSnapshot = results?.season === leagueFile().meta.season ? results : undefined;
    const startOptions = realSnapshot ? base.startOptions.map(o => o.id === 'today'
      ? { id: 'today', label: `Real final scores through ${realSnapshot.through}`, date: realSnapshot.through } : o) : base.startOptions;
    const today = realToday();
    const asOf = startOptions.find((o) => o.id === 'today')?.date;
    const extra: StartOption[] = asOf && today > asOf && (!base.seasonEnd || today <= base.seasonEnd)
      ? [{ id: 'real-today', label: 'Today (real date)', date: today, simulateFrom: asOf }] : [];
    return { ...base, startOptions: [...startOptions, ...extra] };
  }
  function setupBase() {
    if (preview) return preview;
    const lf = leagueFile();
    const h = createSaveFromLeague(':memory:', lf, { name: 'preview', saveSeed: 1 });
    try {
      const reader = new SaveReader(h);
      const lg = reader.league();
      const teams = reader.teams().map((t) => {
        const roster = reader.roster(t.id)?.players ?? [];
        const rated = roster.filter((p) => p.overall !== null).sort((a, b) => (b.overall ?? 0) - (a.overall ?? 0));
        const top8 = rated.slice(0, 8);
        return {
          id: t.id, city: t.city, name: t.name, conference: t.conference, division: t.division,
          payroll: t.payroll, capStatus: t.capStatus, rosterCount: t.rosterCount,
          ovr: top8.length ? Math.round(top8.reduce((n, p) => n + (p.overall ?? 0), 0) / top8.length) : 0,
          stars: rated.slice(0, 3).map((p) => ({ id: p.id, name: p.name, overall: p.overall, positions: p.positions })),
        };
      });
      const opening = lg.keyDates.regularSeasonStart;
      const startOptions: StartOption[] = [
        ...(opening && opening < lf.meta.asOf ? [{ id: 'opening-night', label: 'Opening night', date: opening }] : []),
        { id: 'today', label: 'Latest real results', date: lf.meta.asOf },
      ];
      return (preview = { teams, startOptions, seasonEnd: lg.keyDates.regularSeasonEnd ?? null });
    } finally { h.close(); }
  }

  // ── HTTP ──
  const host = Fastify({ logger: opts.logger ?? false });
  // Reserve the franchise before body parsing: a bodyless Load must not overtake an Advance whose
  // JSON is still being parsed. Release in the handler's finally, with hooks for early errors/aborts.
  let operations: Promise<unknown> = Promise.resolve();
  const turns = new WeakMap<FastifyRequest, { release(): void; handling: boolean }>();
  host.addHook('onRequest', async (request) => {
    const previous = operations;
    let unlock!: () => void;
    operations = new Promise<void>((resolve) => { unlock = resolve; });
    const release = () => { void previous.then(unlock); };
    turns.set(request, { release, handling: false });
    await previous;
    if (request.raw.aborted) { release(); throw new HttpError(400, 'REQUEST_ABORTED', 'Request cancelled.'); }
  });
  const releaseEarly = (request: FastifyRequest) => {
    const turn = turns.get(request);
    if (turn && !turn.handling) turn.release();
  };
  host.addHook('onResponse', async (request) => { releaseEarly(request); });
  host.addHook('onError', async (request) => { releaseEarly(request); });
  host.addHook('onRequestAbort', async (request) => { releaseEarly(request); });
  const serialized = new WeakSet<object>();
  host.addHook('onRoute', (route) => {
    const handler = route.handler;
    if (serialized.has(handler)) return; // Fastify also registers an automatic HEAD handler for GET.
    const wrapped: typeof handler = async function (request, reply) {
      const turn = turns.get(request)!;
      turn.handling = true;
      try { return await handler.call(this, request, reply); }
      finally { turn.handling = false; turn.release(); }
    };
    serialized.add(wrapped);
    route.handler = wrapped;
  });
  host.addHook('onSend', async (_req, reply) => { reply.header('access-control-allow-origin', '*'); });
  host.setErrorHandler((error, _req, reply) => {
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: error.code, message: error.message });
    if (error instanceof SaveError) {
      const status = error.code === 'DUPLICATE_NAME' ? 409 : 422;
      return reply.code(status).send({ statusCode: status, error: error.code, message: error.code === 'DUPLICATE_NAME' ? error.message : SAVE_ERROR_TEXT[error.code] });
    }
    return reply.send(error);
  });

  registerExecutiveRoutes(host, { path: join(dirname(savesDir), 'executive.sqlite'), currentSave: () => current?.save ?? null });

  host.get('/api/health', async () => ({ ok: true, loaded: current?.name ?? null }));
  host.get('/api/session', async () => {
    return { loaded: current?.name ?? null, last: lastPlayed(), sandbox: current?.name === SANDBOX, quickStart: existsSync(quickStartFixture) };
  });
  host.get('/api/saves', async () => listSaves());
  host.get('/api/setup', async () => setup());

  host.post<{ Body: { displayName?: string; teamId?: string; startOption?: string; seed?: number; game?: Partial<GameSettings> } }>('/api/saves', async (req, reply) => {
    const b = req.body ?? {};
    const displayName = typeof b.displayName === 'string' ? b.displayName.trim().slice(0, 60) : '';
    if (!displayName) throw new HttpError(400, 'BAD_NAME', 'Give the franchise a name.');
    const s = setup();
    const team = s.teams.find((t) => t.id === (typeof b.teamId === 'string' ? b.teamId.toUpperCase() : ''));
    if (!team) throw new HttpError(400, 'BAD_TEAM', 'Choose a team.');
    const start = s.startOptions.find((o) => o.id === b.startOption) ?? s.startOptions.at(-1)!;
    let name = slugify(displayName);
    for (let i = 2; existsSync(fileOf(name)); i++) name = `${slugify(displayName).slice(0, 36)}-${i}`;
    const seed = Number.isInteger(b.seed) && b.seed! >= 0 && b.seed! <= 0xffffffff ? b.seed! : Math.floor(Math.random() * 0xffffffff);
    const h = createSaveFromLeague(fileOf(name), leagueFile(), { name, saveSeed: seed, startDate: start.simulateFrom ?? start.date, userTeamId: team.id });
    try {
      // P11-5: new franchises play the League's published schedule when its checksummed file is present.
      const official = opts.schedulePath ? readOfficialSchedule(opts.schedulePath) : undefined;
      const scheduleSource = official && official.season === leagueFile().meta.season ? scheduleSourceOf(official) : undefined;
      writeSettings(h, (st) => ({ ...st, game: gameSettings({ game: b.game ?? {} }), franchise: { displayName, playtimeMs: 0, lastPlayedAt: new Date().toISOString() }, ...(scheduleSource ? { scheduleSource } : {}) }));
      // Real results are applied only here, at creation, never on load/restore of an existing save.
      const results = opts.schedulePath ? readRealResults(join(dirname(opts.schedulePath), 'results-2026-27.json')) : undefined;
      if (results && scheduleSource && start.id !== 'opening-night') {
        h.sqlite.transaction(() => {
          ensureSchedule(h, { schedulePath: opts.schedulePath! });
          applyRealResults(h, results);
        })();
      }
    } finally { h.close(); }
    await load(name);
    // "Today (real date)": play the league forward day by day from the real-results snapshot to today.
    if (start.simulateFrom && current) {
      for (let i = 0; i < 200; i++) {
        const lg = (await current.app.inject({ method: 'GET', url: '/api/league' })).json() as { currentDate?: string };
        if (!lg.currentDate || lg.currentDate >= start.date) break;
        const step = await current.app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'day' } });
        if (step.statusCode >= 400) break; // e.g. a roster needs the user's attention: start there instead
      }
    }
    return reply.code(201).send(summarize(name, current!.save, true));
  });

  host.post<{ Params: { name: string } }>('/api/saves/:name/load', async (req) => {
    await load(req.params.name);
    return summarize(req.params.name, current!.save, true);
  });
  host.post('/api/sandbox/quick-start', async (_req, reply) => {
    if (!existsSync(quickStartFixture)) throw new HttpError(409, 'NO_QUICKSTART', 'Quick Start is not installed in this build.');
    await startSandbox();
    return reply.code(201).send(summarize(SANDBOX, current!.save, true));
  });
  host.post('/api/session/unload', async () => { await unload(); return { loaded: null }; });

  host.patch<{ Params: { name: string }; Body: { displayName?: string } }>('/api/saves/:name', async (req) => {
    requireSave(req.params.name);
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().slice(0, 60) : '';
    if (!displayName) throw new HttpError(400, 'BAD_NAME', 'Name cannot be empty.');
    return withSave(req.params.name, (h, loaded) => { patchFranchise(h, { displayName }); return summarize(req.params.name, h, loaded); });
  });

  host.post<{ Params: { name: string } }>('/api/saves/:name/duplicate', async (req, reply) => {
    const src = req.params.name; requireSave(src);
    const base = `${src.slice(0, 40)}-copy`;
    let name = base; for (let i = 2; existsSync(fileOf(name)); i++) name = `${base}-${i}`;
    withSave(src, (h) => { h.sqlite.prepare('VACUUM INTO ?').run(fileOf(name)); });
    const copy = openSaveDb(fileOf(name), { migrate: false });
    try {
      const info = franchiseInfo(readSettings(copy), src);
      patchFranchise(copy, { displayName: `${info.displayName} (copy)`.slice(0, 60) });
      return reply.code(201).send(summarize(name, copy, false));
    } finally { copy.close(); }
  });

  host.delete<{ Params: { name: string } }>('/api/saves/:name', async (req) => {
    requireSave(req.params.name);
    if (current?.name === req.params.name) await unload();
    removeFiles(req.params.name);
    rmSync(restoreDir(req.params.name), { recursive: true, force: true });
    return { deleted: req.params.name };
  });

  host.get<{ Params: { name: string } }>('/api/saves/:name/restore-points', async (req) => { requireSave(req.params.name); return listRestorePoints(req.params.name); });
  host.post('/api/session/save', async (_req, reply) => reply.code(201).send(createRestorePoint()));
  host.post<{ Params: { name: string; id: string } }>('/api/saves/:name/restore-points/:id/restore', async (req) => {
    const { name, id } = req.params; requireSave(name);
    const point = listRestorePoints(name).find((p) => p.id === id);
    if (!point) throw new HttpError(404, 'RESTORE_POINT_NOT_FOUND', 'That restore point no longer exists.');
    const staged = join(restoreDir(name), `${randomUUID()}.pending`);
    const wasLoaded = current?.name === name;
    try {
      copyFileSync(join(restoreDir(name), `${id}.sqlite`), staged);
      const verified = await prepareSave(staged);
      await verified.app.close();
      verified.save.close();
      // Validation finishes before the original is closed or replaced. Inactive restores leave the
      // current franchise alone. Opening/closing the target also checkpoints any leftover WAL.
      if (wasLoaded) await unload();
      else { try { withSave(name, () => undefined); } catch { /* Restoring can repair a corrupt original. */ } }
      renameSync(staged, fileOf(name));
      for (const suffix of ['-wal', '-shm']) rmSync(`${fileOf(name)}${suffix}`, { force: true });
      if (wasLoaded) await load(name);
      return withSave(name, (h, loaded) => summarize(name, h, loaded));
    } catch (error) {
      if (wasLoaded && !current) await load(name);
      throw error;
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${staged}${suffix}`, { force: true });
    }
  });

  host.get<{ Params: { name: string } }>('/api/saves/:name/backups', async (req) => {
    if (!NAME.test(req.params.name)) throw new HttpError(400, 'BAD_NAME', 'Invalid save name');
    return listBackups(req.params.name, backupsDir);
  });

  // Backups are explicit (and automatic before a migration); restore is always an explicit request.
  host.post<{ Params: { name: string } }>('/api/saves/:name/backup', async (req, reply) => {
    requireSave(req.params.name);
    const loaded = current?.name === req.params.name;
    if (loaded) flushPlaytime();
    const manifest = createBackup({ savePath: fileOf(req.params.name), sqlite: loaded ? current!.save.sqlite : undefined, backupsDir, retention: BACKUP_RETENTION });
    return reply.code(201).send(manifest);
  });

  host.post<{ Params: { name: string }; Body?: { backupId?: unknown } }>('/api/saves/:name/restore', async (req) => {
    const backupId = req.body?.backupId;
    if (backupId !== undefined && typeof backupId !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'backupId must be a string.');
    return restoreSave(req.params.name, backupId);
  });

  host.get<{ Params: { name: string } }>('/api/saves/:name/export', async (req, reply) => {
    requireSave(req.params.name);
    const save = current?.name === req.params.name ? current.save.sqlite : undefined;
    const buffer = exportSaveToBuffer({ savePath: fileOf(req.params.name), sqlite: save });
    reply.header('content-type', 'application/octet-stream');
    reply.header('content-disposition', `attachment; filename="${req.params.name}.nbaexport"`);
    return reply.send(buffer);
  });

  // Import takes the package as raw bytes (`application/octet-stream`, name in `?name=`) or as
  // JSON `{ name, data: base64 }`. Only this route accepts large bodies.
  host.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: IMPORT_LIMIT }, (_req, body, done) => { done(null, body); });
    scope.post<{ Querystring: { name?: string }; Body?: Buffer | { name?: unknown; data?: unknown } }>('/api/saves/import', { bodyLimit: IMPORT_LIMIT }, async (req, reply) => {
      const body = req.body;
      let buffer: Buffer;
      let name: unknown = req.query.name;
      if (Buffer.isBuffer(body)) buffer = body;
      else if (body && typeof body.data === 'string') { buffer = Buffer.from(body.data, 'base64'); name = body.name ?? name; }
      else throw new HttpError(400, 'BAD_REQUEST', 'Choose a save package to import.');
      if (typeof name !== 'string' || !NAME.test(name)) throw new HttpError(400, 'BAD_NAME', 'Use lowercase letters, numbers, - or _ for the new save name.');
      const imported = importSaveFromBuffer(buffer, savesDir, { newName: name });
      return reply.code(201).send(withSave(imported.name, (h, loaded) => summarize(imported.name, h, loaded)));
    });
  });

  host.get('/api/game-settings', async () => {
    if (!current) throw new HttpError(409, 'NO_SAVE', 'No franchise loaded');
    const s = readSettings(current.save);
    return { game: gameSettings(s), franchise: franchiseInfo(s, current.name) };
  });
  host.put<{ Body: Partial<GameSettings> }>('/api/game-settings', async (req) => {
    if (!current) throw new HttpError(409, 'NO_SAVE', 'No franchise loaded');
    const next = gameSettings({ game: { ...gameSettings(readSettings(current.save)), ...(req.body ?? {}) } });
    writeSettings(current.save, (s) => ({ ...s, game: next }));
    return { game: next };
  });

  registerAdvanceRoute(host, () => current?.save, true, (request) => turns.get(request)?.release());

  // Everything else belongs to the loaded franchise's game API.
  host.all('/api/*', async (req, reply) => {
    if (!current) throw new HttpError(409, 'NO_SAVE', 'No franchise loaded');
    const headers = { ...req.headers };
    delete headers.host; delete headers['content-length']; delete headers.connection;
    const res = await current.app.inject({
      method: req.method as 'GET', url: req.url, headers,
      ...(req.body !== undefined ? { payload: typeof req.body === 'string' ? req.body : JSON.stringify(req.body) } : {}),
    });
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined && !['content-length', 'transfer-encoding', 'connection'].includes(k)) reply.header(k, v);
    }
    return reply.code(res.statusCode).send(res.rawPayload);
  });

  host.addHook('onClose', async () => { clearInterval(tick); await operations; await unload(); });

  const lastPlayed = () => {
    const f = join(savesDir, '.session.json');
    try {
      const last: unknown = existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as { last?: unknown })?.last : undefined;
      return typeof last === 'string' && NAME.test(last) && existsSync(fileOf(last)) ? last : null;
    } catch { return null; }
  };
  const initial = opts.autoload === '@last' ? lastPlayed() : opts.autoload;
  if (initial) {
    try { await load(initial); }
    catch (error) {
      if (opts.autoload !== '@last') { await host.close(); throw error; }
      host.log.warn({ err: error }, 'Last-played franchise unavailable; starting at the menu');
    }
  }
  return host;
}
