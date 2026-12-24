import { afterEach,describe,expect,it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openSaveDb, playerSeasonAdvanced, playerSeasonStats, saveMeta, seasonAwardRun, trade, tradeAsset, transactionLedger, type SaveHandle, type SeasonAwardPoolEntry } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { initialGmCareer } from './gmCareer.js';
import { gmMovesView } from './gmMoves.js';
import { evaluateMoveGrade, MOVE_GRADE_METHOD, productionGrade, refreshMoveGrades } from './moveGrades.js';
const saves:SaveHandle[]=[];
afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(kind:'TRADE'|'SIGN'|'EXTEND'|'DRAFT_PICK'='TRADE'){
  const s=acceptanceFixture();saves.push(s);const meta=s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({currentDate:'2028-05-01',settings:{...meta.settings,gmCareer:initialGmCareer('A','2026-10-01')}}).run();
  s.db.insert(trade).values({id:'executed',date:'2026-12-19',season:2026,teamIds:['A','B'],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status:'EXECUTED'}).run();
  for(const[id,from,to]of [['b','B','A'],['c','A','B']])s.db.insert(tradeAsset).values({id:`asset-${id}`,tradeId:'executed',assetType:'PLAYER',fromTeamId:from!,toTeamId:to!,refId:id!}).run();
  s.db.insert(transactionLedger).values({id:'ledger',transactionId:'move',seq:0,timestamp:'2026-12-19T12:00:00Z',date:'2026-12-19',season:2026,phase:'REGULAR_SEASON_PRE_DEADLINE',type:kind,teamId:'A',teamIds:['A','B'],playerIds:kind==='TRADE'?['b','c']:['b'],pickIds:kind==='DRAFT_PICK'?['original-pick']:[],salaryDelta:0,cashDelta:0,tradeId:kind==='TRADE'?'executed':null,notes:'Original receipt context'}).run();
  for(const[id,teamId,ws]of [['b','B',10],['c','C',3]] as const){
    s.db.insert(playerSeasonStats).values({playerId:id,teamId,season:2027,seasonType:'REGULAR_SEASON',gp:82,gs:82,secondsDs:1000000,pts:1000,fgm:400,fga:900,fg3m:100,fg3a:300,ftm:100,fta:120,orb:50,drb:100,ast:200,stl:50,blk:20,tov:100,pf:100,plusMinus:10}).run();
    s.db.insert(playerSeasonAdvanced).values({playerId:id,teamId,season:2027,seasonType:'REGULAR_SEASON',dirty:false,computedAt:'2028-04-18',ws}).run();
  }
  const pool:SeasonAwardPoolEntry[]=['b','c'].map(playerId=>({playerId,primaryTeamId:'B',loggedGames:82,fullGames:82,nearMissGames:0,nearMissUsed:0,status:'ELIGIBLE',route:'STANDARD',mvpScore:0,dpoyScore:0,tieKeys:null,participationEvidenceId:null}));
  s.db.insert(seasonAwardRun).values({id:'completion',season:2027,modelVersion:'GAME_SEASON_AWARD_VOTING_V1',label:'Final simulated season',seedKey:'test',inputDigest:'test',status:'RECOGNIZED',effectiveAt:'2028-04-20T12:00:00Z',pool,results:{},coverageEvidenceIds:['award-coverage:v1:2027:b','award-coverage:v1:2027:c']}).run();
  return s;
}
describe('recorded one-season Win Shares return grades',()=>{
  it.each(['TRADE','SIGN','EXTEND','DRAFT_PICK'] as const)('persists method/date/context for %s once; GET and reopen stay read-only',kind=>{
    const s=fixture(kind),before=s.sqlite.serialize();
    expect(gmMovesView(s).moves[0]?.grade).toBeNull();expect(s.sqlite.serialize()).toEqual(before);
    expect(refreshMoveGrades(s).recorded).toBe(1);const view=gmMovesView(s),g=view.moves[0]!.grade!;
    expect(g).toMatchObject({letter:'A',method:MOVE_GRADE_METHOD,gradedOn:'2028-05-01',evaluationSeason:2027,score:kind==='TRADE'?7:10});
    expect(g.context.notes).toBe('Original receipt context');expect(g.completionReceiptId).toBe('completion');
    const bytes=s.sqlite.serialize();expect(refreshMoveGrades(s).recorded).toBe(0);expect(s.sqlite.serialize()).toEqual(bytes);
    const clone=openSaveDb(bytes);saves.push(clone);expect(gmMovesView(clone)).toEqual(view);expect(s.sqlite.serialize()).toEqual(bytes);
  });
  it('does not cherry-pick player value from a cash/pick package',()=>{
    const s=fixture();s.db.insert(tradeAsset).values({id:'cash',tradeId:'executed',assetType:'CASH',fromTeamId:'A',toTeamId:'B',amount:1}).run();
    expect(refreshMoveGrades(s).recorded).toBe(0);expect(gmMovesView(s).moves[0]?.gradeReason).toContain('whole move remains ungraded');
  });
  it('leaves immature, dirty, missing-stint and unverified-tenure evidence ungraded',()=>{
    const s=fixture();s.db.update(saveMeta).set({currentDate:'2027-05-01'}).run();expect(refreshMoveGrades(s).recorded).toBe(0);
    s.db.update(saveMeta).set({currentDate:'2028-05-01'}).run();s.db.update(playerSeasonAdvanced).set({dirty:true}).run();expect(refreshMoveGrades(s).recorded).toBe(0);
    s.db.update(playerSeasonAdvanced).set({dirty:false}).run();s.db.update(playerSeasonStats).set({gp:81}).where(eq(playerSeasonStats.playerId,'c')).run();expect(refreshMoveGrades(s).recorded).toBe(0);
    expect(gmMovesView(s).moves[0]?.gradeReason).toContain('coverage');
    s.db.update(saveMeta).set({settings:{}}).run();expect(refreshMoveGrades(s).recorded).toBe(0);
  });
  it('hides a stored grade after context changes or time rewinds',()=>{
    const s=fixture();refreshMoveGrades(s);s.db.update(transactionLedger).set({notes:'Altered source'}).run();expect(gmMovesView(s).moves[0]?.grade).toBeNull();
    s.db.update(transactionLedger).set({notes:'Original receipt context'}).run();s.db.update(saveMeta).set({currentDate:'2027-12-01'}).run();expect(gmMovesView(s).moves[0]?.grade).toBeNull();
  });
  it('pins threshold boundaries and retains explicit zero WS rather than treating it as missing',()=>{
    expect([8,5,2,0,-.01].map(v=>productionGrade(v,false))).toEqual(['A','B','C','D','F']);
    expect([5,2,-2,-5,-5.01].map(v=>productionGrade(v,true))).toEqual(['A','B','C','D','F']);
    const s=fixture('SIGN');s.db.update(playerSeasonAdvanced).set({ws:0}).run();
    expect(evaluateMoveGrade(s,s.db.select().from(transactionLedger).get()!).grade?.letter).toBe('D');
  });
});
