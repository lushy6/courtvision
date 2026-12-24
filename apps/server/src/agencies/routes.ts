import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { agencyRelationsView } from './service.js';

/** P11-1: read-only agency relationships for the user's franchise. */
export function registerAgencyRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get('/api/agencies', async () => agencyRelationsView(save));
}
