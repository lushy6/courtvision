import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import * as hostModule from '../host.js';
import * as cup from '../season/cup.js';
import * as chemistry from '../chemistry/service.js';
import * as demands from '../demands/service.js';
import * as consequences from '../demands/consequences.js';
import * as media from '../media/feed.js';
import * as rivalries from '../rivalries/ledger.js';
import * as trades from '../transactions/tradeService.js';
import { SaveReader } from '../save/readModel.js';
import { compareRuns, runSoak, type SoakResult } from '../soak/fiveSeasonSoak.js';
import { DEFAULT_SCHEDULE, hasSchedule } from './fixtures.js';
import { measuredRequest } from './requestMeasurement.js';

/**
 * GATE-8 is OPT-IN: NBA_SOAK_10=1 [NBA_SOAK_SEASONS=10] [NBA_SOAK_SEED=41].
 * Smoke only: NBA_SOAK_10=1 NBA_SOAK_SEASONS=1 npx vitest run <this file> --maxWorkers=1.
 * Profiling a single replay after the identity smoke: additionally set NBA_SOAK_PROFILE_REPLAY=1.
 * This diagnostic runs one season and all performance/invariant assertions; it makes no identity claim.
 * Real public-route AUTO_GM_V3 seasons + one fresh first-season rerun; no debug state writes.
 * <25ms/week means INCREMENTAL Phase11/13/14 hook CPU wall time (nested calls counted once),
 * amortized over simulated calendar weeks, including explicit media/rivalry refresh per season.
 * Whole-league wall time is reported separately (p50/p95 per-advance wall time normalized to ms/week); each season must be <=1.25×
 * GATE-5 baseline6137s/6 simulated seasons (including replay), i.e.1278.542s/season.
 * Dates/schedule/dataset are real configured inputs; no real-results overwrite is requested.
 * War-room ticks remain user-driven and are never invoked by this harness.
 * Normal suite skips without NBA_SOAK_10; approved data/schedule absent also skips cleanly.
 */
const BASELINE_SEASON_MS=6137*1000/6,MAX_SEASON_MS=BASELINE_SEASON_MS*1.25;
const percentile=(values:number[],p:number)=>{const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]??0;};
interface HookStats {calls:number;totalMs:number;maxMs:number}
interface Telemetry {days:number;weekWall:number[];hooks:Map<string,number>;calls:Record<string,number>;categories:Record<string,HookStats>;depth:number;seasonRefreshes:number}
const fresh=():Telemetry=>({days:0,weekWall:[],hooks:new Map(),calls:{},categories:{},depth:0,seasonRefreshes:0});
let telemetry=fresh();
let demandDepth=0;
function timed<T>(name:string,save:SaveHandle,date:string|undefined,fn:()=>T):T{
  telemetry.calls[name]=(telemetry.calls[name]??0)+1;
  const outer=telemetry.depth===0;
  const day=outer?(date??save.db.select({date:saveMeta.currentDate}).from(saveMeta).get()!.date):undefined;
  const week=day?String(Math.floor(Date.parse(`${day}T12:00:00Z`)/(7*86400000))):'',start=performance.now();telemetry.depth++;
  try{return fn();}finally{
    telemetry.depth--;const elapsed=performance.now()-start,category=telemetry.categories[name]??={calls:0,totalMs:0,maxMs:0};
    category.calls++;category.totalMs+=elapsed;category.maxMs=Math.max(category.maxMs,elapsed);
    // Categories are inclusive (demand includes its nested fine check); amortized aggregate counts only outer calls.
    if(outer)telemetry.hooks.set(week,(telemetry.hooks.get(week)??0)+elapsed);
  }
}
afterEach(()=>vi.restoreAllMocks());
/**
 * League-health diagnostics (plan 2026-11-18 §4). Reported only: no bands are agreed yet, so nothing here gates.
 * Rebuild = a team under 30 wins that reaches 45+ within the next three seasons.
 */
function leagueHealth(result:SoakResult){
  const seasons=result.seasons.map(m=>({season:m.season,champion:m.champion,winsSd:Math.round(m.wins.sd*10)/10,ratingSd:m.ratingSpread?Math.round(m.ratingSpread.sd*10)/10:null,
    payroll:m.payroll&&{median:m.payroll.median,max:m.payroll.max,overTax:m.payroll.overTax,overApron2:m.payroll.overApron2,underFloor:m.payroll.underFloor},
    trades:m.trades.committed,cpuTrades:m.ledger.TRADE??null,faSignings:m.faSignings}));
  let bottoms=0,rebuilds=0;
  result.seasons.forEach((m,i)=>{for(const[team,w]of Object.entries(m.wins.byTeam))if(w<30&&i+3<result.seasons.length){bottoms++;if(result.seasons.slice(i+1,i+4).some(n=>(n.wins.byTeam[team]??0)>=45))rebuilds++;}});
  const champions=result.seasons.map(m=>m.champion).filter((c):c is string=>!!c);
  return {seasons,distinctChampions:new Set(champions).size,repeatChampions:champions.filter((c,i)=>i>0&&champions[i-1]===c).length,rebuild:{bottoms,rebuilds},
    tradesTotal:result.trades.filter(t=>t.outcome==='COMMITTED').length};
}

