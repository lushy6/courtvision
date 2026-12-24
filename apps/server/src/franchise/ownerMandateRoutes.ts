import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { commitOwnerMandate, currentMandate, ownerOffice, OwnershipError, requestOwnerRelief, setOwnerSandbox } from './ownerMandates.js';

export function registerOwnerMandateRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get('/api/owner-office', async () => ownerOffice(save));
  app.post<{ Body: Parameters<typeof requestOwnerRelief>[1] }>('/api/owner-office/relief', async (req, reply) => {
    try { return requestOwnerRelief(save, req.body ?? {}); }
    catch (e) { if (e instanceof OwnershipError) return reply.code(e.statusCode).send({ message: e.message }); throw e; }
  });
  app.post<{ Body: { enabled?: unknown } }>('/api/owner-office/sandbox', async (req, reply) => {
    try { return setOwnerSandbox(save, req.body?.enabled); }
    catch (e) { if (e instanceof OwnershipError) return reply.code(e.statusCode).send({ message: e.message }); throw e; }
  });
  app.post<{ Body: Parameters<typeof commitOwnerMandate>[1] }>('/api/owner-office/commit', async (req, reply) => {
    try { return commitOwnerMandate(save, req.body ?? {}); }
    catch (e) { if (e instanceof OwnershipError) return reply.code(e.statusCode).send({ message: e.message }); throw e; }
  });
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'POST' || !['/api/advance', '/api/live-game/start'].includes(req.url.split('?')[0]!)) return;
    const pkg = currentMandate(save);
    if (pkg?.eligibility === 'PRESEASON' && !pkg.commitment) return reply.code(409).send({ message: 'Review and accept your preseason mandate in the Owner’s Office before tipoff.', code: 'OWNER_COMMITMENT_REQUIRED' });
  });
}
