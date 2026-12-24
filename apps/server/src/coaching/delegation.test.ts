import { afterEach, describe, expect, it, vi } from 'vitest';
import { ageBiasedRotation, delegatedRotation, loadDelegation, saveDelegation, coachBoard } from './delegation.js';
import { fixture, cleanup, USER } from '../draft/testFixture.js';
import { ensureCoachingProfiles } from './coachService.js';
import { saveTactics, loadTactics } from '../save/gamePlan.js';
import { updateGamePlan } from '../save/gamePlanView.js';
import Fastify from 'fastify';
import { registerCoachingRoutes } from './ecosystemRoutes.js';
import { coachingMarket, ensureCoachingEcosystem, hireCoach } from './ecosystem.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { savedSettings } from '../save/settingsMemo.js';
afterEach(cleanup);

it('uses the unchanged settings memo for repeated delegation reads', () => {
  const s = fixture();
  ensureCoachingProfiles(s);
  savedSettings(s);
  const prepare = vi.spyOn(s.sqlite, 'prepare');
  try {
    for (let i = 0; i < 3; i++) loadDelegation(s, USER);
    expect(prepare.mock.calls.filter(([sql]) => /select\s.*\bsettings\b.*\bfrom\s+"?save_meta"?/i.test(sql))).toHaveLength(0);
  } finally { prepare.mockRestore(); }
});

const baseline = { players: Array.from({ length: 12 }, (_, i) => ({ playerId: `p${i}`, starter: i < 5, targetMinutes: 20 })) };
describe('coach rotation guardrails', () => {
  it('uses bounded youth/veteran preferences while preserving 240 minutes and minute guardrails', () => {
    const ages = new Map([['p0', 22], ['p1', 34]]);
    const young = ageBiasedRotation(baseline, 10, ages, 100), veteran = ageBiasedRotation(baseline, 10, ages, 0);
    expect(young.players.find(p => p.playerId === 'p0')!.targetMinutes).toBeGreaterThan(young.players.find(p => p.playerId === 'p1')!.targetMinutes);
    expect(veteran.players.find(p => p.playerId === 'p0')!.targetMinutes).toBeLessThan(veteran.players.find(p => p.playerId === 'p1')!.targetMinutes);
    for (const r of [young, veteran]) {
      expect(r.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 8);
      expect(r.players.every(p => p.targetMinutes <= 42)).toBe(true);
    }
    expect(delegatedRotation(veteran, 10, [], { p0: 30 }).players.find(p => p.playerId === 'p0')!.targetMinutes).toBeGreaterThanOrEqual(30);
    expect(ageBiasedRotation(baseline, 11, new Map(), 100)).toEqual(ageBiasedRotation(baseline, 11, new Map(), 0));
    expect(ageBiasedRotation(baseline, 11, ages, 100).players).toHaveLength(11);
  });
  it('respects a rookie floor, five locked starters and exact team minutes', () => {
    const result = delegatedRotation(baseline, 8, ['p1', 'p2', 'p3', 'p4', 'p10'], { p11: 22 });
    expect(result.players.filter(p => p.starter).map(p => p.playerId).sort()).toEqual(['p1', 'p10', 'p2', 'p3', 'p4']);
    expect(result.players.find(p => p.playerId === 'p11')!.targetMinutes).toBeGreaterThanOrEqual(22);
    expect(result.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 8);
    expect(result.players.every(p => p.targetMinutes <= 42)).toBe(true);
  });
  it('repairs unavailable locks deterministically without granting injured players minutes', () => {
    const a = delegatedRotation(baseline, 8, ['missing'], { injured: 22 });
    expect(a).toEqual(delegatedRotation(baseline, 8, ['missing'], { injured: 22 }));
    expect(a.players.some(p => p.playerId === 'injured')).toBe(false);
    expect(a.players.filter(p => p.starter)).toHaveLength(5);
    expect(a.players.reduce((s, p) => s + p.targetMinutes, 0)).toBeCloseTo(240, 8);
  });
  it('handles an emergency five-player pool with legal 48-minute allocations', () => {
    expect(delegatedRotation({ players: baseline.players.slice(0, 5) }, 8, [], {}).players.map(p => p.targetMinutes)).toEqual([48, 48, 48, 48, 48]);
  });
});

