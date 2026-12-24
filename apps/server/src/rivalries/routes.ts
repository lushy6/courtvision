import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { refreshRivalries, rivalriesView } from './ledger.js';
export function registerRivalryRoutes(app:FastifyInstance,save:SaveHandle){
  app.get('/api/rivalries',async()=>rivalriesView(save));
  app.post('/api/rivalries/refresh',async()=>refreshRivalries(save));
}
