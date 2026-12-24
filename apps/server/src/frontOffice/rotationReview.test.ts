import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { game, inboxMessage, injury, openSaveDb, player, saveMeta, scoutAssignment, staff, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { updateGamePlan } from '../save/gamePlanView.js';
import { saveDelegation, loadDelegation } from '../coaching/delegation.js';
import { confirmRotationReview, frontOfficeTasks } from './rotationReview.js';
import { registerFrontOfficeRoutes } from './routes.js';
import { ensureSchedule } from '../season/loop.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const league = () => JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const TEAM = 'BOS';

/** Save the staff rotation as the user's own manual plan (exactly what the Game Plan editor would PUT). */
function manualPlan(s: SaveHandle) {
  const rot = buildTeamSnapshot(s, TEAM).rotation.players;
  const rotation = rot.map((e) => ({ playerId: e.playerId, role: e.starter ? 'STARTER' as const : 'ROTATION' as const, targetMinutes: e.targetMinutes }));
  updateGamePlan(s, TEAM, { rotation });
  return rotation;
}
function injure(s: SaveHandle, playerId: string, id: string) {
  const date = s.db.select().from(saveMeta).get()!.currentDate;
  s.db.insert(injury).values({ id, playerId, class: 'MODERATE', bodyPart: 'Ankle', gameId: null, dateOccurred: date, expectedReturn: '2099-01-01', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
  s.db.update(player).set({ injuryStatus: 'Out (ankle)' }).where(eq(player.personId, playerId)).run();
}
const heal = (s: SaveHandle, playerId: string) => {
  s.db.update(injury).set({ actualReturn: '2026-10-01' }).where(and(eq(injury.playerId, playerId), isNull(injury.actualReturn))).run();
  s.db.update(player).set({ injuryStatus: 'HEALTHY' }).where(eq(player.personId, playerId)).run();
};

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('Front Office: injury → rotation review task (sidebar slice 1)', { timeout: 120_000 }, () => {
  it('counts only saved current active assignments for the managed team without read-time writes', () => {
    const s = createSaveFromLeague(':memory:', league(), { name: 'FO scouting', saveSeed: 5, userTeamId: TEAM });
    try {
      const date = s.db.select().from(saveMeta).get()!.currentDate;
      const scoutId = s.db.select().from(staff).get()!.id;
      for (const [id, teamId, status, startDate, endDate] of [
        ['current', TEAM, 'ACTIVE', date, null], ['other', 'NYK', 'ACTIVE', date, null],
        ['done', TEAM, 'COMPLETED', date, date], ['future', TEAM, 'ACTIVE', '2099-01-01', null],
        ['expired', TEAM, 'ACTIVE', '2020-01-01', '2020-01-02'],
      ] as const) s.db.insert(scoutAssignment).values({ id, scoutId, teamId, status, startDate, endDate, targetType: 'REGION', targetId: 'NORTH_AMERICA', priority: 1 }).run();
      const before = s.sqlite.serialize();
      expect(frontOfficeTasks(s).draft).toMatchObject({ activeScoutingAssignments: 1 });
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { s.close(); }
  });
  it('opens exactly one task for an injured planned starter, refuses stale confirmations, resolves, survives reopen and reopens on a new injury', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-fo-')); dirs.push(dir);
    const path = join(dir, 'fo.sqlite');
    let s: SaveHandle = createSaveFromLeague(path, league(), { name: 'FO', saveSeed: 3, userTeamId: TEAM });
    ensureSchedule(s);
    // Staff-set rotation: injuries are covered automatically, so they stay informational.
    const staffStarter = buildTeamSnapshot(s, TEAM).rotation.players.find((e) => e.starter)!.playerId;
    injure(s, staffStarter, 'inj-test-auto');
    expect(frontOfficeTasks(s).tasks).toEqual([]);
    heal(s, staffStarter);

    const plan = manualPlan(s);
    const [starter, second] = plan.filter((e) => e.role === 'STARTER').map((e) => e.playerId);
    const bench = plan.find((e) => e.role === 'ROTATION')!.playerId;
    expect(frontOfficeTasks(s).tasks).toEqual([]);
    injure(s, starter!, 'inj-test-1');
    injure(s, bench, 'inj-test-2');
    const [task, ...rest] = frontOfficeTasks(s).tasks;
    expect(rest).toEqual([]);
    expect(task).toMatchObject({ kind: 'ROTATION_REVIEW', teamId: TEAM, mode: 'MANUAL', eventKey: 'inj-test-1,inj-test-2', confirm: { allowed: true }, href: `/teams/${TEAM}/tactics#rotation` });
    expect(task!.affected.map((a) => [a.playerId, a.role])).toEqual(expect.arrayContaining([[starter, 'STARTER'], [bench, 'ROTATION']]));
    const next = s.db.select().from(game).where(eq(game.id, task!.game.id)).get()!;
    expect(next.status).toBe('SCHEDULED');
    expect([next.homeTeamId, next.awayTeamId]).toContain(TEAM);

    // A tactics-only save leaves it open; a stale or malformed confirmation changes nothing.
    updateGamePlan(s, TEAM, { tactics: { tempo: 'FAST' } });
    expect(frontOfficeTasks(s).tasks).toHaveLength(1);
    expect(() => confirmRotationReview(s, { gameId: task!.game.id, eventKey: 'inj-test-1' })).toThrow(/changed/);
    expect(() => confirmRotationReview(s, { gameId: 'other', eventKey: task!.eventKey })).toThrow(/changed/);
    expect(() => confirmRotationReview(s, {})).toThrow(/required/);
    expect(frontOfficeTasks(s).tasks).toHaveLength(1);

    // Valid confirmation (minutes unchanged) resolves it; a repeat is idempotent.
    const before = JSON.stringify(s.db.select().from(saveMeta).get()!.settings.coachingDelegation ?? null);
    expect(confirmRotationReview(s, { gameId: task!.game.id, eventKey: task!.eventKey })).toEqual({ applied: true });
    expect(confirmRotationReview(s, { gameId: task!.game.id, eventKey: task!.eventKey })).toEqual({ applied: false });
    expect(frontOfficeTasks(s).tasks).toEqual([]);
    expect(JSON.stringify(s.db.select().from(saveMeta).get()!.settings.coachingDelegation ?? null)).toBe(before);

    // Reopen: still resolved. A new injury reopens a review that covers only the new event.
    s.close(); s = openSaveDb(path);
    try {
      expect(frontOfficeTasks(s).tasks).toEqual([]);
      injure(s, second!, 'inj-test-3');
      const again = frontOfficeTasks(s).tasks[0]!;
      expect(again.affected.map((a) => a.eventId)).toEqual(['inj-test-3']);
      // HTTP: the confirm route answers 409 with the fresh list for a stale key.
      const app = Fastify(); registerFrontOfficeRoutes(app, s); await app.ready();
      const stale = await app.inject({ method: 'POST', url: '/api/front-office/tasks/rotation-review/confirm', payload: { gameId: again.game.id, eventKey: 'inj-test-1,inj-test-2' } });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ code: 'STALE_REVIEW', tasks: [{ eventKey: 'inj-test-3' }] });
      expect((await app.inject({ method: 'GET', url: '/api/front-office/tasks' })).json().tasks).toHaveLength(1);
      // Saving a valid rotation resolves it.
      updateGamePlan(s, TEAM, { rotation: plan });
      expect((await app.inject({ method: 'GET', url: '/api/front-office/tasks' })).json().tasks).toEqual([]);
      await app.close();
      s.close(); s = openSaveDb(path);
      expect(frontOfficeTasks(s).tasks).toEqual([]);
    } finally { s.close(); }
  });

  it('Semi-collaborative: an injured locked starter needs the Coach’s Board; Full coach stays informational; no game, no task', () => {
    const s = createSaveFromLeague(':memory:', league(), { name: 'FO semi', saveSeed: 4, userTeamId: TEAM });
    try {
      ensureSchedule(s);
      const five = buildTeamSnapshot(s, TEAM).rotation.players.filter((e) => e.starter).map((e) => e.playerId);
      const base = loadDelegation(s, TEAM);
      saveDelegation(s, { ...base, mode: 'SEMI_COLLABORATIVE', startingFive: five, minimumMinutes: {} });
      injure(s, five[0]!, 'inj-semi-1');
      const task = frontOfficeTasks(s).tasks[0]!;
      expect(task).toMatchObject({ mode: 'SEMI_COLLABORATIVE', affected: [{ role: 'LOCKED_STARTER' }], confirm: { allowed: false } });
      expect(() => confirmRotationReview(s, { gameId: task.game.id, eventKey: task.eventKey })).toThrow(/Coach’s Board/);
      saveDelegation(s, { ...loadDelegation(s, TEAM), mode: 'FULL_COACH', startingFive: [], minimumMinutes: {} });
      expect(frontOfficeTasks(s).tasks).toEqual([]);
      saveDelegation(s, { ...loadDelegation(s, TEAM), mode: 'SEMI_COLLABORATIVE', startingFive: five, minimumMinutes: {} });
      expect(frontOfficeTasks(s).tasks).toHaveLength(1);
      s.db.update(game).set({ status: 'FINAL' }).run();
      expect(frontOfficeTasks(s).tasks).toEqual([]);
    } finally { s.close(); }
  });

  it('links a medical report only when its saved injury and message match: task, coach plan, or informational (rulings 6, 8)', () => {
    const s = createSaveFromLeague(':memory:', league(), { name: 'FO links', saveSeed: 5, userTeamId: TEAM });
    try {
      ensureSchedule(s);
      const plan = manualPlan(s);
      const starter = plan.find((e) => e.role === 'STARTER')!.playerId;
      const g = s.db.select().from(game).get()!;
      const date = s.db.select().from(saveMeta).get()!.currentDate;
      injure(s, starter, `inj-${g.id}-${starter}`);
      s.db.update(injury).set({ gameId: g.id }).where(eq(injury.id, `inj-${g.id}-${starter}`)).run();
      const mail = (id: string) => s.db.insert(inboxMessage).values({ id, date, category: 'INJURY', from: 'Medical staff', subject: id, body: '', actions: [], read: false, resolved: false }).run();
      mail(`injury-${g.id}-${starter}`);
      mail('injury-unmatched-x');
      const dto = frontOfficeTasks(s);
      // Draft Prep comes only from saved pick ownership for the next draft.
      expect(dto.draft).toMatchObject({ draftYear: 2027, own: { first: expect.any(Number), second: expect.any(Number) }, frozen: expect.any(Number) });
      expect(dto.draft!.owed.every((o) => o.holderId !== TEAM && o.year >= 2027 && o.year <= 2028)).toBe(true);
      expect(dto.medicalLinks).toEqual({ [`injury-${g.id}-${starter}`]: { label: 'Review rotation', href: dto.tasks[0]!.href, taskId: dto.tasks[0]!.id } });
      // Full coach: the same report links to the coach's plan; no task.
      saveDelegation(s, { ...loadDelegation(s, TEAM), mode: 'FULL_COACH', startingFive: [], minimumMinutes: {} });
      expect(frontOfficeTasks(s)).toMatchObject({ tasks: [], medicalLinks: { [`injury-${g.id}-${starter}`]: { label: 'Coach’s plan', taskId: null } } });
      // Healed: informational.
      heal(s, starter);
      expect(frontOfficeTasks(s).medicalLinks).toEqual({});
    } finally { s.close(); }
  });
});
