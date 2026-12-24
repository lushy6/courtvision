import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { GamePlanError } from '../save/gamePlan.js';
import { confirmRotationReview, frontOfficeTasks, StaleReviewError } from './rotationReview.js';

/** Front Office task rail. GET reads only; the confirmation POST returns the refreshed task list. */
export function registerFrontOfficeRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get('/api/front-office/tasks', async () => frontOfficeTasks(save));
  app.post<{ Body: unknown }>('/api/front-office/tasks/rotation-review/confirm', async (req, reply) => {
    try {
      const result = confirmRotationReview(save, req.body);
      return { result, ...frontOfficeTasks(save) };
    } catch (e) {
      if (e instanceof StaleReviewError) return reply.code(409).send({ code: 'STALE_REVIEW', message: e.message, ...frontOfficeTasks(save) });
      if (e instanceof GamePlanError) return reply.code(e.statusCode).send({ message: e.message });
      throw e;
    }
  });
}
