import Fastify from 'fastify';
import { saveMeta, scoutingObservation, season } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { registerDraftRoutes } from '../routes.js';
import { ensureDraftClass } from '../service.js';
import { changes, cleanup, expectAction, fixture, USER } from '../testFixture.js';
import { assignScout, cancelAssignment, classProspects, runScoutingPass, scoutingView } from './service.js';

afterEach(cleanup);

it('covers a typed pathway with bounded film evidence and preserves capacity and cancellation', async () => {
  const save = fixture(); runScoutingPass(save);
  const view = scoutingView(save); const scoutId = view.scouts[0]!.id;
  expect(view.pathways).toContainEqual({ id: 'PATHWAY-2027-NCAA', pathway: 'NCAA', label: 'NCAA pathway' });
  expect(view.regionNotice).toMatch(/synthetic/i);
  const app = Fastify(); registerDraftRoutes(app, save);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/scouting/assign', payload: { scoutId, targetType: 'EVENT', targetId: 'PATHWAY-2027-NCAA' } });
    expect(response.statusCode).toBe(200);
    const assignmentId = response.json().assignmentId as string;
    expectAction(() => assignScout(save, { scoutId, targetType: 'EVENT', targetId: 'PATHWAY-2027-NCAA' }), 409, 'SCOUT_BUSY');
    const before = changes(save);
    expectAction(() => assignScout(save, { scoutId, targetType: 'EVENT', targetId: 'PATHWAY-2028-NCAA' }), 404, 'UNKNOWN_TARGET');
    expect(changes(save)).toBe(before);
    runScoutingPass(save);
    const mine = save.db.select().from(scoutingObservation).where(eq(scoutingObservation.teamId, USER)).all();
    expect(mine).toHaveLength(6);
    const ncaa = new Set(classProspects(save, 2027).filter((p) => p.pathway === 'NCAA').map((p) => p.id));
    expect(mine.every((o) => ncaa.has(o.subjectId) && o.type === 'FILM')).toBe(true);
    expect(scoutingView(save).assignments.find((a) => a.id === assignmentId)?.targetLabel).toBe('NCAA pathway');
    const replay = changes(save); runScoutingPass(save); expect(changes(save)).toBe(replay);
    assignScout(save, { scoutId, targetType: 'REGION', targetId: 'AFRICA' });
    expectAction(() => assignScout(save, { scoutId, targetType: 'REGION', targetId: 'ASIA' }), 409, 'SCOUT_BUSY');
    cancelAssignment(save, { assignmentId });
  } finally { await app.close(); }
});

it('expires coverage for an older pathway class without allocating it new-class evidence', () => {
  const save = fixture(); runScoutingPass(save);
  const scoutId = scoutingView(save).scouts[0]!.id;
  const { assignmentId } = assignScout(save, { scoutId, targetType: 'EVENT', targetId: 'PATHWAY-2027-NCAA' });
  save.db.insert(season).values({ season: 2027, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run(); ensureDraftClass(save, 2028);
  runScoutingPass(save);
  expect(scoutingView(save).assignments.find((a) => a.id === assignmentId)?.status).toBe('COMPLETED');
  expect(save.db.select().from(scoutingObservation).where(eq(scoutingObservation.teamId, USER)).all()).toEqual([]);
});
