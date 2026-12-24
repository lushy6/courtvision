import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { SaveReader } from '../save/readModel.js';
import { DevelopmentError, setGLeagueAssignment, updateDevelopmentPlan } from './programs.js';
import { setTrainingProgram } from './training.js';
import { teamDevelopmentDto } from './view.js';

const LABELS = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' } as const;

function fail(reply: FastifyReply, error: unknown) {
  if (!(error instanceof DevelopmentError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], message: error.message });
}

/** Phase 6 development plan: practice, camps, mentorship (PUT) and Development League assign/recall (POST). */
export function registerDevelopmentRoutes(app: FastifyInstance, save: SaveHandle, reader: SaveReader): void {
  const notFound = (id: string) => ({ statusCode: 404, error: 'Not Found', message: `Team ${id} not found` });
  app.get<{ Params: { id: string } }>('/api/teams/:id/development', async (req, reply) => {
    const r = teamDevelopmentDto(save, reader, req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(req.params.id));
  });
  app.put<{ Params: { id: string }; Body: unknown }>('/api/teams/:id/development', async (req, reply) => {
    const id = req.params.id.toUpperCase();
    try { updateDevelopmentPlan(save, id, req.body); } catch (error) { return fail(reply, error); }
    return teamDevelopmentDto(save, reader, id);
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/teams/:id/g-league', async (req, reply) => {
    const id = req.params.id.toUpperCase();
    try { setGLeagueAssignment(save, id, req.body); } catch (error) { return fail(reply, error); }
    return teamDevelopmentDto(save, reader, id);
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/teams/:id/training', async (req, reply) => {
    const id = req.params.id.toUpperCase();
    try { setTrainingProgram(save, id, req.body); } catch (error) { return fail(reply, error); }
    return teamDevelopmentDto(save, reader, id);
  });
}