describe.skipIf(!process.env.NBA_SOAK_10||!hasSchedule)('GATE-8 combined ten-season acceptance (opt-in)',()=>{
  it('completes requested seasons with invariant preservation, bounded hook cost and a deterministic first-season replay',async()=>{
    const seasons=Number(process.env.NBA_SOAK_SEASONS??10),seed=Number(process.env.NBA_SOAK_SEED??41);
    const profileReplay=process.env.NBA_SOAK_PROFILE_REPLAY==='1';
    if(profileReplay&&seasons!==1)throw new Error('Profiling replay requires NBA_SOAK_SEASONS=1');
    expect(Number.isInteger(seasons)&&seasons>=1&&seasons<=10).toBe(true);expect(Number.isInteger(seed)&&seed>=0).toBe(true);
    const original={host:hostModule.buildHost,cup:cup.progressCup,chemistry:chemistry.runTeamChemistryWeek,demands:demands.evaluateStarTradeDemands,fines:consequences.processPublicDemandFines,landing:consequences.applyTradeDemandLanding,media:media.refreshMediaFeed,rivalries:rivalries.refreshRivalries,inspect:trades.inspect,ratings:SaveReader.prototype.ratings};
    vi.spyOn(cup,'progressCup').mockImplementation((...a)=>timed('cup',a[0],a[2],()=>original.cup(...a)));
    vi.spyOn(chemistry,'runTeamChemistryWeek').mockImplementation((...a)=>timed('chemistry',a[0],a[2],()=>original.chemistry(...a)));
    vi.spyOn(demands,'evaluateStarTradeDemands').mockImplementation((...a)=>{
      demandDepth++;try{return timed('demands',a[0],a[2],()=>original.demands(...a));}finally{demandDepth--;}
    });
    // Nested diagnostic categories do not add to the aggregate hook cost. Other consumers remain untimed.
    vi.spyOn(trades,'inspect').mockImplementation((...a)=>demandDepth?timed('demandInspect',a[0],a[2]?.clock?.date,()=>original.inspect(...a)):original.inspect(...a));
    vi.spyOn(SaveReader.prototype,'ratings').mockImplementation(function(this:SaveReader,...a){
      if(!demandDepth)return original.ratings.apply(this,a);
      const start=performance.now();try{return original.ratings.apply(this,a);}finally{
        const elapsed=performance.now()-start,category=telemetry.categories.demandRatings??={calls:0,totalMs:0,maxMs:0};
        category.calls++;category.totalMs+=elapsed;category.maxMs=Math.max(category.maxMs,elapsed);
      }
    });
    vi.spyOn(consequences,'processPublicDemandFines').mockImplementation((...a)=>timed('fines',a[0],a[1],()=>original.fines(...a)));
    vi.spyOn(consequences,'applyTradeDemandLanding').mockImplementation((...a)=>timed('landing',a[0],a[2],()=>original.landing(...a)));
    vi.spyOn(media,'refreshMediaFeed').mockImplementation((...a)=>timed('media',a[0],undefined,()=>original.media(...a)));
    vi.spyOn(rivalries,'refreshRivalries').mockImplementation((...a)=>timed('rivalries',a[0],undefined,()=>original.rivalries(...a)));
    vi.spyOn(hostModule,'buildHost').mockImplementation(async options=>{
      const host=await original.host({...options,schedulePath:DEFAULT_SCHEDULE});
      const hostOriginalInject=host.inject.bind(host) as (request:InjectOptions)=>Promise<LightMyRequestResponse>;
      const inject=(request:InjectOptions):Promise<LightMyRequestResponse>=>hostOriginalInject(request);
      // The soak exclusively uses the promise-based inject(options) overload. Delegate every request unchanged.
      const wrapped=(request:InjectOptions)=>measuredRequest(async()=>{
        const start=performance.now(),response=await inject(request);
        if(request.method==='POST'&&request.url==='/api/advance'&&response.statusCode===200){
          const result=response.json() as {daysAdvanced:number;stoppedReason:string};
          if(result.daysAdvanced>0){telemetry.days+=result.daysAdvanced;telemetry.weekWall.push((performance.now()-start)*7/result.daysAdvanced);}
          if(result.stoppedReason==='SEASON_COMPLETE'){
            for(const url of ['/api/media/refresh','/api/rivalries/refresh']){const refresh=await inject({method:'POST',url});if(refresh.statusCode!==200)throw new Error(`${url}: ${refresh.statusCode} ${refresh.body}`);}
            telemetry.seasonRefreshes++;
          }
        }
        return response;
      },()=>vi.clearAllMocks());
      host.inject=wrapped as unknown as typeof host.inject;return host;
    });
    const dir=mkdtempSync(join(tmpdir(),'nba-gate8-'));
    if(dirname(resolve(dir))!==resolve(tmpdir())||!basename(dir).startsWith('nba-gate8-'))throw new Error('Soak workspace escaped its temporary root');
    try{
      const runs:{result:SoakResult;timing:Telemetry;label:string}[]=[];
      const requestedRuns=profileReplay?[['replay',1] as const]:[['main',seasons] as const,['replay',1] as const];
      for(const [label,count]of requestedRuns){
        telemetry=fresh();
        const result=await runSoak({seed,seasons:count,workDir:join(dir,label),log:line=>console.log(`[GATE8 ${label}] ${line}`)});
        runs.push({result,timing:telemetry,label});
        const weeks=telemetry.days/7,hookMs=[...telemetry.hooks.values()].reduce((n,v)=>n+v,0);
        console.log(JSON.stringify({gate:'GATE-8',label,seed,seasonsRequested:count,seasonsCompleted:result.seasonsCompleted,blocker:result.blocker,simulatedWeeks:weeks,hookMsPerWeek:weeks?hookMs/weeks:null,hookWeekP50:percentile([...telemetry.hooks.values()],.5),hookWeekP95:percentile([...telemetry.hooks.values()],.95),simWallWeekP50:percentile(telemetry.weekWall,.5),simWallWeekP95:percentile(telemetry.weekWall,.95),seasonWallMs:result.seasons.map(s=>s.wallMs),baselineSeasonMs:BASELINE_SEASON_MS,limitSeasonMs:MAX_SEASON_MS,calls:telemetry.calls,hookCategories:Object.fromEntries(Object.entries(telemetry.categories).map(([name,s])=>[name,{...s,meanMs:s.totalMs/s.calls}]))}));
        console.log(JSON.stringify({gate:'GATE-8',label,diagnostics:leagueHealth(result)}));
        // A broken main run cannot provide a valid one-season replay comparison. Report its blocker intact.
        if(result.blocker)break;
      }
      const main=runs[0]!,replay=runs[1];
      expect(main.result.blocker,JSON.stringify(main.result.blocker)).toBeNull();expect(main.result.seasonsCompleted).toBe(seasons);
      if(!profileReplay){
        expect(replay?.result.blocker,JSON.stringify(replay?.result.blocker)).toBeNull();expect(replay).toBeDefined();
        const comparison=compareRuns(main.result,replay!.result);console.log(JSON.stringify({gate:'GATE-8',comparison}));expect(comparison.compared).toBeGreaterThan(0);expect(comparison.firstMismatch).toBeNull();
      }
      for(const {result,timing,label}of runs){
        expect(result.boundaries.flatMap(b=>b.checks.filter(c=>!c.pass).map(c=>`${b.label}: ${c.name}: ${c.detail}`))).toEqual([]);
        expect(timing.seasonRefreshes).toBe(result.seasonsCompleted);for(const hook of ['cup','chemistry','demands','media','rivalries'])expect(timing.calls[hook],`${label}:${hook} not exercised`).toBeGreaterThan(0);
        const save=openSaveDb(result.saveFile,{readonly:true,migrate:false});try{
          for(const season of result.seasons){
            const counts=save.sqlite.prepare(`SELECT t.id,COUNT(g.id) n FROM team t LEFT JOIN game g ON g.season=? AND g.season_type='REGULAR_SEASON' AND g.status='FINAL' AND (g.home_team_id=t.id OR g.away_team_id=t.id) GROUP BY t.id`).all(season.season) as {id:string;n:number}[];
            expect(counts).toHaveLength(30);expect(counts.filter(t=>t.n!==82)).toEqual([]);expect(season.wallMs).toBeLessThanOrEqual(MAX_SEASON_MS);
          }
          expect(save.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        }finally{save.close();}
        expect(timing.days).toBeGreaterThan(0);expect([...timing.hooks.values()].reduce((n,v)=>n+v,0)/(timing.days/7)).toBeLessThan(25);
      }
    }finally{if(process.env.NBA_SOAK_KEEP==='1')console.log('[GATE8] kept soak dir',dir);else rmSync(dir,{recursive:true,force:true});}
  },12*60*60*1000);
});
