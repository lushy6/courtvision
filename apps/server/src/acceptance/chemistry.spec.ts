import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { playerGameLog, playerPersonality, playerTendencies, rosterSlot, trade, tradeAsset } from '@nba/schema';
import { runTeamChemistryWeek, teamChemistryView } from '../chemistry/service.js';
import { cleanup, date, final, fixture, hasLeague, players, reopen } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 weekly chemistry evidence',()=>{
  it('tracks recorded starters/cliques, charges an executed departure once, and keeps repeated/rewound reads pure',()=>{
    const s=fixture(),ids=players(s),starters=ids.slice(0,5);date(s,'2026-11-20');final(s,'starter-evidence','CHI','BOS','2026-10-31');
    for(const [index,id]of ids.entries()){
      const traits={ego:index<2?80:40,professionalism:index<2?40:80,competitiveness:80,loyalty:50,temperament:50,greed:50,leadership:50,adaptability:50,mediaSavvy:50,durabilityMindset:80};
      s.db.insert(playerPersonality).values({playerId:id,...traits}).onConflictDoUpdate({target:playerPersonality.playerId,set:traits}).run();
      s.db.update(playerTendencies).set({usage:index<2?80:20}).where(eq(playerTendencies.playerId,id)).run();
    }
    for(const id of starters)s.db.insert(playerGameLog).values({gameId:'starter-evidence',playerId:id,season:2026,teamId:'CHI',opponentId:'BOS',isHome:true,started:true,role:'STARTER',secondsPlayedDs:18000,pts:20,fgm:8,fga:16,fg3m:2,fg3a:5,ftm:2,fta:3,orb:1,drb:4,ast:3,stl:1,blk:0,tov:2,pf:2,plusMinus:5,onCourtTeamPoss:60,onCourtOppPoss:60,onCourtPtsFor:65,onCourtPtsAgainst:60,fouledOut:false,injuredInGame:false}).run();
    runTeamChemistryWeek(s,2026,'2026-11-01');expect(teamChemistryView(s,'CHI')!.state!.score).toBe(60);
    runTeamChemistryWeek(s,2026,'2026-11-08');expect(teamChemistryView(s,'CHI')!.state).toMatchObject({score:58.9,delta:{continuity:.4,feud:-1.5}});
    s.db.insert(trade).values({id:'chemistry-departure',date:'2026-11-15',season:2026,teamIds:['CHI','BOS'],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status:'EXECUTED'}).run();
    s.db.insert(tradeAsset).values({id:'chemistry-leg',tradeId:'chemistry-departure',assetType:'PLAYER',fromTeamId:'CHI',toTeamId:'BOS',refId:starters[0]!}).run();s.db.update(rosterSlot).set({teamId:'BOS'}).where(eq(rosterSlot.playerId,starters[0]!)).run();
    runTeamChemistryWeek(s,2026,'2026-11-15');expect(teamChemistryView(s,'CHI')!.state).toMatchObject({score:54.9,starters:null,delta:{departures:-4,feud:0}});
    const before=s.sqlite.serialize();runTeamChemistryWeek(s,2026,'2026-11-15');runTeamChemistryWeek(s,2026,'2026-11-01');expect(s.sqlite.serialize()).toEqual(before);expect(teamChemistryView(reopen(s),'CHI')).toEqual(teamChemistryView(s,'CHI'));
  });
});
