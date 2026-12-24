import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { cupView } from './view.js';
export function registerCupViewRoutes(app:FastifyInstance,save:SaveHandle){
  app.get<{Querystring:{season?:string}}>('/api/cup',async(req,reply)=>{
    if(req.query.season!==undefined&&!/^\d{4}$/.test(req.query.season))return reply.code(400).send({message:'Season must be a four-digit start year.'});
    try{return cupView(save,req.query.season===undefined?undefined:Number(req.query.season));}catch(e){if(e instanceof RangeError)return reply.code(404).send({message:e.message});throw e;}
  });
}
