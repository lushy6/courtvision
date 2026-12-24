import { existsSync, readFileSync } from 'node:fs';
import type { PlayerSimView } from '@nba/engine';
import type { LeagueFile } from '@nba/league-import';
import { coach, game, openSaveDb, playerGameLog, saveMeta } from '@nba/schema';
import { readCoachDecisions } from '../coaching/decisions.js';
import { getCoachProfile } from '../coaching/coachService.js';
import { and, eq, gte } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { GamePlanDto } from '../api/types.js';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { applyRotation, engineTactics, loadTactics, saveTactics, type GamePlanRotationEntry } from './gamePlan.js';
import { loadDelegation, saveDelegation } from '../coaching/delegation.js';
import { createSaveFromLeague } from './newSave.js';

const view = (id: string, available = true) => ({ playerId: id, available }) as PlayerSimView;
const plan: GamePlanRotationEntry[] = [
  ...['a', 'b', 'c', 'd', 'e'].map((id) => ({ playerId: id, role: 'STARTER' as const, targetMinutes: 34 })),
  { playerId: 'f', role: 'ROTATION', targetMinutes: 30 },
  { playerId: 'g', role: 'ROTATION', targetMinutes: 20 },
  { playerId: 'h', role: 'ROTATION', targetMinutes: 20 },
  { playerId: 'i', role: 'DNP_CD', targetMinutes: 0 },
];
const fallback = { players: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((id, n) => ({ playerId: id, starter: n < 5, targetMinutes: 240 / 9 })) };

