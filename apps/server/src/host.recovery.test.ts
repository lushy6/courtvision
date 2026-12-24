import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openSaveDb, SCHEMA_VERSION } from '@nba/schema';
import { buildHost, type SaveSummary } from './host.js';
import { DEFAULT_LEAGUE } from './paths.js';

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('save host recovery and quarantine', { timeout: 30_000 }, () => {
  let fixtureDir: string;
  let dir: string;
  let backupsDir: string;
  let quarantineDir: string;
  let host: FastifyInstance;

  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: object) =>
    host.inject({ method, url: `/api${path}`, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'nba-recovery-fixture-'));
    const seed = await buildHost({ savesDir: fixtureDir, leaguePath: DEFAULT_LEAGUE });
    try {
      const created = await seed.inject({
        method: 'POST',
        url: '/api/saves',
        payload: { displayName: 'Primary', teamId: 'BOS', startOption: 'opening-night', seed: 7 },
      });
      expect(created.statusCode).toBe(201);
    } finally {
      await seed.close();
    }
  }, 30_000);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nba-recovery-test-'));
    backupsDir = join(dir, 'backups');
    quarantineDir = join(dir, 'quarantine');
    copyFileSync(join(fixtureDir, 'primary.sqlite'), join(dir, 'fragile.sqlite'));
    host = await buildHost({
      savesDir: dir,
      backupsDir,
      quarantineDir,
      leaguePath: DEFAULT_LEAGUE,
      autoload: null,
    });
  });

  afterEach(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('quarantines a copy of a corrupt save, recording its hash, and leaves the original untouched', async () => {
    const corruptBytes = Buffer.from('corrupt non-sqlite payload for quarantine testing');
    const expectedHash = createHash('sha256').update(corruptBytes).digest('hex');
    writeFileSync(join(dir, 'corrupt.sqlite'), corruptBytes);

    const listed = (await call('GET', '/saves')).json<SaveSummary[]>().find((s) => s.name === 'corrupt');
    expect(listed?.errorCode).toBe('CORRUPT_SAVE');
    expect(listed?.error).toMatch(/damaged/);
    expect(existsSync(quarantineDir) ? readdirSync(quarantineDir) : []).toEqual([]); // listing never quarantines

    const loadRes = await call('POST', '/saves/corrupt/load');
    expect(loadRes.statusCode).toBe(422);
    expect(loadRes.json().error).toBe('CORRUPT_SAVE');
    expect(readFileSync(join(dir, 'corrupt.sqlite'))).toEqual(corruptBytes);
    expect((await call('POST', '/saves/corrupt/load')).statusCode).toBe(422);
    expect(readdirSync(quarantineDir).filter((f) => f.endsWith('.json'))).toHaveLength(1); // same bytes, one record
    const relisted = (await call('GET', '/saves')).json<SaveSummary[]>().find((s) => s.name === 'corrupt');
    expect(relisted?.quarantineInfo?.sha256).toBe(expectedHash);
    expect(relisted?.availableBackup).toBeNull();

    // Quarantine folder should now contain the quarantined file and its metadata
    expect(existsSync(quarantineDir)).toBe(true);
    const quarantineFiles = readdirSync(quarantineDir);
    const sqliteQuarantine = quarantineFiles.find((f) => f.startsWith('corrupt-') && f.endsWith('.sqlite'));
    const jsonQuarantine = quarantineFiles.find((f) => f.startsWith('corrupt-') && f.endsWith('.json'));

    expect(sqliteQuarantine).toBeDefined();
    expect(jsonQuarantine).toBeDefined();

    // Verify original bytes were preserved
    const quarantinedContent = readFileSync(join(quarantineDir, sqliteQuarantine!));
    expect(quarantinedContent).toEqual(corruptBytes);

    // Verify hash and details recorded
    const meta = JSON.parse(readFileSync(join(quarantineDir, jsonQuarantine!), 'utf8')) as {
      saveName: string;
      sha256: string;
      sizeBytes: number;
      reason: string;
    };
    expect(meta.saveName).toBe('corrupt');
    expect(meta.sha256).toBe(expectedHash);
    expect(meta.sizeBytes).toBe(corruptBytes.length);

    // Verify restoring was NOT automatic
    const session = await call('GET', '/session');
    expect(session.json().loaded).toBeNull();
  });

  it('offers restore from newest verified backup and executes round-trip restore with second reopen', async () => {
    // 1. Create a verified backup while healthy
    const backupRes = await call('POST', '/saves/fragile/backup');
    expect(backupRes.statusCode).toBe(201);
    const backupManifest = backupRes.json() as { id: string; backupSha256: string };
    expect(backupManifest.id).toBeDefined();

    // 2. Corrupt the save on disk
    const corruptBytes = Buffer.from('corrupted fragile franchise data');
    writeFileSync(join(dir, 'fragile.sqlite'), corruptBytes);

    // 3. GET /saves reports the error and offers restore from the verified backup
    const savesRes = await call('GET', '/saves');
    expect(savesRes.statusCode).toBe(200);
    const saves = savesRes.json<SaveSummary[]>();
    const fragileSummary = saves.find((s) => s.name === 'fragile');
    expect(fragileSummary).toBeDefined();
    expect(fragileSummary?.errorCode).toBe('CORRUPT_SAVE');
    expect(fragileSummary?.availableBackup).toBeDefined();
    expect(fragileSummary?.availableBackup?.id).toBe(backupManifest.id);

    // 4. Load refuses without automatic restore
    const loadAttempt = await call('POST', '/saves/fragile/load');
    expect(loadAttempt.statusCode).toBe(422);
    expect((await call('GET', '/session')).json().loaded).toBeNull();
    expect(readFileSync(join(dir, 'fragile.sqlite'))).toEqual(corruptBytes);

    // 5. Explicit restore from the verified backup
    const restoreRes = await call('POST', '/saves/fragile/restore');
    expect(restoreRes.statusCode).toBe(200);
    const restoredSummary = restoreRes.json<SaveSummary>();
    expect(restoredSummary.name).toBe('fragile');
    expect(restoredSummary.error).toBeUndefined();
    // The damaged bytes that were replaced are kept in quarantine; no staging files are left behind.
    const kept = readdirSync(quarantineDir).filter((f) => f.endsWith('.sqlite')).map((f) => readFileSync(join(quarantineDir, f)));
    expect(kept).toContainEqual(corruptBytes);
    expect(readdirSync(dir).filter((f) => f.includes('.restore-'))).toEqual([]);

    // 6. Round-trip verification: reopen with a second independent connection on disk
    const secondHandle = openSaveDb(join(dir, 'fragile.sqlite'));
    try {
      expect(secondHandle.sqlite.pragma('quick_check', { simple: true })).toBe('ok');
      expect(secondHandle.sqlite.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      secondHandle.close();
    }

    // 7. Loading the restored franchise now succeeds
    const loadSuccess = await call('POST', '/saves/fragile/load');
    expect(loadSuccess.statusCode).toBe(200);
    expect((await call('GET', '/session')).json().loaded).toBe('fragile');
  });

  it('never quarantines, backs up, restores over or otherwise touches a save from a newer build', async () => {
    expect((await call('POST', '/saves/fragile/backup')).statusCode).toBe(201);
    const db = new Database(join(dir, 'fragile.sqlite'));
    db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    const before = readFileSync(join(dir, 'fragile.sqlite'));
    const backupsBefore = readdirSync(join(backupsDir, 'fragile')).sort();

    const listed = (await call('GET', '/saves')).json<SaveSummary[]>().find((s) => s.name === 'fragile');
    expect(listed?.errorCode).toBe('SAVE_TOO_NEW');
    expect(listed?.availableBackup).toBeNull();
    const load = await call('POST', '/saves/fragile/load');
    expect([load.statusCode, load.json().error]).toEqual([422, 'SAVE_TOO_NEW']);
    const backup = await call('POST', '/saves/fragile/backup');
    expect([backup.statusCode, backup.json().error]).toEqual([422, 'SAVE_TOO_NEW']);
    const restore = await call('POST', '/saves/fragile/restore');
    expect([restore.statusCode, restore.json().error]).toEqual([409, 'SAVE_TOO_NEW']);
    const exported = await call('GET', '/saves/fragile/export');
    expect([exported.statusCode, exported.json().error]).toEqual([422, 'SAVE_TOO_NEW']);

    expect(readFileSync(join(dir, 'fragile.sqlite'))).toEqual(before);
    expect(existsSync(quarantineDir) ? readdirSync(quarantineDir) : []).toEqual([]);
    expect(readdirSync(join(backupsDir, 'fragile')).sort()).toEqual(backupsBefore);
    expect(readdirSync(dir).filter((f) => f.startsWith('fragile.sqlite-'))).toEqual([]);
  });

  it('restoring the loaded franchise backs up its current state first, then reloads the restored file', async () => {
    expect((await call('POST', '/saves/fragile/load')).statusCode).toBe(200);
    const first = (await call('POST', '/saves/fragile/backup')).json<{ id: string }>();
    const res = await call('POST', '/saves/fragile/restore', { backupId: first.id });
    expect(res.statusCode).toBe(200);
    expect(res.json<SaveSummary>().loaded).toBe(true);
    expect((await call('GET', '/session')).json().loaded).toBe('fragile');
    const backups = (await call('GET', '/saves/fragile/backups')).json<{ id: string; verified: boolean }[]>();
    expect(backups).toHaveLength(2); // the chosen one plus the safety backup of what it replaced
    expect(backups.every((b) => b.verified)).toBe(true);
  });

  it('can restore the oldest backup even when the pre-restore safety backup triggers retention', async () => {
    for (let i = 0; i < 5; i++) expect((await call('POST', '/saves/fragile/backup')).statusCode).toBe(201);
    const listing = (await call('GET', '/saves/fragile/backups')).json<{ id: string }[]>();
    expect(listing).toHaveLength(5);
    const oldest = listing.at(-1)!.id;
    const res = await call('POST', '/saves/fragile/restore', { backupId: oldest });
    expect(res.statusCode).toBe(200);
    expect(res.json<SaveSummary>().error).toBeUndefined();
    expect((await call('GET', '/saves/fragile/backups')).json<unknown[]>()).toHaveLength(5);
  });

  it('autoloading a corrupt last save (the desktop corrupt-profile path) starts empty and only copies it aside', async () => {
    const bytes = Buffer.from('Deliberately corrupt disposable save');
    const profile = mkdtempSync(join(tmpdir(), 'nba-recovery-autoload-'));
    try {
      writeFileSync(join(profile, 'broken.sqlite'), bytes);
      writeFileSync(join(profile, '.session.json'), JSON.stringify({ last: 'broken' }));
      const h = await buildHost({ savesDir: profile, leaguePath: DEFAULT_LEAGUE, autoload: '@last' });
      try {
        expect((await h.inject({ method: 'GET', url: '/api/session' })).json().loaded).toBeNull();
      } finally { await h.close(); }
      expect(readFileSync(join(profile, 'broken.sqlite'))).toEqual(bytes);
      const q = readdirSync(join(profile, 'quarantine'));
      expect(readFileSync(join(profile, 'quarantine', q.find((f) => f.startsWith('broken--') && f.endsWith('.sqlite'))!))).toEqual(bytes);
      expect(q.some((f) => f.startsWith('broken--') && f.endsWith('.json'))).toBe(true);
    } finally { rmSync(profile, { recursive: true, force: true }); }
  });

  it('refuses restore with no verified backup and validates the backup id', async () => {
    expect((await call('POST', '/saves/fragile/restore')).json().error).toBe('NO_VERIFIED_BACKUP');
    await call('POST', '/saves/fragile/backup');
    expect((await call('POST', '/saves/fragile/restore', { backupId: 'nope' })).json().error).toBe('BACKUP_NOT_FOUND');
    expect((await call('POST', '/saves/fragile/restore', { backupId: 7 })).statusCode).toBe(400);
  });
});