describe('persisted coaching control', () => {
  function setup() { const s = fixture({ open: false }); ensureCoachingProfiles(s); return s; }
  it('round-trips High Hedge separately from ICE through the saved game plan', () => {
    const s = setup();
    saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, pnrCoverageScheme: 'HIGH_HEDGE' });
    expect(loadTactics(s, USER).pnrCoverageScheme).toBe('HIGH_HEDGE');
    saveTactics(s, USER, { pnrCoverageScheme: 'ICE_SIDE_PNR' });
    expect(loadTactics(s, USER).pnrCoverageScheme).toBe('ICE_SIDE_PNR');
  });
  it('locks only the requested clutch call while leaving the coach in charge of the others', () => {
    const s = setup();
    saveTactics(s, USER, { tempo: 'NORMAL', shotProfile: 0, clutch: { foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'ALWAYS' }, twoForOnePolicy: { mode: 'USER_LOCKED', value: false } } });
    const board = saveDelegation(s, { ...loadDelegation(s, USER), mode: 'SEMI_COLLABORATIVE', clutchLocks: ['foulUpThreePolicy'] });
    expect(board.tactics.clutch?.foulUpThreePolicy).toEqual({ mode: 'USER_LOCKED', value: 'ALWAYS' });
    expect(board.tactics.clutch?.twoForOnePolicy).toBeUndefined();
    expect(() => saveDelegation(s, { ...board.config, clutchLocks: ['invented'] })).toThrow();
  });
  it('keeps legacy saves manual and reads without writes', () => {
    const s = setup(), before = s.sqlite.serialize();
    expect(loadDelegation(s, USER).mode).toBe('NO_COACH_CONTROL');
    expect(coachBoard(s, USER).tactics).toEqual(loadTactics(s, USER));
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('retains the manual plan through full/shared/manual transitions and blocks full-mode writes', () => {
    const s = setup(); saveTactics(s, USER, { tempo: 'VERY_FAST', shotProfile: 2 });
    const original = loadTactics(s, USER), config = loadDelegation(s, USER);
    saveDelegation(s, { ...config, mode: 'FULL_COACH' });
    expect(() => updateGamePlan(s, USER, { tactics: { tempo: 'SLOW' } })).toThrow(/read-only/);
    expect(loadTactics(s, USER)).toEqual(original);
    expect(saveDelegation(s, { ...config, mode: 'SEMI_COLLABORATIVE', tacticLocks: ['tempo'] }).tactics.tempo).toBe('VERY_FAST');
    expect(() => updateGamePlan(s, USER, { rotation: null })).toThrow(/starter locks/);
    expect(saveDelegation(s, config).tactics).toEqual(original);
  });
  it('rejects stale coaches, invalid roster locks and impossible floors without writing', () => {
    const s = setup(), config = loadDelegation(s, USER), before = s.sqlite.serialize();
    for (const patch of [{ coachId: 'other' }, { mode: 'made-up' }, { tacticLocks: ['unknown'] }, { startingFive: ['outside'] }, { minimumMinutes: { outside: 22 } }, { minimumMinutes: [] }]) {
      expect(() => saveDelegation(s, { ...config, ...patch })).toThrow();
      expect(s.sqlite.serialize()).toEqual(before);
    }
  });
  it('requires fresh delegation after hiring another coach', () => {
    const s = setup(); ensureFranchiseOwners(s); ensureCoachingEcosystem(s);
    saveDelegation(s, { ...loadDelegation(s, USER), mode: 'FULL_COACH' });
    const m = coachingMarket(s), c = m.candidates.find(x => x.annualSalary <= m.staffBudget - m.staffPayroll + m.headCoach!.annualSalary)!;
    hireCoach(s, { candidateId: c.id, stateVersion: m.stateVersion, requestId: 'delegate-hire' });
    expect(loadDelegation(s, USER).mode).toBe('NO_COACH_CONTROL');
  });
  it('validates controls over the API', async () => {
    const s = setup(), app = Fastify(); registerCoachingRoutes(app, s);
    try {
      const good = await app.inject({ method: 'PUT', url: '/api/coaching/delegation', payload: { ...loadDelegation(s, USER), mode: 'FULL_COACH' } });
      expect(good.statusCode).toBe(200); expect(good.json().config.mode).toBe('FULL_COACH');
      expect((await app.inject({ method: 'PUT', url: '/api/coaching/delegation', payload: { mode: 'FULL_COACH' } })).statusCode).toBe(400);
    } finally { await app.close(); }
  });
});
