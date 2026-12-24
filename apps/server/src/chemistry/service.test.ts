import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { game, openSaveDb, person, player, playerGameLog, playerPersonality, playerTendencies, rosterSlot, saveMeta, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { personalityArchetype, runTeamChemistryWeek, teamChemistryView } from './service.js';
import { registerChemistryRoutes } from './routes.js';
const saves:SaveHandle[]=[];
afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(){
  const s=acceptanceFixture();saves.push(s);
  for(let i=0;i<5;i++){
    const id=`a${i}`;
    s.db.insert(person).values({id,firstName:id,lastName:'Player',nationality:['USA'],kind:'PLAYER'}).run();
    s.db.insert(player).values({personId:id,positions:['PG'],yos:8,noTradeClause:false,injuryStatus:'HEALTHY'}).run();
    s.db.insert(rosterSlot).values({id:`slot-${id}`,playerId:id,teamId:'A',slotType:'STANDARD',since:'2026-10-01',twoWayActiveGames:0,isInactive:false}).run();
    s.db.insert(playerPersonality).values({playerId:id,ego:80,professionalism:40,competitiveness:80,loyalty:50,temperament:50,greed:50,leadership:50,adaptability:50,mediaSavvy:50,durabilityMindset:50}).run();
    s.db.insert(playerTendencies).values({playerId:id,usage:i<2?80:50,threePoint:50,drive:50,post:50,midRange:50,pass:50,foulDraw:50,preferredSide:'NONE',hotSpots:0}).run();
  }
  s.db.insert(game).values({id:'played',season:2026,seasonType:'REGULAR_SEASON',date:'2026-10-31',homeTeamId:'A',awayTeamId:'B',neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:false,homeScore:110,awayScore:100,userInvolved:true}).run();
  for(let i=0;i<5;i++)s.db.insert(playerGameLog).values({gameId:'played',playerId:`a${i}`,season:2026,teamId:'A',opponentId:'B',isHome:true,started:true,role:'STARTER',secondsPlayedDs:18000,pts:20,fgm:8,fga:18,fg3m:2,fg3a:5,ftm:2,fta:3,orb:1,drb:3,ast:4,stl:1,blk:0,tov:2,pf:2,plusMinus:5,onCourtTeamPoss:60,onCourtOppPoss:60,onCourtPtsFor:70,onCourtPtsAgainst:65,fouledOut:false,injuredInGame:false}).run();
  return s;
}
function move(s:SaveHandle,id:string,status:'EXECUTED'|'VETOED'='EXECUTED'){
  s.db.insert(trade).values({id,date:'2026-11-08',season:2026,teamIds:['A','B'],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status}).run();
  s.db.insert(tradeAsset).values({id:`asset-${id}`,tradeId:id,assetType:'PLAYER',fromTeamId:'A',toTeamId:'B',refId:'a0'}).run();
}
describe('weekly chemistry evidence and persistence',()=>{
  it('persists only its namespace, reopens identically, and leaves GET/duplicates/rewinds/offseason byte-identical',async()=>{
    const s=fixture(),meta=s.db.select().from(saveMeta).get()!,before=s.sqlite.serialize();
    expect(teamChemistryView(s,'A')?.state).toBeNull();expect(s.sqlite.serialize()).toEqual(before);
    runTeamChemistryWeek(s,2026,'2026-11-01');
    const initial=teamChemistryView(s,'A')!;expect(initial.state).toMatchObject({score:60,starters:['a0','a1','a2','a3','a4']});
    expect(initial.state?.graph.feudPlayerIds).toEqual(['a0','a1']);
    expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject(meta.settings);
    const bytes=s.sqlite.serialize();
    for(const date of ['2026-11-01','2026-10-25','2026-11-03','2027-07-01'])runTeamChemistryWeek(s,2026,date);
    expect(s.sqlite.serialize()).toEqual(bytes);
    const reopened=openSaveDb(bytes);saves.push(reopened);expect(teamChemistryView(reopened,'A')).toEqual(initial);
    const app=Fastify();registerChemistryRoutes(app,s);
    try{expect((await app.inject('/api/teams/a/chemistry')).json()).toEqual(initial);expect((await app.inject('/api/teams/NOPE/chemistry')).statusCode).toBe(404);expect(s.sqlite.serialize()).toEqual(bytes);}finally{await app.close();}
    runTeamChemistryWeek(s,2026,'2026-11-08');expect(teamChemistryView(s,'A')?.state?.score).toBe(58.9);
  });
  it('charges a same-day executed starter departure once, without inventing a replacement lineup',()=>{
    const s=fixture();runTeamChemistryWeek(s,2026,'2026-11-01');
    move(s,'same-day');s.db.update(rosterSlot).set({teamId:'B'}).where(eq(rosterSlot.playerId,'a0')).run();
    runTeamChemistryWeek(s,2026,'2026-11-08');
    expect(teamChemistryView(s,'A')?.state).toMatchObject({score:56,starters:null,tradedStarterIds:['a0'],delta:{departures:-4,continuity:0,feud:0}});
    const bytes=s.sqlite.serialize();runTeamChemistryWeek(s,2026,'2026-11-08');expect(s.sqlite.serialize()).toEqual(bytes);
    runTeamChemistryWeek(s,2026,'2026-11-15');expect(teamChemistryView(s,'A')?.state?.delta.departures).toBe(0);
  });
  it('never mistakes a waived player or vetoed trade for executed departure evidence',()=>{
    const s=fixture();runTeamChemistryWeek(s,2026,'2026-11-01');move(s,'veto','VETOED');
    s.db.delete(rosterSlot).where(eq(rosterSlot.playerId,'a0')).run();
    runTeamChemistryWeek(s,2026,'2026-11-08');expect(teamChemistryView(s,'A')?.state?.delta.departures).toBe(0);
  });
  it.each([undefined,null,[],{version:99},{version:1,teams:{A:{date:'bad',score:80}}}])('treats malformed or absent persisted state as unavailable (%j)',raw=>{
    const s=fixture();s.db.update(saveMeta).set({settings:{draft:{keep:true},teamChemistry:raw}}).run();
    expect(teamChemistryView(s,'A')?.state).toBeNull();runTeamChemistryWeek(s,2026,'2026-11-01');
    expect(teamChemistryView(s,'A')?.state?.score).toBe(60);expect(s.db.select().from(saveMeta).get()!.settings.draft).toEqual({keep:true});
  });
  it('leaves unknown traits/usage explicit, hides future snapshots, and derives all five labels deterministically',()=>{
    const s=fixture(),p=s.db.select().from(playerPersonality).get()!;
    expect(personalityArchetype(undefined,10)).toBeNull();
    expect(personalityArchetype({...p,leadership:80,ego:60},8)).toBe('LOCKER_ROOM_VET');
    expect(personalityArchetype(p,8)).toBe('ME_FIRST_SCORER');
    expect(personalityArchetype({...p,professionalism:70},2)).toBe('ALPHA_COMPETITOR');
    expect(personalityArchetype({...p,ego:60,professionalism:80,durabilityMindset:80},2)).toBe('GYM_RAT');
    expect(personalityArchetype({...p,ego:40,competitiveness:40},2)).toBe('LAID_BACK');
    s.db.delete(playerPersonality).run();s.db.delete(playerTendencies).run();runTeamChemistryWeek(s,2026,'2026-11-01');
    const state=teamChemistryView(s,'A')!.state!;expect(state.graph.edges).toEqual([]);expect(state.graph.nodes.every(n=>!n.personalityKnown&&n.highUsage===null)).toBe(true);
    s.db.update(saveMeta).set({currentDate:'2026-10-30'}).run();expect(teamChemistryView(s,'A')?.state).toBeNull();
  });
});

