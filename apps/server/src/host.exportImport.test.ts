import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EXPORT_MAGIC, openSaveDb, SCHEMA_VERSION } from '@nba/schema';
import { buildHost, type SaveSummary } from './host.js';
import { DEFAULT_LEAGUE } from './paths.js';
import { SaveReader } from './save/readModel.js';

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('save host export and import', { timeout: 30_000 }, () => {
  let fixtureDir: string;
  let dir: string;
  let host: FastifyInstance;

  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: object) =>
    host.inject({ method, url: `/api${path}`, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'nba-export-fixture-'));
    const seed = await buildHost({ savesDir: fixtureDir, leaguePath: DEFAULT_LEAGUE });
    try {
      const created = await seed.inject({
        method: 'POST',
        url: '/api/saves',
        payload: { displayName: 'Original Franchise', teamId: 'BOS', startOption: 'opening-night', seed: 42 },
      });
      expect(created.statusCode).toBe(201);
    } finally {
      await seed.close();
    }
  }, 30_000);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nba-export-host-test-'));
    copyFileSync(join(fixtureDir, 'original-franchise.sqlite'), join(dir, 'original.sqlite'));
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: 'original' });
  });

  afterEach(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  it('export/import round-trip preserves an identical read model', async () => {
    // 1. Capture original read model
    const originalHandle = openSaveDb(join(dir, 'original.sqlite'));
    let originalLeague: unknown;
    let originalTeams: unknown;
    let originalRoster: unknown;
    try {
      const originalReader = new SaveReader(originalHandle);
      originalLeague = originalReader.league();
      originalTeams = originalReader.teams();
      originalRoster = originalReader.roster('BOS');
    } finally {
      originalHandle.close();
    }

    // 2. Export via API
    const exportRes = await host.inject({ method: 'GET', url: '/api/saves/original/export' });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.headers['content-type']).toBe('application/octet-stream');
    const exportBuffer = exportRes.rawPayload;
    expect(exportBuffer.subarray(0, EXPORT_MAGIC.length)).toEqual(EXPORT_MAGIC);

    // 3. Import via API under a new name
    const importRes = await call('POST', '/saves/import', {
      name: 'imported-franchise',
      data: exportBuffer.toString('base64'),
    });
    expect(importRes.statusCode).toBe(201);
    const importedSummary = importRes.json<SaveSummary>();
    expect(importedSummary.name).toBe('imported-franchise');
    expect(importedSummary.error).toBeUndefined();

    // 4. Verify identical read model in the imported save
    const importedHandle = openSaveDb(join(dir, 'imported-franchise.sqlite'));
    try {
      const importedReader = new SaveReader(importedHandle);
      expect(importedReader.league()).toEqual(originalLeague);
      expect(importedReader.teams()).toEqual(originalTeams);
      expect(importedReader.roster('BOS')).toEqual(originalRoster);
    } finally {
      importedHandle.close();
    }
  });

  it('imports raw package bytes (octet-stream, name in the query) and requires a valid new name', async () => {
    const pkg = (await host.inject({ method: 'GET', url: '/api/saves/original/export' })).rawPayload;
    const raw = (name: string) => host.inject({
      method: 'POST', url: `/api/saves/import?name=${encodeURIComponent(name)}`,
      headers: { 'content-type': 'application/octet-stream' }, payload: pkg,
    });
    const ok = await raw('raw-copy');
    expect(ok.statusCode).toBe(201);
    expect(ok.json<SaveSummary>().name).toBe('raw-copy');
    expect((await raw('Bad Name!')).json().error).toBe('BAD_NAME');
    expect((await call('POST', '/saves/import', { name: 'x' })).statusCode).toBe(400);
    expect((await call('GET', '/saves')).json<SaveSummary[]>().map((s) => s.name).sort()).toEqual(['original', 'raw-copy']);
  });

  it('refuses duplicate-name files and never overwrites an existing save', async () => {
    const exportRes = await host.inject({ method: 'GET', url: '/api/saves/original/export' });
    const exportBuffer = exportRes.rawPayload;

    const beforeBytes = readFileSync(join(dir, 'original.sqlite'));

    // Attempt to import under an existing save's name
    const importRes = await call('POST', '/saves/import', {
      name: 'original',
      data: exportBuffer.toString('base64'),
    });
    expect(importRes.statusCode).toBe(409);
    expect(importRes.json().error).toBe('DUPLICATE_NAME');

    // Confirm the original file was untouched
    const afterBytes = readFileSync(join(dir, 'original.sqlite'));
    expect(afterBytes).toEqual(beforeBytes);
  });

  it('refuses tampered export packages', async () => {
    const exportRes = await host.inject({ method: 'GET', url: '/api/saves/original/export' });
    const tampered = Buffer.from(exportRes.rawPayload);
    // Tamper with payload byte
    tampered[tampered.length - 20] = (tampered[tampered.length - 20] ?? 0) ^ 0xff;

    const importRes = await call('POST', '/saves/import', {
      name: 'tampered-franchise',
      data: tampered.toString('base64'),
    });
    expect(importRes.statusCode).toBe(422);
    expect(importRes.json().error).toBe('CORRUPT_SAVE');
    expect(existsSync(join(dir, 'tampered-franchise.sqlite'))).toBe(false);
  });

  it('refuses too-new export packages', async () => {
    const exportRes = await host.inject({ method: 'GET', url: '/api/saves/original/export' });
    const pkg = exportRes.rawPayload;

    const manifestLen = pkg.readUInt32BE(EXPORT_MAGIC.length);
    const manifestJson = pkg.subarray(EXPORT_MAGIC.length + 4, EXPORT_MAGIC.length + 4 + manifestLen).toString('utf8');
    const manifest = JSON.parse(manifestJson) as { schemaVersion: number };
    manifest.schemaVersion = SCHEMA_VERSION + 99;

    const newManifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const newLenBuf = Buffer.alloc(4);
    newLenBuf.writeUInt32BE(newManifestBuf.length, 0);

    const dbBytes = pkg.subarray(EXPORT_MAGIC.length + 4 + manifestLen);
    const tooNewPkg = Buffer.concat([EXPORT_MAGIC, newLenBuf, newManifestBuf, dbBytes]);

    const importRes = await call('POST', '/saves/import', {
      name: 'too-new-franchise',
      data: tooNewPkg.toString('base64'),
    });
    expect(importRes.statusCode).toBe(422);
    expect(importRes.json().error).toBe('SAVE_TOO_NEW');
    expect(existsSync(join(dir, 'too-new-franchise.sqlite'))).toBe(false);
  });
});
