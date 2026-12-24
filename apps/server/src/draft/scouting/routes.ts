import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { DraftActionError } from '../select.js';
import { assignScout, cancelAssignment, runScoutingPass, scoutingView, type ScoutingTarget } from './service.js';
import { saveUserBoard, userBoardView } from './boards.js';
import { mockDraftView } from './mocks.js';
import { examineProspect, medicalView } from './medical.js';

const LABELS = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' } as const;
const TARGETS: readonly ScoutingTarget[] = ['PROSPECT', 'REGION', 'EVENT'];
const ID = /^[\w-]{1,128}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function fail(reply: FastifyReply, error: unknown) {
  if (!(error instanceof DraftActionError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code, message: error.message });
}
const bad = (reply: FastifyReply, message: string) => reply.code(400).send({ statusCode: 400, error: LABELS[400], message });

/** Scouting (F2). GET is read only and returns the user team's estimates only. */
export function registerScoutingRoutes(app: FastifyInstance, save: SaveHandle): void {
  app.get('/api/scouting', async () => scoutingView(save));
  app.get('/api/scouting/board', async () => userBoardView(save));
  app.get('/api/scouting/mock', async () => mockDraftView(save));
  app.post<{ Body: unknown }>('/api/scouting/board', async (req, reply) => {
    const b = req.body;
    if (!isRecord(b) || typeof b.teamId !== 'string' || !ID.test(b.teamId) || !Number.isInteger(b.year)
      || typeof b.expectedState !== 'string' || !/^[a-f0-9]{64}$/.test(b.expectedState)
      || !Array.isArray(b.prospectIds) || b.prospectIds.length > 500 || !b.prospectIds.every((id) => typeof id === 'string' && ID.test(id))) {
      return bad(reply, 'Body must include teamId, year, expectedState and the complete ordered prospectIds list.');
    }
    try { return saveUserBoard(save, { teamId: b.teamId, year: b.year as number, expectedState: b.expectedState, prospectIds: b.prospectIds as string[] }); }
    catch (error) { return fail(reply, error); }
  });

  app.post('/api/scouting/pass', async (_req, reply) => {
    try {
      const before = scoutingView(save);
      const pass = runScoutingPass(save);
      const scouting = scoutingView(save);
      // The service runs every team; its leaguewide diagnostics are private to the simulation.
      const result = { date: pass.date, departmentsCreated: before.scouts.length === 0 && scouting.scouts.length > 0 ? 1 : 0,
        assignmentsCreated: Math.max(0, scouting.assignments.length - before.assignments.length),
        observations: pass.userObservations, userObservations: pass.userObservations };
      return { result, scouting };
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Body: unknown }>('/api/scouting/assign', async (req, reply) => {
    const b = req.body;
    if (!isRecord(b) || typeof b.scoutId !== 'string' || !ID.test(b.scoutId) || !TARGETS.includes(b.targetType as ScoutingTarget)
      || typeof b.targetId !== 'string' || !ID.test(b.targetId)) {
      return bad(reply, `Body must be { scoutId, targetType: ${TARGETS.join(' | ')}, targetId }.`);
    }
    try {
      const result = assignScout(save, { scoutId: b.scoutId, targetType: b.targetType as ScoutingTarget, targetId: b.targetId });
      return { ...result, scouting: scoutingView(save) };
    } catch (error) { return fail(reply, error); }
  });

  // P10-3: the user team's medical grades and private exams (null while scouting is closed).
  app.get('/api/scouting/medical', async () => medicalView(save));
  app.post<{ Body: unknown }>('/api/scouting/medical', async (req, reply) => {
    const b = req.body;
    if (!isRecord(b) || typeof b.prospectId !== 'string' || !ID.test(b.prospectId)) return bad(reply, 'Body must be { prospectId }.');
    try { return { exam: examineProspect(save, b.prospectId), medical: medicalView(save) }; } catch (error) { return fail(reply, error); }
  });

  app.post<{ Body: unknown }>('/api/scouting/cancel', async (req, reply) => {
    const b = req.body;
    if (!isRecord(b) || typeof b.assignmentId !== 'string' || !ID.test(b.assignmentId)) return bad(reply, 'Body must be { assignmentId }.');
    try { return { ...cancelAssignment(save, { assignmentId: b.assignmentId }), scouting: scoutingView(save) }; } catch (error) { return fail(reply, error); }
  });
}
