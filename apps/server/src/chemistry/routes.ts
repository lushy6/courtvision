import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { teamChemistryView } from './service.js';
export function registerChemistryRoutes(app:FastifyInstance,save:SaveHandle){
  app.get<{Params:{id:string}}>('/api/teams/:id/chemistry',async(req,reply)=>{
    const view=teamChemistryView(save,req.params.id.toUpperCase());
    return view??reply.code(404).send({message:'Team not found'});
  });
}
