import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { storedCourtEvents } from './events.js';
export function registerCourtRoutes(app:FastifyInstance,save:SaveHandle){
  app.get<{Params:{id:string}}>('/api/games/:id/court-events',async(req,reply)=>storedCourtEvents(save,req.params.id)??reply.code(404).send({message:'Complete stored event history unavailable; verified replay may be used instead.'}));
}