describe('applyRotation', () => {
  it('uses the plan as is when everyone is available', () => {
    const r = applyRotation(plan, plan.map((e) => view(e.playerId)), fallback)!;
    expect(r.players.filter((p) => p.starter).map((p) => p.playerId)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(r.players.find((p) => p.playerId === 'i')).toBeUndefined();
    expect(r.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 5);
  });

  it('promotes the top reserve for an injured starter and redistributes his minutes', () => {
    const r = applyRotation(plan, plan.map((e) => view(e.playerId, e.playerId !== 'c')), fallback)!;
    expect(r.players.filter((p) => p.starter).map((p) => p.playerId).sort()).toEqual(['a', 'b', 'd', 'e', 'f']);
    expect(r.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 5);
    for (const p of r.players) expect(p.targetMinutes).toBeLessThanOrEqual(42);
  });

  it('gives up (staff takes over) when fewer than five can play', () => {
    expect(applyRotation(plan, ['a', 'b', 'c', 'd'].map((id) => view(id)), { players: [] })).toBeNull();
  });

  it('maps tactics into the engine ranges', () => {
    expect(engineTactics({ tempo: 'VERY_FAST', shotProfile: 2 })).toEqual({ tempo: 1.1, threePointBias: 0.12 });
    expect(engineTactics({ tempo: 'NORMAL', shotProfile: 0 })).toEqual({ tempo: 1, threePointBias: 0 });
  });
});

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('game plan API drives the simulation', () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const save = hasLeague ? createSaveFromLeague(':memory:', league, { name: 'plan-test', saveSeed: 5, userTeamId: 'BOS' }) : (undefined as never);
  const app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => {
    await app?.close();
    save?.close();
  });
  const put = (team: string, payload: unknown) => app.inject({ method: 'PUT', url: `/api/teams/${team}/game-plan`, payload: payload as object });
  it('records a delegated weekly plan through real advancement without overwriting saved GM tactics', async () => {
    const isolated = openSaveDb(save.sqlite.serialize()), api = buildApp(isolated);
    try {
      const before = loadTactics(isolated, 'BOS');
      saveDelegation(isolated, { ...loadDelegation(isolated, 'BOS'), mode: 'FULL_COACH' });
      const advanced = await api.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'week' } });
      expect(advanced.statusCode).toBe(200); expect(advanced.json().daysAdvanced).toBe(7);
      expect(readCoachDecisions(isolated, 'BOS').some(r => r.kind === 'WEEKLY')).toBe(true);
      expect(loadTactics(isolated, 'BOS')).toEqual(before);
      const view = (await api.inject({ method: 'GET', url: '/api/teams/BOS/game-plan' })).json() as GamePlanDto;
      expect(view.coachBoard?.history?.length).toBeGreaterThan(0);
    } finally { await api.close(); isolated.close(); }
  });
  it('persists a GM scheme independently of coach philosophy and retains it through delegation changes', async () => {
    const config = loadDelegation(save, 'BOS'), tactics = loadTactics(save, 'BOS'), coaches = save.db.select().from(coach).all();
    const preferred = getCoachProfile(save, 'BOS').preferredScheme;
    const chosen = preferred === 'GRIT_AND_GRIND' ? 'FIVE_OUT_MOTION' : 'GRIT_AND_GRIND';
    try {
      expect((await put('BOS', { tactics: { offensiveScheme: chosen } })).statusCode).toBe(200);
      expect(loadTactics(save, 'BOS').offensiveScheme).toBe(chosen);
      expect(saveDelegation(save, { ...config, mode: 'SEMI_COLLABORATIVE', tacticLocks: ['offensiveScheme'] }).tactics.offensiveScheme).toBe(chosen);
      expect(saveDelegation(save, { ...config, mode: 'FULL_COACH' }).tactics.offensiveScheme).toBe(preferred);
      expect(save.db.select().from(coach).all()).toEqual(coaches);
      expect(loadTactics(save, 'BOS').offensiveScheme).toBe(chosen);
    } finally { saveDelegation(save, config); saveTactics(save, 'BOS', { ...tactics, offensiveScheme: tactics.offensiveScheme ?? null }); }
  });
  it('accepts only the individually locked clutch field through the shared-control API', async () => {
    const config = loadDelegation(save, 'BOS'), tactics = loadTactics(save, 'BOS');
    try {
      saveDelegation(save, { ...config, mode: 'SEMI_COLLABORATIVE', clutchLocks: ['foulUpThreePolicy'] });
      expect((await put('BOS', { tactics: { clutch: { foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'ALWAYS' }, twoForOnePolicy: { mode: 'USER_LOCKED', value: false } } } })).statusCode).toBe(200);
      expect(loadTactics(save, 'BOS').clutch).toEqual({ foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'ALWAYS' } });
    } finally { saveDelegation(save, config); saveTactics(save, 'BOS', { ...tactics, clutch: tactics.clutch }); }
  });

  it('starts on auto with the staff rotation totalling 240', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/teams/BOS/game-plan' });
    expect(r.statusCode).toBe(200);
    const g = r.json() as GamePlanDto;
    expect(g.auto).toBe(true);
    expect(g.editable).toBe(true);
    expect(g.players.filter((p) => p.role === 'STARTER')).toHaveLength(5);
    expect(g.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 0);
  });

  it('rejects other teams and invalid plans', async () => {
    expect((await put('LAL', { tactics: { tempo: 'FAST', shotProfile: 0 } })).statusCode).toBe(403);
    expect((await put('BOS', { tactics: { tempo: 'WARP', shotProfile: 0 } })).statusCode).toBe(400);
    const g = (await app.inject({ method: 'GET', url: '/api/teams/BOS/game-plan' })).json() as GamePlanDto;
    const four = g.players.map((p, i) => ({ playerId: p.playerId, role: i < 4 ? 'STARTER' : p.role === 'STARTER' ? 'ROTATION' : p.role, targetMinutes: p.targetMinutes }));
    expect((await put('BOS', { rotation: four })).statusCode).toBe(400);
  });

  it('a custom rotation changes who plays and how much', async () => {
    const g = (await app.inject({ method: 'GET', url: '/api/teams/BOS/game-plan' })).json() as GamePlanDto;
    const healthy = g.players.filter((p) => p.available && !p.twoWay);
    // Bench the best player entirely; start the 9th man for 34 minutes.
    const benched = healthy[0]!;
    const promoted = healthy[8]!;
    const rest = healthy.filter((p) => p !== benched && p !== promoted).slice(0, 7);
    const rotation = [
      { playerId: promoted.playerId, role: 'STARTER', targetMinutes: 34 },
      ...rest.slice(0, 4).map((p) => ({ playerId: p.playerId, role: 'STARTER', targetMinutes: 34 })),
      ...rest.slice(4).map((p) => ({ playerId: p.playerId, role: 'ROTATION', targetMinutes: (240 - 34 * 5) / 3 })),
      { playerId: benched.playerId, role: 'DNP_CD', targetMinutes: 0 },
    ];
    const r = await put('BOS', { rotation, tactics: { tempo: 'VERY_FAST', shotProfile: 2 } });
    expect(r.statusCode, r.body).toBe(200);
    expect((r.json() as GamePlanDto).auto).toBe(false);

    const start = save.db.select().from(saveMeta).get()!.currentDate;
    await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'week' } });
    const logs = (id: string) => save.db.select({ l: playerGameLog }).from(playerGameLog).innerJoin(game, eq(game.id, playerGameLog.gameId))
      .where(and(eq(playerGameLog.playerId, id), gte(game.date, start))).all().map((r) => r.l);
    const promotedLogs = logs(promoted.playerId).filter((l) => l.secondsPlayedDs > 0);
    expect(promotedLogs.length).toBeGreaterThan(0);
    expect(promotedLogs.every((l) => l.started)).toBe(true);
    expect(promotedLogs.reduce((s, l) => s + l.secondsPlayedDs, 0) / 600 / promotedLogs.length).toBeGreaterThan(26);
    const benchedLogs = logs(benched.playerId);
    expect(benchedLogs.length).toBeGreaterThan(0);
    expect(benchedLogs.every((l) => l.secondsPlayedDs === 0)).toBe(true);

    // Hand it back to the staff.
    expect(((await put('BOS', { rotation: null })).json() as GamePlanDto).auto).toBe(true);
  });
  it('delegates full/shared control without destroying the manual plan', async () => {
    const read = async () => (await app.inject({ method: 'GET', url: '/api/teams/BOS/game-plan' })).json() as GamePlanDto;
    const original = await read();
    const config = original.coachBoard!.config;
    const controls = (body: unknown) => app.inject({ method: 'PUT', url: '/api/coaching/delegation', payload: body as object });
    expect((await controls({ ...config, mode: 'FULL_COACH' })).statusCode).toBe(200);
    expect((await put('BOS', { tactics: { tempo: 'SLOW' } })).statusCode).toBe(403);
    const full = await read();
    expect(full.players.reduce((s, p) => s + p.tonightMinutes, 0)).toBeCloseTo(240, 0);
    expect(full.players.filter(p => p.tonightStarter)).toHaveLength(5);
    const eligible = full.players.filter(p => p.available && !p.twoWay);
    const rookie = eligible.at(-1)!;
    const starters = eligible.slice(0, 4).concat(rookie).map(p => p.playerId);
    expect((await controls({ ...config, mode: 'SEMI_COLLABORATIVE', tacticLocks: ['tempo'], startingFive: starters, minimumMinutes: { [rookie.playerId]: 22 } })).statusCode).toBe(200);
    expect((await put('BOS', { tactics: { tempo: 'VERY_SLOW', shotProfile: -2 } })).statusCode).toBe(200);
    const shared = await read();
    expect(shared.tactics.tempo).toBe('VERY_SLOW');
    expect(shared.players.find(p => p.playerId === rookie.playerId)!.tonightMinutes).toBeGreaterThanOrEqual(22);
    expect(shared.players.filter(p => p.tonightStarter).map(p => p.playerId).sort()).toEqual(starters.sort());
    expect((await controls(config)).statusCode).toBe(200);
    const manual = await read();
    expect(manual.tactics.shotProfile).toBe(original.tactics.shotProfile);
    expect(manual.tactics.tempo).toBe('VERY_SLOW');
  });

});
