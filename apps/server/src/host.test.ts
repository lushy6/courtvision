import { DEFAULT_GAME_SETTINGS } from './save/gameSettings.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildHost, type RestorePoint, type SaveSummary } from './host.js';
import { DEFAULT_LEAGUE } from './paths.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('save host', () => {
  let dir: string;
  let host: FastifyInstance;
  const call = async <T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const res = await host.inject({ method, url, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as T) : (undefined as T) };
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nba-saves-'));
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE });
  });
  afterAll(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts with no franchise loaded and refuses game routes', async () => {
    expect((await call<{ loaded: null }>('GET', '/api/session')).body.loaded).toBeNull();
    const r = await call<{ error: string }>('GET', '/api/league');
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('NO_SAVE');
    expect((await call<SaveSummary[]>('GET', '/api/saves')).body).toEqual([]);
  });

  it('builds wizard data from the league file', async () => {
    const r = await call<{ teams: { id: string; ovr: number; stars: unknown[] }[]; startOptions: { id: string }[] }>('GET', '/api/setup');
    expect(r.body.teams).toHaveLength(30);
    expect(r.body.teams.every((t) => t.ovr > 0 && t.stars.length === 3)).toBe(true);
    expect(r.body.startOptions.map((o) => o.id)).toContain('today');
  }, 30_000);

  it('creates, loads and forwards to a new franchise', async () => {
    const created = await call<SaveSummary>('POST', '/api/saves', { displayName: 'Sentinels Rebuild', teamId: 'nyk', startOption: 'opening-night', seed: 7, game: { progressionRate: 1.3 } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'sentinels-rebuild', displayName: 'Sentinels Rebuild', userTeamId: 'NYK', loaded: true });
    expect(created.body.record).toEqual({ wins: 0, losses: 0 });
    const league = await call<{ userTeamId: string }>('GET', '/api/league');
    expect(league.status).toBe(200);
    expect(league.body.userTeamId).toBe('NYK');
    expect((await call<{ game: { progressionRate: number } }>('GET', '/api/game-settings')).body.game.progressionRate).toBe(1.3);
  }, 120_000);

  it('clamps settings, keeps restore points and rotates them', async () => {
    const put = await call<{ game: { progressionRate: number; restorePoints: number } }>('PUT', '/api/game-settings', { progressionRate: 9, restorePoints: 2 });
    expect(put.body.game).toEqual({ ...DEFAULT_GAME_SETTINGS, progressionRate: 1.5, restorePoints: 2 });
    const sliders = { injuryFrequency: .5, cpuTradeFrequency: 0, tradeDifficulty: 1.5, fatigueRate: 1.25 };
    expect((await call<{ game: object }>('PUT', '/api/game-settings', sliders)).body.game).toMatchObject(sliders);
    await host.close();
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, autoload: 'sentinels-rebuild' });
    expect((await call<{ game: object }>('GET', '/api/game-settings')).body.game).toMatchObject(sliders);

    for (let i = 0; i < 3; i++) expect((await call<RestorePoint>('POST', '/api/session/save')).status).toBe(201);
    const points = await call<RestorePoint[]>('GET', '/api/saves/sentinels-rebuild/restore-points');
    expect(points.body).toHaveLength(2);
    const restored = await call<SaveSummary>('POST', `/api/saves/sentinels-rebuild/restore-points/${points.body[0]!.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.loaded).toBe(true);
  }, 60_000);

  it('renames, duplicates and deletes', async () => {
    expect((await call<SaveSummary>('PATCH', '/api/saves/sentinels-rebuild', { displayName: 'Process 2.0' })).body.displayName).toBe('Process 2.0');
    const dup = await call<SaveSummary>('POST', '/api/saves/sentinels-rebuild/duplicate');
    expect(dup.body).toMatchObject({ name: 'sentinels-rebuild-copy', displayName: 'Process 2.0 (copy)', loaded: false });
    expect((await call<SaveSummary[]>('GET', '/api/saves')).body.map((s) => s.name).sort()).toEqual(['sentinels-rebuild', 'sentinels-rebuild-copy']);
    expect((await call('DELETE', '/api/saves/sentinels-rebuild')).status).toBe(200);
    expect((await call<{ loaded: null }>('GET', '/api/session')).body.loaded).toBeNull();
    expect(existsSync(join(dir, 'sentinels-rebuild.sqlite'))).toBe(false);
    expect((await call('POST', '/api/saves/nope/load')).status).toBe(404);
  }, 60_000);
});

describe.skipIf(!hasLeague)('real-date start', () => {
  it('offers today and simulates from the real-results snapshot to it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-saves-today-'));
    // The snapshot date is read from the wizard, then "today" is set three days later.
    const probe = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, today: () => '1900-01-01' });
    const asOf = (JSON.parse((await probe.inject({ method: 'GET', url: '/api/setup' })).body) as { startOptions: { id: string; date: string }[] }).startOptions.find((o) => o.id === 'today')!.date;
    await probe.close();
    const d = new Date(`${asOf}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 3);
    const target = d.toISOString().slice(0, 10);
    const host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE, today: () => target });
    try {
      const setup = JSON.parse((await host.inject({ method: 'GET', url: '/api/setup' })).body) as { startOptions: { id: string; date: string; simulateFrom?: string }[] };
      expect(setup.startOptions.find((o) => o.id === 'real-today')).toEqual({ id: 'real-today', label: 'Today (real date)', date: target, simulateFrom: asOf });
      const created = await host.inject({ method: 'POST', url: '/api/saves', payload: { displayName: 'Real Today', teamId: 'BOS', startOption: 'real-today', seed: 3 } });
      expect(created.statusCode).toBe(201);
      const league = JSON.parse((await host.inject({ method: 'GET', url: '/api/league' })).body) as { currentDate: string };
      expect(league.currentDate).toBe(target);
    } finally { await host.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);
});
