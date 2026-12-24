import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { ExecutiveStore } from './store.js';
import { ACHIEVEMENTS } from './catalog.js';
import { registerExecutiveRoutes } from './routes.js';
import { collectExecutiveEvidence } from './collect.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { openSaveDb, saveMeta } from '@nba/schema';
import { seedSave } from '../save/newSave.js';

describe('global executive receipts', () => {
  it('recovers a corrupt global file from a verified export and preserves the damaged original',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'executive-recovery-')),path=join(dir,'executive.sqlite');
    const seed=new ExecutiveStore(':memory:');seed.sync('recovery',{championships:1});const exported=seed.export();seed.close();writeFileSync(path,'damaged profile');
    const app=Fastify();registerExecutiveRoutes(app,{path,currentSave:()=>null});
    try{
      expect((await app.inject('/api/executive')).statusCode).toBe(500);
      expect((await app.inject({method:'POST',url:'/api/executive/restore',payload:{confirmation:'RESTORE EXECUTIVE PROFILE',profile:exported}})).statusCode).toBe(200);
      expect((await app.inject('/api/executive')).json().metrics.championships).toBe(1);
      expect(readdirSync(dir).some(name=>name.includes('.before-restore-'))).toBe(true);
    }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('restoring an older export cannot unclaim an earned receipt in the same profile',()=>{
    const store=new ExecutiveStore(':memory:');
    try{
      store.sync('restore',{championships:1});const exported=store.export();store.claim('first_banner');
      store.restore(exported,'RESTORE EXECUTIVE PROFILE');expect(store.claim('first_banner').claimed).toBe(false);
    }finally{store.close();}
  });
  it('locks source slots so a restored branch cannot mint credit with fresh request identities',()=>{
    const store=new ExecutiveStore(':memory:');
    try{
      store.sync('fork',{trades:1,threeTeamTrades:1,fourTeamTrades:0},[{slot:'trade:0',sourceId:'original-request',metrics:{trades:1,threeTeamTrades:1,fourTeamTrades:0}}]);
      store.sync('fork',{trades:1,threeTeamTrades:0,fourTeamTrades:1},[{slot:'trade:0',sourceId:'restored-new-request',metrics:{trades:1,threeTeamTrades:0,fourTeamTrades:1}}]);
      expect(store.view().metrics).toMatchObject({trades:1,threeTeamTrades:1,fourTeamTrades:0});
      expect(store.view().achievements.find(a=>a.id==='four_way')?.earnedAt).toBeNull();
    }finally{store.close();}
  });
  it.each(ACHIEVEMENTS.filter(a=>a.category!=='Academy'))('earns $id only at its threshold, never from unavailable evidence',a=>{
    const store=new ExecutiveStore(':memory:');
    try{
      store.sync('boundary',{[a.metric]:null});expect(store.view().achievements.find(x=>x.id===a.id)?.earnedAt).toBeNull();
      store.sync('boundary',{[a.metric]:a.target-1});expect(store.view().achievements.find(x=>x.id===a.id)?.earnedAt).toBeNull();
      store.sync('boundary',{[a.metric]:a.target});expect(store.view().achievements.find(x=>x.id===a.id)?.earnedAt).not.toBeNull();
      expect(store.sync('boundary',{[a.metric]:a.target}).unlocked).toEqual([]);
    }finally{store.close();}
  });
  it('retains the original forty catalog entries plus four distinct ownership IDs', () => {
    expect(ACHIEVEMENTS).toHaveLength(45); expect(new Set(ACHIEVEMENTS.map(a=>a.id)).size).toBe(45);
    expect(ACHIEVEMENTS.filter(a=>a.id.startsWith('owner_'))).toHaveLength(4);
    const s=new ExecutiveStore(':memory:');
    try { expect(s.view().achievements.find(a=>a.id==='process')).toMatchObject({hidden:true,tier:'Platinum',progress:null}); } finally {s.close();}
  });
  it('deduplicates copies/restores, merges distinct franchises, and claims atomically across connections', () => {
    const dir=mkdtempSync(join(tmpdir(),'executive-test-')); const path=join(dir,'executive.sqlite');
    const a=new ExecutiveStore(path),b=new ExecutiveStore(path);
    try {
      expect(a.sync('lineage-a',{trades:50,regularWins:100,championships:1}).unlocked).toContain('first_banner');
      expect(b.sync('lineage-a',{trades:50,regularWins:100,championships:1}).unlocked).toEqual([]);
      b.sync('lineage-a',{trades:12,regularWins:20});
      expect(a.view().metrics.trades).toBe(50);
      a.sync('lineage-b',{trades:10,regularWins:25}); expect(b.view().metrics.trades).toBe(60);
      expect(a.claim('first_banner').claimed).toBe(true); expect(b.claim('first_banner').claimed).toBe(false);
      expect(b.claim('three_peat').claimed).toBe(false);
      expect(a.view().metrics.programsCompleted).toBeUndefined();
      expect(a.view().achievements.find(x=>x.id==='lab_rat')?.progress).toBeNull();
      expect(()=>a.reset('yes')).toThrow(); expect(a.export().version).toBe(1);
    } finally {a.close();b.close();}
    const reopened=new ExecutiveStore(path); try{expect(reopened.view().metrics.trades).toBe(60);expect(reopened.claim('first_banner').claimed).toBe(false);}finally{reopened.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('assigns identity only at creation and syncs clones without any franchise writes', () => {
    const save=openSaveDb(':memory:');seedSave(save,awardLeague(),{name:'Executive',saveSeed:41,userTeamId:'BOS'});
    const clone=openSaveDb(save.sqlite.serialize()); const store=new ExecutiveStore(':memory:');
    try{
      const bytes=save.sqlite.serialize(), evidence=collectExecutiveEvidence(save)!;
      expect(evidence.lineage).toEqual(collectExecutiveEvidence(clone)!.lineage);
      store.sync(evidence.lineage,evidence.metrics);store.sync(evidence.lineage,collectExecutiveEvidence(clone)!.metrics);
      expect(store.view().lineages).toBe(1);expect(save.sqlite.serialize()).toEqual(bytes);
      clone.db.update(saveMeta).set({settings:{}}).run();expect(collectExecutiveEvidence(clone)).toBeNull();
    }finally{store.close();save.close();clone.close();}
  });
  it('serves no-save profile, export and claims independently of franchise loading',async()=>{
    const app=Fastify();registerExecutiveRoutes(app,{path:':memory:',currentSave:()=>null});
    try{
      expect((await app.inject('/api/executive')).statusCode).toBe(200);
      expect((await app.inject('/api/executive/export')).json().version).toBe(1);
      expect((await app.inject({method:'POST',url:'/api/executive/sync'})).statusCode).toBe(409);
      expect((await app.inject({method:'POST',url:'/api/executive/achievements/first_banner/claim'})).json().claimed).toBe(false);
    }finally{await app.close();}
  });
});
