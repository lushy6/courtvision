import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { ExecutiveStore } from './store.js';
import { collectExecutiveEvidence } from './collect.js';
import { isSandboxSave } from '../sandbox/quickStart.js';
import { existsSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export function registerExecutiveRoutes(app: FastifyInstance, options: { path: string; currentSave: () => SaveHandle | null }) {
  let store: ExecutiveStore | null = null;
  const get = () => store ??= new ExecutiveStore(options.path);
  const close = () => { store?.close(); store=null; };
  app.addHook('onClose', async()=>{store?.close();});
  app.get('/api/executive', async()=>get().view());
  app.get('/api/executive/export', async()=>get().export());
  app.post('/api/executive/sync', async(_req,reply)=>{
    const save=options.currentSave();
    if(!save)return reply.code(409).send({message:'Load a franchise to sync. The lifetime profile remains available.'});
    if(isSandboxSave(save))return reply.code(409).send({message:'Quick Start is a sandbox and never counts toward your executive profile.'});
    const evidence=save.sqlite.transaction(()=>collectExecutiveEvidence(save))();
    if(!evidence)return reply.code(422).send({message:'Lifetime lineage or GM tenure evidence unavailable. Legacy saves are not backfilled.'});
    return get().sync(evidence.lineage,evidence.metrics,evidence.facts);
  });
  app.post<{Params:{id:string}}>('/api/executive/achievements/:id/claim',async(req)=>get().claim(req.params.id));
  const invalid=(reply:{code:(n:number)=>{send:(b:unknown)=>unknown}},error:unknown)=>reply.code(400).send({message:error instanceof Error?error.message:'Invalid request.'});
  app.put('/api/executive/identity',async(req,reply)=>{try{return get().setIdentity(req.body);}catch(error){return invalid(reply,error);}});
  app.post('/api/executive/onboarding-seen',async()=>get().markOnboardingSeen());
  app.post<{Params:{id:string}}>('/api/executive/academy/:id/complete',async(req,reply)=>{try{return get().completeLesson(req.params.id);}catch(error){return invalid(reply,error);}});
  app.post<{Body:{confirmation?:string}}>('/api/executive/reset',async(req,reply)=>{
    if(req.body?.confirmation!=='RESET EXECUTIVE PROFILE')return reply.code(400).send({message:'Exact reset confirmation required.'});
    return get().reset(req.body.confirmation);
  });
  app.post<{Body:{confirmation?:string;profile?:unknown}}>('/api/executive/restore',{bodyLimit:16*1024*1024},async(req,reply)=>{
    if(req.body?.confirmation!=='RESTORE EXECUTIVE PROFILE')return reply.code(400).send({message:'Exact restore confirmation required.'});
    // Validate in memory before touching any existing profile. Keep the original SQLite file as a recovery copy.
    const verified=new ExecutiveStore(':memory:');
    try{verified.restore(req.body.profile,req.body.confirmation);}catch(error){verified.close();return reply.code(400).send({message:error instanceof Error?error.message:'Invalid profile export.'});}
    let previous:ReturnType<ExecutiveStore['export']>|null=null;
    try{previous=get().export();}catch{/* A verified export may recover an unreadable profile; do not overwrite the original. */}
    const incoming=verified.export();
    if(previous?.profileId===incoming.profileId){verified.restore(previous,req.body.confirmation);verified.restore(incoming,req.body.confirmation);}
    const payload=verified.export();verified.close();
    close();
    const backup=`${options.path}.before-restore-${randomUUID()}`;
    const hadFile=options.path!==':memory:'&&existsSync(options.path);
    if(hadFile)renameSync(options.path,backup);
    try{return get().restore(payload,req.body.confirmation);}
    catch(error){close();if(hadFile){if(existsSync(options.path))renameSync(options.path,`${options.path}.failed-recovery-${randomUUID()}`);renameSync(backup,options.path);}throw error;}
  });
}
