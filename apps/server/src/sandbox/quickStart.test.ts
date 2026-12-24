import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { openSaveDb } from '@nba/schema';
import { buildHost } from '../host.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { buildQuickStartFixture, isSandboxSave, materializeSandbox } from './quickStart.js';

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('Quick Start sandbox', { timeout: 60_000 }, () => {
  let dir: string, fixture: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'quickstart-'));
    fixture = join(dir, 'quickstart.sqlite');
    buildQuickStartFixture(fixture, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('the snapshot is flagged isSandbox inside the file and materializes in under 100 ms', () => {
    const h = openSaveDb(fixture, { migrate: false });
    try { expect(isSandboxSave(h)).toBe(true); } finally { h.close(); }
    const started = performance.now();
    const path = materializeSandbox(fixture, join(dir, 'sb'));
    expect(performance.now() - started).toBeLessThan(100);
    expect(existsSync(path)).toBe(true);
  });

  it('never creates a save slot, session entry, restore point or executive progress', async () => {
    const savesDir = join(dir, 'saves');
    const host = await buildHost({ savesDir, leaguePath: DEFAULT_LEAGUE, quickStartPath: fixture });
    try {
      expect((await host.inject('/api/session')).json()).toMatchObject({ loaded: null, sandbox: false, quickStart: true });
      const started = await host.inject({ method: 'POST', url: '/api/sandbox/quick-start' });
      expect(started.statusCode).toBe(201);
      expect(started.json().displayName).toBe('Quick Start');
      expect((await host.inject('/api/session')).json()).toMatchObject({ sandbox: true, last: null });
      expect((await host.inject('/api/league')).statusCode).toBe(200);
      expect((await host.inject('/api/saves')).json()).toEqual([]);
      const point = await host.inject({ method: 'POST', url: '/api/session/save' });
      expect(point.statusCode).toBe(409); expect(point.body).toContain('SANDBOX');
      const sync = await host.inject({ method: 'POST', url: '/api/executive/sync' });
      expect(sync.statusCode).toBe(409);
      expect((await host.inject('/api/executive')).json().lineages).toBe(0);
      expect(existsSync(join(savesDir, '.session.json'))).toBe(false);
      expect(readdirSync(savesDir).filter((f) => f.endsWith('.sqlite'))).toEqual([]);
      // Restarting Quick Start replaces the sandbox rather than adding one.
      expect((await host.inject({ method: 'POST', url: '/api/sandbox/quick-start' })).statusCode).toBe(201);
      expect(readdirSync(join(savesDir, '.sandbox')).filter((f) => f.endsWith('.sqlite'))).toEqual(['quick-start.sqlite']);
    } finally { await host.close(); }
  });

  it('reports Quick Start unavailable when the snapshot is not installed', async () => {
    const host = await buildHost({ savesDir: join(dir, 'saves2'), leaguePath: DEFAULT_LEAGUE, quickStartPath: join(dir, 'missing.sqlite') });
    try {
      expect((await host.inject('/api/session')).json().quickStart).toBe(false);
      expect((await host.inject({ method: 'POST', url: '/api/sandbox/quick-start' })).statusCode).toBe(409);
    } finally { await host.close(); }
  });
});
