import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { coachingMarket, CoachingMarketError, hireCoach } from './ecosystem.js';
import { saveDelegation } from './delegation.js';
import { coachPerkView, CoachPerkError, unlockCoachPerk } from './progression.js';
import { GamePlanError } from '../save/gamePlan.js';
import { markRotationReviewed } from '../frontOffice/rotationReview.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

export function registerCoachingRoutes(app: FastifyInstance, save: SaveHandle) {
  app.put<{ Body: unknown }>('/api/coaching/delegation', async (req, reply) => {
    // Front Office: a saved Coach’s Board reviews the injuries affecting its locks and floors.
    try { const board = saveDelegation(save, req.body); markRotationReviewed(save, savedMetaColumns(save).userTeamId!); return board; }
    catch (e) { if (!(e instanceof GamePlanError)) throw e; return reply.code(e.statusCode).send({ message: e.message }); }
  });
  app.get('/api/coaching/market', async (_req, reply) => {
    try { return coachingMarket(save); }
    catch (e) { if (!(e instanceof CoachingMarketError)) throw e; return reply.code(e.statusCode).send({ message: e.message }); }
  });
  app.post<{ Body: unknown }>('/api/coaching/hire', async (req, reply) => {
    try { return hireCoach(save, req.body); }
    catch (e) { if (!(e instanceof CoachingMarketError)) throw e; return reply.code(e.statusCode).send({ message: e.message }); }
  });
  app.get('/api/coaching/perks', async (_req, reply) => {
    try { return coachPerkView(save); }
    catch (e) { if (!(e instanceof CoachPerkError)) throw e; return reply.code(e.statusCode).send({ message: e.message }); }
  });
  app.post<{ Body: unknown }>('/api/coaching/perks', async (req, reply) => {
    try { return unlockCoachPerk(save, req.body); }
    catch (e) { if (!(e instanceof CoachPerkError)) throw e; return reply.code(e.statusCode).send({ message: e.message }); }
  });
}
