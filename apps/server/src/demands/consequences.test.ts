import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { contract, contractYear, game, inboxMessage, moraleEventLog, moraleState, rosterSlot, saveMeta, trade, tradeAsset, tradeRequest, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { executeTrade, inspect } from '../transactions/tradeService.js';
import { inspectFixedExtensionAt } from '../contracts/extensionReadService.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { chemistryWeek } from '../chemistry/reducer.js';
import { refreshMediaFeed } from '../media/feed.js';
import { settingsParseCount } from '../save/settingsMemo.js';
import { applyTradeDemandLanding, processPublicDemandFines, starDemandExtensionBlocker } from './consequences.js';
import { readNamespace } from '../save/namespaceStore.js';
vi.mock('../transactions/acceptance.js',async original=>({...await original<typeof import('../transactions/acceptance.js')>(),counterpartyAcceptanceBlocker:()=>null}));
const saves:SaveHandle[]=[];afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(preferred=['C'],stage:'LEAKED'|'PUBLIC_DEMAND'='LEAKED'){
  const s=acceptanceFixture();saves.push(s);const meta=s.db.select().from(saveMeta).get()!;
  const state=(teamId:string)=>chemistryWeek(null,{teamId,season:2026,date:'2026-12-15',starters:null,players:[],tradedStarterIds:[],streak:null,lastGameId:null});
  s.db.update(saveMeta).set({userTeamId:'B',settings:{...meta.settings,teamChemistry:{version:1,teams:{B:state('B'),C:state('C')}}}}).run();
  s.db.insert(tradeRequest).values({id:'request',playerId:'b',teamId:'B',stage,stageEnteredDate:'2026-12-01',leakedDate:'2026-12-01',publicDate:stage==='PUBLIC_DEMAND'?'2026-12-20':null,preferredDestinations:preferred,resolved:false}).run();return s;
}
function landing(s:SaveHandle){
  s.db.insert(trade).values({id:'moved',date:'2026-12-20',season:2026,teamIds:['B','C'],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status:'EXECUTED'}).run();
  s.db.insert(tradeAsset).values({id:'leg',tradeId:'moved',assetType:'PLAYER',fromTeamId:'B',toTeamId:'C',refId:'b'}).run();
  s.db.update(contract).set({teamId:'C'}).where(eq(contract.playerId,'b')).run();s.db.update(contractYear).set({teamId:'C'}).where(eq(contractYear.contractId,'c-b')).run();s.db.update(rosterSlot).set({teamId:'C'}).where(eq(rosterSlot.playerId,'b')).run();
}
describe('public-demand fines and landing consequences',()=>{
  it('probes only reached unassessed public requests, including same-day stage changes and rollback',()=>{
    const s=fixture(),before=s.sqlite.serialize();expect(processPublicDemandFines(s,'2026-12-20')).toBe(0);expect(s.sqlite.serialize()).toEqual(before);
    s.db.update(tradeRequest).set({stage:'PUBLIC_DEMAND',publicDate:'2026-12-21'}).run();expect(processPublicDemandFines(s,'2026-12-20')).toBe(0);
    expect(()=>s.sqlite.transaction(()=>{expect(processPublicDemandFines(s,'2026-12-21')).toBe(1);throw new Error('rollback');})()).toThrow('rollback');
    expect(processPublicDemandFines(s,'2026-12-21')).toBe(1);expect(processPublicDemandFines(s,'2026-12-21')).toBe(0);
  });
  it('batches same-day chemistry penalties without reparsing settings per fine',()=>{
    const s=fixture(['C'],'PUBLIC_DEMAND'),meta=s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({settings:{...meta.settings,unrelated:{source:'x'.repeat(1000000)}}}).run();
    s.db.insert(tradeRequest).values({id:'second-public',playerId:'b',teamId:'B',stage:'PUBLIC_DEMAND',stageEnteredDate:'2026-12-20',publicDate:'2026-12-20',preferredDestinations:['C'],resolved:false}).run();
    const parses=settingsParseCount();expect(processPublicDemandFines(s,'2026-12-20')).toBe(2);
    expect(settingsParseCount()-parses).toBeLessThanOrEqual(1);
    const settings=s.db.select().from(saveMeta).get()!.settings;
    expect(settings.unrelated).toEqual({source:'x'.repeat(1000000)});
    const teams=(readNamespace(s,'teamChemistry') as {teams:Record<string,{score:number;notes:string[]}>}).teams;
    expect(teams.B).toMatchObject({score:30});expect(teams.B!.notes.slice(-2)).toEqual(Array(2).fill('2026-12-20: Public trade demand (−15).'));
    expect(teams.C).toEqual((meta.settings.teamChemistry as {teams:Record<string,unknown>}).teams.C);
    expect(s.db.select().from(moraleEventLog).all()).toHaveLength(2);
    expect(s.db.select().from(inboxMessage).all()).toHaveLength(2);
    expect(processPublicDemandFines(s,'2026-12-21')).toBe(0);
  });
  it('assesses exactly one player fine, never team cash/cap, and publishes the receipt',()=>{
    const s=fixture(['C'],'PUBLIC_DEMAND'),years=s.db.select().from(contractYear).all();
    expect(processPublicDemandFines(s,'2026-12-20')).toBe(1);expect(processPublicDemandFines(s,'2026-12-21')).toBe(0);
    const log=s.db.select().from(moraleEventLog).get()!;expect(log.payload).toMatchObject({amount:150000,payer:'PLAYER',status:'ASSESSED',chemistryApplied:true});
    expect((readNamespace(s,'teamChemistry') as {teams:Record<string,{score:number}>}).teams.B!.score).toBe(45);expect(s.db.select().from(contractYear).all()).toEqual(years);
    expect(refreshMediaFeed(s).posts.some(p=>p.text.includes('$150,000 player-paid fine'))).toBe(true);
  });
  it.each([true,false])('applies preferred=%s morale/refusal once per executed trade, with read-only extension checks',preferred=>{
    const s=fixture(preferred?['C']:['A']);landing(s);expect(applyTradeDemandLanding(s,'moved','2026-12-20')).toBe(1);
    expect(s.db.select().from(moraleState).get()!.morale).toBe(preferred?78:42);expect(s.db.select().from(tradeRequest).get()!.resolved).toBe(true);
    const before=s.sqlite.serialize();expect(applyTradeDemandLanding(s,'moved','2026-12-20')).toBe(0);
    const refusal=starDemandExtensionBlocker(s,'b','C','2026-12-21');expect(refusal?.code??null).toBe(preferred?null:'STAR_DEMAND_PLAYER_REFUSAL');if(refusal)expect(refusal.kind).toBe('UNAVAILABLE');
    expect(s.sqlite.serialize()).toEqual(before);expect(starDemandExtensionBlocker(s,'b','C','2027-07-01')).toBeNull();
    const inspected=inspectFixedExtensionAt(s,{playerId:'b',contractId:'c-b',firstSeason:2027,salaries:[10000000,10000000]},{teamId:'C',clock:extensionClock('2026-12-21')});
    expect(inspected.blockers.some(b=>b.code==='STAR_DEMAND_PLAYER_REFUSAL')).toBe(!preferred);
  });
  it('the real atomic executor invokes the preferred-landing hook after roster movement',()=>{
    const s=fixture(),proposal={teams:['B','C'],assets:[{kind:'PLAYER' as const,playerId:'b',from:'B',to:'C'},{kind:'PLAYER' as const,playerId:'c',from:'C',to:'B'}]};
    s.sqlite.transaction(()=>{const check=inspect(s,proposal,{version:false});expect(check.preview.committable).toBe(true);executeTrade(s,proposal,check,{tradeId:'real',receipt:{test:true},timestamp:'2026-12-20T12:00:00Z'});})();
    expect(s.db.select().from(moraleState).get()!.morale).toBe(78);expect(applyTradeDemandLanding(s,'real','2026-12-20')).toBe(0);
  });
  it('uses recorded insertion order for two same-day landings instead of lexical trade IDs',()=>{
    const s=fixture(['C']);landing(s);applyTradeDemandLanding(s,'moved','2026-12-20');
    s.db.insert(tradeRequest).values({id:'second-request',playerId:'b',teamId:'C',stage:'LEAKED',stageEnteredDate:'2026-12-20',preferredDestinations:['A'],resolved:false}).run();
    s.db.insert(trade).values({id:'aaa-second',date:'2026-12-20',season:2026,teamIds:['C','B'],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status:'EXECUTED'}).run();
    s.db.insert(tradeAsset).values({id:'second-leg',tradeId:'aaa-second',assetType:'PLAYER',fromTeamId:'C',toTeamId:'B',refId:'b'}).run();
    applyTradeDemandLanding(s,'aaa-second','2026-12-20');
    expect(starDemandExtensionBlocker(s,'b','B','2026-12-21')?.code).toBe('STAR_DEMAND_PLAYER_REFUSAL');
  });
  it('missing preference/chemistry evidence stays unavailable, without invented penalties or fine on a leak',()=>{
    const s=fixture([]);s.db.update(saveMeta).set({settings:{}}).run();expect(processPublicDemandFines(s,'2026-12-20')).toBe(0);landing(s);applyTradeDemandLanding(s,'moved','2026-12-20');
    expect(s.db.select().from(moraleState).all()).toHaveLength(0);expect(starDemandExtensionBlocker(s,'b','C','2026-12-21')).toBeNull();expect(s.db.select().from(moraleEventLog).get()!.payload?.preferred).toBeNull();
  });
  it('lifts only the social refusal for recorded top-four All-Star evidence; later results do not replace that evidence',()=>{
    const s=fixture(['A']);landing(s);applyTradeDemandLanding(s,'moved','2026-12-20');
    expect(starDemandExtensionBlocker(s,'b','C','2027-02-22')?.code).toBe('STAR_DEMAND_PLAYER_REFUSAL');
    for(const [id,h,a]of [['ab','A','B'],['bc','B','C']] as const)s.db.insert(game).values({id,season:2026,seasonType:'REGULAR_SEASON',date:'2027-02-01',homeTeamId:h,awayTeamId:a,neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:false,homeScore:100,awayScore:90,userInvolved:true}).run();
    expect(starDemandExtensionBlocker(s,'b','C','2027-02-22')).toBeNull();
  });
});
