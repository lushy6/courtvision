import { afterEach, describe, expect, it } from 'vitest';
import { playerSeasonAdvanced, playerSeasonStats, seasonAwardRun, transactionLedger } from '@nba/schema';
import { gmProfileView } from '../franchise/gmProfile.js';
import { gmMovesView } from '../franchise/gmMoves.js';
import { refreshMoveGrades } from '../franchise/moveGrades.js';
import { cleanup, date, final, fixture, hasLeague, players, reopen, settings } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 GM tenure, signature ledger and value evidence',()=>{
  it('credits only verified tenure and records a dated one-season WS grade only after complete evidence',()=>{
    const s=fixture(),id=players(s)[0]!;date(s,'2028-06-01');final(s,'career-win','CHI','BOS');
    const receipt=(key:string,day:string)=>({id:key,transactionId:key,seq:0,timestamp:`${day}T12:00:00Z`,date:day,season:2026,phase:'REGULAR_SEASON_PRE_DEADLINE' as const,type:'SIGN' as const,teamId:'CHI',teamIds:['CHI'],playerIds:[id],pickIds:[],salaryDelta:10000000,cashDelta:0,notes:'Original signing receipt'});
    s.db.insert(transactionLedger).values([receipt('before-tenure','2026-09-01'),receipt('signature','2026-11-01')]).run();
    expect(gmProfileView(s).attribution).toBe('VERIFIED');expect(gmMovesView(s).moves.map(m=>m.id)).toEqual(['SIGN:signature']);expect(gmMovesView(s).moves[0]!.grade).toBeNull();expect(refreshMoveGrades(s).recorded).toBe(0);
    s.db.insert(playerSeasonStats).values({playerId:id,teamId:'CHI',season:2027,seasonType:'REGULAR_SEASON',gp:82,gs:82,secondsDs:1476000,pts:1640,fgm:600,fga:1200,fg3m:120,fg3a:360,ftm:320,fta:400,orb:82,drb:328,ast:410,stl:82,blk:41,tov:164,pf:164,plusMinus:100}).run();
    s.db.insert(playerSeasonAdvanced).values({playerId:id,teamId:'CHI',season:2027,seasonType:'REGULAR_SEASON',dirty:false,computedAt:'2028-04-20',ws:9}).run();
    s.db.insert(seasonAwardRun).values({id:'completed-2027',season:2027,modelVersion:'GAME_SEASON_AWARD_VOTING_V1',label:'Complete simulated season',seedKey:'41',inputDigest:'recorded',status:'RECOGNIZED',effectiveAt:'2028-04-21T00:00:00.000Z',pool:[{playerId:id,primaryTeamId:'CHI',loggedGames:82,fullGames:82,nearMissGames:0,nearMissUsed:0,status:'ELIGIBLE',route:'STANDARD',mvpScore:0,dpoyScore:0,tieKeys:null,participationEvidenceId:null}],results:{},coverageEvidenceIds:[`award-coverage:v1:2027:${id}`]}).run();
    expect(refreshMoveGrades(s).recorded).toBe(1);expect(gmMovesView(s).moves[0]!.grade).toMatchObject({letter:'A',score:9,method:'FOLLOWING_LEDGER_SEASON_WS_V1',gradedOn:'2028-06-01'});
    const bytes=s.sqlite.serialize();expect(refreshMoveGrades(s).recorded).toBe(0);expect(s.sqlite.serialize()).toEqual(bytes);expect(gmMovesView(reopen(s))).toEqual(gmMovesView(s));
    settings(s,{gmCareer:undefined});expect(gmProfileView(s)).toMatchObject({attribution:'UNAVAILABLE',career:null});expect(gmMovesView(s).moves.every(m=>!m.attributed&&m.grade===null)).toBe(true);
  });
});
