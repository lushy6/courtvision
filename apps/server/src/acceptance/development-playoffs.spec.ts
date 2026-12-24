import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { programKeys, type AttrValues } from '@nba/dev';
import { GAME_ENGINE_VERSION, simulateGame, type TeamSnapshot } from '@nba/engine';
import { game, playerGameLog, playoffSeries, teamGameLog } from '@nba/schema';
import { weeklyTrainingGrowth } from '../development/training.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { saveRotation } from '../save/gamePlan.js';
import { applyPlayoffDynamics, playoffContext, playoffRotation, seriesMemory } from '../season/playoffDynamics.js';
import { cleanup, fixture, hasLeague, players, reopen } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-DEVELOPMENT-PLAYOFFS',()=>{
  it('development gain responds to age, minutes and coach quality while mentorship reserves IQ keys',()=>{
    const keys=programKeys('BADGE_FLOOR_GENERAL'),cur=Object.fromEntries(keys.map(k=>[k,60])) as AttrValues,pot=Object.fromEntries(keys.map(k=>[k,95])) as AttrValues;
    const input={playerId:'trainee',teamId:'CHI',program:'BADGE_FLOOR_GENERAL' as const,age:20,yos:1,mpg:30,coachRating:90,mentored:false};
    const run=(patch:Partial<typeof input>)=>weeklyTrainingGrowth(cur,pot,{...input,...patch},41,'2026-11-01');
    const sum=(a:AttrValues)=>keys.reduce((n,k)=>n+a[k],0),baseline=run({});
    expect(sum(baseline)).toBeGreaterThan(sum(run({age:32,yos:11})));expect(sum(baseline)).toBeGreaterThan(sum(run({coachRating:10})));
    expect(sum(baseline)).not.toBe(sum(run({mpg:0})));expect(run({mentored:true}).basketballIQ).toBe(60);expect(run({mentored:true}).playmaking).toBeGreaterThan(60);
    expect(run({})).toEqual(baseline);expect(keys.every(k=>cur[k]===60)).toBe(true);
  });
  it('keeps 240 minutes with8 players or7 for elimination/play-in, caps starters40/43 and bench30, and retains saved manual plans',()=>{
    const s=fixture(),ids=players(s).slice(0,10),mins=[35,34,33,32,30,24,20,16,10,6];
    const rotation:TeamSnapshot['rotation']={players:ids.map((playerId,i)=>({playerId,starter:i<5,targetMinutes:mins[i]!}))};
    for(const elimination of [false,true]){
      const r=playoffRotation(rotation,{round:'R1',gameNumber:elimination?7:2,elimination});
      expect(r.players.filter(p=>p.targetMinutes>0)).toHaveLength(elimination?7:8);expect(r.players.reduce((n,p)=>n+p.targetMinutes,0)).toBeCloseTo(240,6);
      for(const p of r.players)expect(p.targetMinutes).toBeLessThanOrEqual(p.starter?(elimination?43:40):30);
    }
    s.db.insert(playoffSeries).values({id:'play-in',season:2026,round:'PLAY_IN_FINAL',highSeedTeamId:'CHI',lowSeedTeamId:'BOS',bestOf:1,format:'SINGLE',gameIds:['play-in-g'],highWins:0,lowWins:0}).run();
    const ctx=playoffContext(s,{id:'play-in-g',seriesId:'play-in',isPlayoffs:false,seasonType:'PLAY_IN'})!;expect(ctx.elimination).toBe(true);expect(playoffRotation(rotation,ctx).players.filter(p=>p.targetMinutes>0)).toHaveLength(7);
    saveRotation(s,'CHI',ids.map((playerId,i)=>({playerId,role:i<5?'STARTER':'ROTATION',targetMinutes:mins[i]!})));
    const snap=buildTeamSnapshot(s,'CHI'),bytes=s.sqlite.serialize();expect(applyPlayoffDynamics(s,snap,ctx).rotation).toEqual(snap.rotation);expect(applyPlayoffDynamics(s,snap,null)).toBe(snap);expect(s.sqlite.serialize()).toEqual(bytes);
    expect(applyPlayoffDynamics(reopen(s),snap,ctx).rotation).toEqual(snap.rotation);
  });
  it('uses prior series boxes for CPU blitz/switch adjustments while preserving the managed team coverage',()=>{
    const s=fixture(),star=players(s,'BOS')[0]!;
    s.db.insert(playoffSeries).values({id:'series',season:2026,round:'R1',highSeedTeamId:'CHI',lowSeedTeamId:'BOS',bestOf:7,format:'2-2-1-1-1',gameIds:['g1','g2'],highWins:1,lowWins:0}).run();
    s.db.insert(game).values({id:'g1',season:2026,seasonType:'PLAYOFFS',date:'2027-04-20',homeTeamId:'CHI',awayTeamId:'BOS',seriesId:'series',neutralSite:false,status:'FINAL',isPlayoffs:true,isCupGame:false,userInvolved:true,homeScore:110,awayScore:100,periods:4}).run();
    const box={pts:100,fgm:40,fga:80,fg3m:15,fg3a:40,ftm:5,fta:8,orb:8,drb:30,ast:25,stl:5,blk:4,tov:12,pf:18};
    for(const teamId of ['CHI','BOS'])s.db.insert(teamGameLog).values({gameId:'g1',teamId,season:2026,isHome:teamId==='CHI',...box,possessionsExact:100,possessionsEstimate:100,chances:100,teamRebounds:2,timeoutsUsed:4,teamFoulsByPeriod:[4,4,4,6],lineScore:[25,25,25,25]}).run();
    s.db.insert(playerGameLog).values({gameId:'g1',playerId:star,season:2026,teamId:'BOS',opponentId:'CHI',isHome:false,started:true,role:'STARTER',secondsPlayedDs:22000,...box,pts:35,plusMinus:-5,onCourtTeamPoss:80,onCourtOppPoss:80,onCourtPtsFor:90,onCourtPtsAgainst:95,fouledOut:false,injuredInGame:false}).run();
    const ctx={seriesId:'series',gameId:'g2',round:'R1',gameNumber:2,elimination:false};
    expect(seriesMemory(s,'series','CHI','g1').games).toBe(0);expect(seriesMemory(s,'series','CHI','g2')).toMatchObject({games:1,oppTopScorerPpg:35,oppThreeRate:.5});
    const user=buildTeamSnapshot(s,'CHI'),cpu=buildTeamSnapshot(s,'BOS');user.tactics.pnrCoverageScheme='DROP';cpu.tactics.pnrCoverageScheme='DROP';
    expect(applyPlayoffDynamics(s,user,ctx).tactics.pnrCoverageScheme).toBe('DROP');expect(applyPlayoffDynamics(s,cpu,ctx).tactics.pnrCoverageScheme).toBe('SWITCH_ALL');
    s.db.update(playerGameLog).set({teamId:'CHI',opponentId:'BOS'}).where(eq(playerGameLog.gameId,'g1')).run();expect(applyPlayoffDynamics(s,cpu,ctx).tactics.pnrCoverageScheme).toBe('BLITZ_AND_RECOVER');
  });
  it('enables engine effects only through env.playoffs; absent/false regular-season outputs remain byte-identical',()=>{
    const s=fixture(),home=buildTeamSnapshot(s,'CHI'),away=buildTeamSnapshot(s,'BOS');
    const run=(playoffs?:boolean)=>simulateGame({gameId:'acceptance-playoff-effects',engineVersion:GAME_ENGINE_VERSION,gameSeed:41,home,away,env:{homeCourtAdvantage:.02,...(playoffs===undefined?{}:{playoffs})}},{sink:'full',seed:41});
    const regular=JSON.stringify(run()),off=JSON.stringify(run(false)),on=JSON.stringify(run(true));expect(off).toBe(regular);expect(on).not.toBe(regular);expect(JSON.stringify(run(true))).toBe(on);expect(JSON.stringify(run())).toBe(regular);
  },60000);
});
