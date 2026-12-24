import { DEFAULT_GAME_SETTINGS } from './save/gameSettings.js';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildHost, type RestorePoint, type SaveSummary } from './host.js';
import { DEFAULT_LEAGUE } from './paths.js';

// Each case builds franchises from the full league file; budget for that on a loaded machine.
describe.skipIf(!existsSync(DEFAULT_LEAGUE))('save host recovery and integrity', { timeout: 30_000 }, () => {
  let fixtureDir: string;
  let dir: string;
  let host: FastifyInstance;
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: object) =>
    host.inject({ method, url: `/api${path}`, ...(payload ? { payload } : {}) });
  const point = async () => (await call('POST', '/session/save')).json<RestorePoint>();

  beforeAll(async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'nba-host-fixture-'));
    const seed = await buildHost({ savesDir: fixtureDir, leaguePath: DEFAULT_LEAGUE });
    try {
      const created = await seed.inject({ method: 'POST', url: '/api/saves', payload: { displayName: 'Primary', teamId: 'BOS', startOption: 'opening-night', seed: 7 } });
      expect(created.statusCode).toBe(201);
      // OWN-4 tipoff gate: accept the owner's STANDARD preseason mandate, as the soak auto-GM does.
      const office = (await seed.inject({ method: 'GET', url: '/api/owner-office' })).json<{ stateVersion: string }>();
      const committed = await seed.inject({ method: 'POST', url: '/api/owner-office/commit', payload: { choice: 'STANDARD', stateVersion: office.stateVersion, requestId: 'fixture-mandate' } });
      expect(committed.statusCode).toBe(200);
    } finally { await seed.close(); }
  }, 30_000);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nba-host-safety-'));
    for (const name of ['primary', 'secondary']) copyFileSync(join(fixtureDir, 'primary.sqlite'), join(dir, `${name}.sqlite`));
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: 'primary' });
  });
  afterEach(async () => { vi.useRealTimers(); await host.close(); rmSync(dir, { recursive: true, force: true }); });
  afterAll(() => { rmSync(fixtureDir, { recursive: true, force: true }); });

  it('a failed load leaves the active franchise available', async () => {
    writeFileSync(join(dir, 'broken.sqlite'), 'not a SQLite database');
    expect((await call('POST', '/saves/broken/load')).statusCode).toBe(422);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
    expect((await call('GET', '/league')).statusCode).toBe(200);
  });

  it('a corrupt snapshot cannot overwrite a healthy franchise', async () => {
    const snapshot = await point();
    const before = (await call('GET', '/league')).json();
    writeFileSync(join(dir, '.restore', 'primary', `${snapshot.id}.sqlite`), 'corrupt snapshot');
    expect((await call('POST', `/saves/primary/restore-points/${snapshot.id}/restore`)).statusCode).toBe(422);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
    expect((await call('GET', '/league')).json()).toEqual(before);
    expect(readFileSync(join(dir, 'primary.sqlite')).subarray(0, 16).toString()).toBe('SQLite format 3\0');
  });

  it('restoring an inactive franchise leaves the active franchise loaded', async () => {
    await call('POST', '/saves/secondary/load');
    await call('PUT', '/game-settings', { progressionRate: 1.4 });
    const snapshot = await point();
    await call('POST', '/saves/primary/load');
    expect((await call('POST', `/saves/secondary/restore-points/${snapshot.id}/restore`)).statusCode).toBe(200);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
    expect((await call('GET', '/game-settings')).json().game.progressionRate).toBe(1);
  });

  it('ignores damaged restore metadata while retaining healthy restore points', async () => {
    const snapshot = await point();
    const directory = join(dir, '.restore', 'primary');
    writeFileSync(join(directory, 'broken.json'), '{');
    writeFileSync(join(directory, 'wrong-shape.json'), JSON.stringify({ id: snapshot.id }));
    const saves = (await call('GET', '/saves')).json<SaveSummary[]>();
    expect(saves.find((s) => s.name === 'primary')).toMatchObject({ loaded: true, restorePoints: 1 });
    expect(saves.find((s) => s.name === 'primary')?.error).toBeUndefined();
    expect((await call('GET', '/saves/primary/restore-points')).json()).toHaveLength(1);
    expect((await call('POST', '/session/save')).statusCode).toBe(201);
  });

  it('damaged session metadata does not break the title screen or restart', async () => {
    writeFileSync(join(dir, '.session.json'), '{');
    const session = await call('GET', '/session');
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ loaded: 'primary', last: null });
    await host.close();
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: '@last' });
    expect((await call('GET', '/session')).json()).toMatchObject({ loaded: null, last: null });
    expect((await call('GET', '/saves')).json()).toHaveLength(2);
  });

  it('a corrupt last-played save still allows desktop startup at the menu', async () => {
    await host.close();
    writeFileSync(join(dir, 'broken.sqlite'), 'corrupt last-played save');
    writeFileSync(join(dir, '.session.json'), JSON.stringify({ last: 'broken' }));
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: '@last' });
    expect((await call('GET', '/session')).json().loaded).toBeNull();
    expect((await call('GET', '/saves')).json<SaveSummary[]>().filter((s) => !s.error)).toHaveLength(2);
  });

  it('two manual saves in the same millisecond create distinct snapshots', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-01T23:00:00Z'));
    const first = await call('POST', '/session/save');
    const second = await call('POST', '/session/save');
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(first.json().id).not.toBe(second.json().id);
    expect((await call('GET', '/saves/primary/restore-points')).json()).toHaveLength(2);
  });

  it('overlapping franchise switches complete in request order', async () => {
    const switched = await Promise.all([call('POST', '/saves/secondary/load'), call('POST', '/saves/primary/load')]);
    expect(switched.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(switched.map((r) => r.json().name)).toEqual(['secondary', 'primary']);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
    expect((await call('GET', '/league')).statusCode).toBe(200);
  });

  it('HEAD requests and rejected operations do not stall later requests', async () => {
    expect((await host.inject({ method: 'HEAD', url: '/api/health' })).statusCode).toBe(200);
    expect((await host.inject({ method: 'POST', url: '/api/saves', headers: { 'content-type': 'application/json' }, payload: '{' })).statusCode).toBe(400);
    expect((await call('POST', '/saves/missing/load')).statusCode).toBe(404);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
  });

  it('a client aborting an incomplete request body does not lock the franchise', async () => {
    let entered!: () => void;
    const parsing = new Promise<void>((resolve) => { entered = resolve; });
    host.addHook('preParsing', async (request, _reply, payload) => {
      if (request.url === '/api/saves') entered();
      return payload;
    });
    const address = await host.listen({ host: '127.0.0.1', port: 0 });
    const aborted = httpRequest(`${address}/api/saves`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '1000' } });
    aborted.on('error', () => { /* The intentional disconnect emits ECONNRESET. */ });
    aborted.write('{');
    await parsing;
    aborted.destroy();
    const response = await fetch(`${address}/api/session`, { signal: AbortSignal.timeout(2000) });
    expect(response.status).toBe(200);
    expect((await response.json() as { loaded: string }).loaded).toBe('primary');
  });

  it('a switch waits for an in-flight simulation and keeps each franchise isolated', async () => {
    const before = (await call('GET', '/league')).json().currentDate;
    await call('PUT', '/game-settings', { progressionRate: 1.5 });
    const results = await Promise.all([
      call('POST', '/advance', { mode: 'week' }),
      call('POST', '/saves/secondary/load'),
    ]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await call('GET', '/league')).json().currentDate).toBe(before);
    expect((await call('GET', '/game-settings')).json().game.progressionRate).toBe(1);
    await call('POST', '/saves/primary/load');
    expect((await call('GET', '/league')).json().currentDate).toBe(results[0]!.json().to);
    expect((await call('GET', '/game-settings')).json().game.progressionRate).toBe(1.5);
  });

  it('invalid request field types return a client error and preserve the loaded save', async () => {
    for (const payload of [{ displayName: 42, teamId: 'BOS' }, { displayName: 'Bad input', teamId: 42 }]) {
      expect((await call('POST', '/saves', payload)).statusCode).toBe(400);
    }
    expect((await call('PATCH', '/saves/primary', { displayName: {} })).statusCode).toBe(400);
    expect((await call('GET', '/session')).json().loaded).toBe('primary');
  });

  it('persists simulated progress, settings and coaching decisions across restart and restore', async () => {
    await call('PUT', '/game-settings', { progressionRate: 1.25, restorePoints: 3 });
    const tactics = { tempo: 'VERY_FAST', shotProfile: 2, pnrHuntPolicy: 'WEAKEST_PERIMETER_DEFENDER', pnrCoverageScheme: 'SWITCH_ALL',
      clutch: { twoForOnePolicy: { mode: 'USER_LOCKED', value: false }, foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'NEVER' }, atoPrimaryTargetPlayerId: { mode: 'AUTO_COACH' } } };
    expect((await call('PUT', '/teams/BOS/game-plan', { tactics })).statusCode).toBe(200);
    const before = (await call('GET', '/league')).json();
    const snapshot = await point();
    const advanced = await call('POST', '/advance', { mode: 'week' });
    expect(advanced.statusCode).toBe(200);
    const league = (await call('GET', '/league')).json();
    const standings = (await call('GET', '/standings')).json();
    const roster = (await call('GET', '/teams/BOS/roster')).json();
    const planResponse = await call('GET', '/teams/BOS/game-plan');
    expect(planResponse.statusCode).toBe(200);
    const plan = planResponse.json();
    expect(plan.tactics).toEqual(tactics);
    expect(league.currentDate).not.toBe(before.currentDate);
    await host.close();
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: '@last' });
    expect((await call('GET', '/league')).json()).toEqual(league);
    expect((await call('GET', '/standings')).json()).toEqual(standings);
    expect((await call('GET', '/teams/BOS/roster')).json()).toEqual(roster);
    expect((await call('GET', '/teams/BOS/game-plan')).json()).toEqual(plan);
    expect((await call('GET', '/game-settings')).json().game).toEqual({ ...DEFAULT_GAME_SETTINGS, progressionRate: 1.25, restorePoints: 3 });
    expect((await call('POST', `/saves/primary/restore-points/${snapshot.id}/restore`)).statusCode).toBe(200);
    expect((await call('GET', '/league')).json()).toEqual(before);
    expect((await call('GET', '/teams/BOS/game-plan')).json().tactics).toEqual(tactics);
  });
});
