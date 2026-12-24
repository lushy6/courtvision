import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { game, openSaveDb, playerGameLog, playerSeasonStats, teamGameLog, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { playerStatsView } from './playerStats.js';
import { registerPlayerStatsRoutes } from './playerStatsRoutes.js';
const saves:SaveHandle[]=[];afterEach(()=>{for(const s of saves.splice(0))s.close();});
const box={pts:20,fgm:10,fga:20,fg3m:0,fg3a:4,ftm:0,fta:5,orb:2,drb:4,ast:6,stl:1,blk:1,tov:5,pf:3};
function fixture(){const s=acceptanceFixture();saves.push(s);return s;}
function aggregate(s:SaveHandle,season=2026,teamId='B',pts=20,seasonType:'REGULAR_SEASON'|'PLAYOFFS'='REGULAR_SEASON'){
  s.db.insert(playerSeasonStats).values({playerId:'b',season,teamId,seasonType,gp:1,gs:1,secondsDs:18000,...box,pts,plusMinus:5}).run();
}
function logged(s:SaveHandle,id:string,teamId:string,pts=20){
  const opponentId=teamId==='B'?'A':'B';
  s.db.insert(game).values({id,season:2026,seasonType:'REGULAR_SEASON',date:'2026-11-01',homeTeamId:teamId,awayTeamId:opponentId,neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:false,homeScore:100,awayScore:90,periods:4,userInvolved:true}).run();
  s.db.insert(playerGameLog).values({gameId:id,playerId:'b',season:2026,teamId,opponentId,isHome:true,started:true,role:'STARTER',secondsPlayedDs:18000,...box,pts,plusMinus:5,onCourtTeamPoss:50,onCourtOppPoss:55,onCourtPtsFor:60,onCourtPtsAgainst:55,fouledOut:false,injuredInGame:false}).run();
  for(const t of [teamId,opponentId])s.db.insert(teamGameLog).values({gameId:id,teamId:t,season:2026,isHome:t===teamId,...box,pts:100,fgm:40,fga:80,fta:20,tov:10,orb:10,drb:30,possessionsExact:100,possessionsEstimate:99,chances:100,teamRebounds:2,timeoutsUsed:4,teamFoulsByPeriod:[2,2,2,2],lineScore:[25,25,25,25]}).run();
}
const metric=(v:ReturnType<typeof playerStatsView>,key:string)=>v!.line!.metrics.find(m=>m.key===key)!;
describe('recorded player statistics',()=>{
  it('sums traded-team stints once, recomputes ratios and keeps playoffs/career distinct',()=>{
    const s=fixture();aggregate(s);aggregate(s,2026,'C',40);aggregate(s,2025,'B',10);aggregate(s,2026,'B',30,'PLAYOFFS');logged(s,'b-game','B');logged(s,'c-game','C',40);
    const v=playerStatsView(s,'b',2026)!;expect(v.line!.totals).toMatchObject({gp:2,gs:2,pts:60,minutes:60,reb:12});expect(v.line!.perGame.pts).toBe(30);expect(v.line!.per36.pts).toBe(36);
    expect(v.line!.per100.pts).toBe(60);expect(metric(v,'ts').value).toBeCloseTo(60/(2*(40+.44*10))*100);
    expect(metric(v,'ortg').value).toBe(120);expect(metric(v,'drtg').value).toBe(100);expect(metric(v,'net').value).toBe(20);
    expect(metric(v,'ast').value).toBe(40);expect(metric(v,'trb').value).toBe(12);expect(metric(v,'usage').value).toBeCloseTo(54.4/123.5*100);
    expect(playerStatsView(s,'b','career')!.line!.totals.pts).toBe(70);expect(metric(playerStatsView(s,'b','career'),'usage').value).toBeNull();
    expect(playerStatsView(s,'b',2026,'PLAYOFFS')!.line!.totals.pts).toBe(30);expect(v.history.map(r=>r.season)).toEqual([2026,2025]);
  });
  it('uses logs only for absent aggregates and rejects partial/mismatched denominator evidence',()=>{
    const s=fixture();logged(s,'fallback','B');const v=playerStatsView(s,'b')!;expect(v.line!.totals.gp).toBe(1);expect(v.line!.notes.join(' ')).toContain('recorded game logs');
    aggregate(s);expect(playerStatsView(s,'b')!.line!.totals.pts).toBe(20);
    s.db.update(playerSeasonStats).set({gp:2}).run();const partial=playerStatsView(s,'b');expect(metric(partial,'ortg').value).toBeNull();expect(metric(partial,'usage').value).toBeNull();expect(partial!.line!.per100.pts).toBeNull();expect(metric(partial,'ts').value).not.toBeNull();
  });
  it('requires minimum samples and explicit nonzero denominators; never uses ratings or dirty advanced caches',()=>{
    const s=fixture();aggregate(s);s.db.update(playerSeasonStats).set({secondsDs:60,fga:1,fta:0,tov:0}).run();const v=playerStatsView(s,'b');
    expect(v!.line!.per36.pts).toBeNull();for(const k of ['ts','efg','astTo','usage','trb','ortg'])expect(metric(v,k).value).toBeNull();
    expect(metric(v,'fg').denominator).toBe(1);expect(v!.line!.notes.join(' ')).toContain('Small sample');
  });
  it('makes GET and reopen repeatable and byte-identical and validates selectors',async()=>{
    const s=fixture();aggregate(s);const before=s.sqlite.serialize(),view=playerStatsView(s,'b');
    const clone=openSaveDb(before);saves.push(clone);expect(playerStatsView(clone,'b')).toEqual(view);
    const app=Fastify();registerPlayerStatsRoutes(app,s);
    try{expect((await app.inject('/api/players/b/stats')).json()).toEqual(view);
      for(const query of ['season=bad','split=PLAY_IN'])expect((await app.inject(`/api/players/b/stats?${query}`)).statusCode).toBe(400);
      expect((await app.inject('/api/players/b/stats?season=1999')).statusCode).toBe(404);expect((await app.inject('/api/players/missing/stats')).statusCode).toBe(404);
      expect(s.sqlite.serialize()).toEqual(before);
    }finally{await app.close();}
  });
  it('leaves a missing split unavailable rather than treating it as zero appearances',()=>{
    const s=fixture();aggregate(s);expect(playerStatsView(s,'b',2026,'PLAYOFFS')!.line).toBeNull();
    s.db.delete(playerSeasonStats).where(eq(playerSeasonStats.playerId,'b')).run();expect(playerStatsView(s,'b')!.selectedSeason).toBeNull();
  });
});
