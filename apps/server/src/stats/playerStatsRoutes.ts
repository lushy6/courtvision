import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { playerStatsView } from './playerStats.js';
export function registerPlayerStatsRoutes(app:FastifyInstance,save:SaveHandle){
  app.get<{Params:{id:string};Querystring:{season?:string;split?:string}}>('/api/players/:id/stats',async(req,reply)=>{
    const {season,split}=req.query;
    if(season!==undefined&&season!=='career'&&!/^\d{4}$/.test(season)||split!==undefined&&!['REGULAR_SEASON','PLAYOFFS'].includes(split))return reply.code(400).send({message:'Use season=career or a four-digit year; split=REGULAR_SEASON or PLAYOFFS.'});
    try{const view=playerStatsView(save,req.params.id,season==='career'?'career':season===undefined?undefined:Number(season),split==='PLAYOFFS'?'PLAYOFFS':'REGULAR_SEASON');return view??reply.code(404).send({message:'Player not found'});}catch(e){if(e instanceof RangeError)return reply.code(404).send({message:e.message});throw e;}
  });
}
