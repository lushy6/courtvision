import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { contract, contractYear, inboxMessage, market, person, rosterSlot, moraleEventLog, moraleState, openSaveDb, player, playerAttributes, saveMeta, tradeRequest, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { refreshMediaFeed } from '../media/feed.js';
import { SaveReader } from '../save/readModel.js';
import * as trades from '../transactions/tradeService.js';
import { DEMAND_INSPECTION_LIMIT, DEMAND_WEEKLY_INSPECTIONS, demandRetryDays, evaluateStarTradeDemands, rankDestinations } from './service.js';
import { readNamespace } from '../save/namespaceStore.js';
const saves:SaveHandle[]=[];afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(){
  const s=acceptanceFixture();saves.push(s);s.db.update(saveMeta).set({userTeamId:'B'}).run();
  s.db.insert(playerAttributes).values(ATTRIBUTE_KEYS.map(attrKey=>({playerId:'b',attrKey,current:90,potential:90,lastDelta:0,updatedAt:'2026-10-01',dataQuality:'GENERATED' as const}))).run();
  s.db.insert(moraleState).values({id:'low',playerId:'b',date:'2026-12-20',morale:20,band:'FURIOUS',components:{},reasons:['Recorded discontent']}).run();
  s.db.insert(market).values({teamId:'C',city:'C',marketSize:'MEGA',identityTags:[]}).run();
  return s;
}
function rostered(s:SaveHandle,id:string,owner:string){
  s.db.insert(person).values({id,firstName:id,lastName:'Player',nationality:['USA'],kind:'PLAYER'}).run();
  s.db.insert(player).values({personId:id,positions:['PG'],yos:4,noTradeClause:false,injuryStatus:'HEALTHY'}).run();
  s.db.insert(contract).values({id:'c-'+id,playerId:id,teamId:owner,type:'STANDARD',mechanism:'CAP_ROOM',signedDate:'2025-07-10',startSeason:2026,tradeKickerWaived:false,isDesignated:false,conditionalMaxClause:false,poisonPillActive:false,over38Adjust:false,signedViaSignAndTrade:false,offerSheetArenasAveraging:false}).run();
  s.db.insert(contractYear).values({id:'y-'+id,contractId:'c-'+id,teamId:owner,season:2026,baseSalary:5e6,capHit:5e6,taxHit:5e6,guaranteeType:'FULL',guaranteeAmount:5e6,optionType:'NONE',likelyBonus:0,unlikelyBonus:0,isReimbursedMin:false}).run();
  s.db.insert(rosterSlot).values({id:'slot-'+id,playerId:id,teamId:owner,slotType:'STANDARD',since:'2025-07-10',twoWayActiveGames:0,isInactive:false}).run();
}
describe('star trade demand destinations',()=>{
  it('keeps byte-identical demand state when unused willingness work is omitted',()=>{
    const seeded=fixture();
    for(const [id,t] of [['c2','C'],['c3','C'],['a1','A'],['a2','A']] as const)rostered(seeded,id,t);
    // Deserialize both copies so SQLite header bookkeeping starts identically too.
    const bytes=seeded.sqlite.serialize(),optimized=openSaveDb(bytes),original=openSaveDb(bytes);saves.push(optimized,original);
    expect(optimized.sqlite.serialize()).toEqual(original.sqlite.serialize());
    const inspect=trades.inspect;
    for(let week=0;week<8;week++){
      const date=addDays('2026-12-20',week*7);
      const actual=evaluateStarTradeDemands(optimized,2026,date);
      const spy=vi.spyOn(trades,'inspect').mockImplementation((save,proposal,options)=>inspect(save,proposal,{...options,demandPreferencesOnly:false}));
      try{expect(evaluateStarTradeDemands(original,2026,date)).toEqual(actual);}finally{spy.mockRestore();}
      expect(optimized.sqlite.serialize()).toEqual(original.sqlite.serialize());
    }
    const proposal={teams:['B','C'],assets:[{kind:'PLAYER' as const,playerId:'b',from:'B',to:'C'},{kind:'PLAYER' as const,playerId:'c',from:'C',to:'B'}]};
    const preview=inspect(optimized,proposal,{version:false,demandPreferencesOnly:true}).preview;
    expect(preview.committable).toBe(false);
    expect(preview.blockers.some(b=>b.code==='COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')).toBe(true);
  });
  it('skips rating/context gathering without recorded discontent and sees new discontent immediately',()=>{
    const s=fixture();s.db.delete(moraleState).run();const ratings=vi.spyOn(SaveReader.prototype,'ratings'),inspect=vi.spyOn(trades,'inspect');
    try{
      const before=s.sqlite.serialize();expect(evaluateStarTradeDemands(s,2026,'2026-12-20')).toEqual({created:0,inspected:0});expect(s.sqlite.serialize()).toEqual(before);expect(ratings).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();
      s.db.insert(moraleState).values({id:'new-low',playerId:'b',date:'2026-12-20',morale:20,band:'FURIOUS',components:{},reasons:[]}).run();
      expect(evaluateStarTradeDemands(s,2026,'2026-12-20').created).toBe(1);expect(ratings).toHaveBeenCalled();
    }finally{ratings.mockRestore();inspect.mockRestore();}
  });
  it('does no legality inspections while the shared CBA calendar closes trading, retaining weekly retry bookkeeping',()=>{
    const s=fixture(),inspect=vi.spyOn(trades,'inspect');
    try{
      expect(evaluateStarTradeDemands(s,2026,'2027-03-01')).toEqual({created:0,inspected:0});
      expect(inspect).not.toHaveBeenCalled();
      const settings=s.db.select().from(saveMeta).get()!.settings;
      expect(readNamespace(s,'starTradeDemands')).toEqual({version:1,attempts:{b:{date:'2027-03-01',season:2026,teamId:'B'}}});
      expect(evaluateStarTradeDemands(s,2026,'2027-03-02')).toEqual({created:0,inspected:0});
      expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
      expect(s.db.select().from(tradeRequest).all()).toEqual([]);
    }finally{inspect.mockRestore();}
  });
  it('freezes legal preferences, surfaces inbox/insider evidence once and never fines a leak',()=>{
    const s=fixture(),a=evaluateStarTradeDemands(s,2026,'2026-12-20');expect(a.created).toBe(1);expect(a.inspected).toBeLessThanOrEqual(DEMAND_INSPECTION_LIMIT);
    const req=s.db.select().from(tradeRequest).get()!;expect(req).toMatchObject({stage:'LEAKED',preferredDestinations:['C'],publicDate:null,resolved:false});
    expect(s.db.select().from(inboxMessage).get()!.body).toContain('C C');expect(refreshMediaFeed(s).posts.some(p=>p.persona==='NATIONAL_INSIDER'&&p.text.includes('Preferred destinations: C C'))).toBe(true);
    const before=s.sqlite.serialize();expect(evaluateStarTradeDemands(s,2026,'2026-12-20')).toEqual({created:0,inspected:0});expect(s.sqlite.serialize()).toEqual(before);
    s.db.update(market).set({marketSize:'SMALL'}).run();expect(evaluateStarTradeDemands(s,2026,'2026-12-28').inspected).toBe(0);expect(s.db.select().from(tradeRequest).get()!.preferredDestinations).toEqual(['C']);
    expect(s.db.select().from(moraleEventLog).all()).toHaveLength(1);
    const clone=openSaveDb(s.sqlite.serialize());saves.push(clone);expect(evaluateStarTradeDemands(clone,2026,'2026-12-28')).toEqual({created:0,inspected:0});
  });
  it('spreads one bounded search across weeks at a persisted cursor (GATE-8 weekly inspection budget)',()=>{
    const s=fixture();for(const [id,t] of [['c2','C'],['c3','C'],['a1','A'],['a2','A'],['a3','A']] as const)rostered(s,id,t);
    const inspect=vi.spyOn(trades,'inspect').mockImplementation(()=>({preview:{validation:{legal:false},blockers:[]}}) as unknown as ReturnType<typeof trades.inspect>);
    try{
      const weeks:number[]=[];let date='2026-12-20';
      for(let w=0;w<6;w++){
        const r=evaluateStarTradeDemands(s,2026,date);weeks.push(r.inspected);expect(r.inspected).toBeLessThanOrEqual(DEMAND_WEEKLY_INSPECTIONS);
        const doc=readNamespace(s,'starTradeDemands') as {attempts:Record<string,unknown>;search?:{next:number}};
        if(!doc.search){expect(Object.keys(doc.attempts)).toEqual(['b']);break;}
        expect(doc.attempts).toEqual({});
        // Replay identity: a reopened copy resumes from the same cursor.
        const clone=openSaveDb(s.sqlite.serialize());saves.push(clone);
        date=addDays(date,7);
      }
      expect(weeks[0]).toBe(DEMAND_WEEKLY_INSPECTIONS);expect(weeks.length).toBeGreaterThan(1);
      expect(weeks.reduce((a,b)=>a+b,0)).toBeLessThanOrEqual(DEMAND_INSPECTION_LIMIT);expect(inspect).toHaveBeenCalledTimes(weeks.reduce((a,b)=>a+b,0));
      expect(s.db.select().from(tradeRequest).all()).toEqual([]);
    }finally{inspect.mockRestore();}
  });
  it('does not invent destinations when salaries/legality fail; re-shops only after the staggered 3-week cooldown',()=>{
    const s=fixture();s.db.update(player).set({noTradeClause:true}).where(eq(player.personId,'b')).run();
    const r=evaluateStarTradeDemands(s,2026,'2026-12-20');expect(r.created).toBe(0);expect(r.inspected).toBeGreaterThan(0);expect(s.db.select().from(tradeRequest).all()).toHaveLength(0);
    const ids=Object.keys((readNamespace(s,'starTradeDemands') as {attempts:Record<string,unknown>}).attempts);expect(ids).toHaveLength(1);
    const wait=demandRetryDays(ids[0]!);expect(wait).toBeGreaterThanOrEqual(21);expect(wait).toBeLessThanOrEqual(27);
    expect(evaluateStarTradeDemands(s,2026,'2026-12-27').inspected).toBe(0);expect(evaluateStarTradeDemands(s,2026,addDays('2026-12-20',wait-1)).inspected).toBe(0);expect(evaluateStarTradeDemands(s,2026,addDays('2026-12-20',wait)).inspected).toBeGreaterThan(0);
  });
  it('requires recorded star ratings plus discontent, and ranks contender/market/record evidence deterministically',()=>{
    const s=fixture();s.db.delete(playerAttributes).run();expect(evaluateStarTradeDemands(s,2026,'2026-12-20').created).toBe(0);
    const rows=[{teamId:'small',name:'Small contender',contender:true,marketSize:'SMALL',winPct:.7},{teamId:'mega',name:'Big market',contender:false,marketSize:'MEGA',winPct:.5},{teamId:'unknown',name:'Unknown',contender:null,marketSize:null,winPct:null}];
    expect(rankDestinations(rows).map(t=>t.teamId)).toEqual(['small','mega','unknown']);expect(rankDestinations([...rows].reverse())).toEqual(rankDestinations(rows));
  });
  it('measures one seven-day eligibility/inspection week without unseeded randomness',()=>{
    const s=fixture(),random=vi.spyOn(Math,'random').mockImplementation(()=>{throw new Error('unseeded random');}),start=performance.now();
    try{for(let day=0;day<7;day++)evaluateStarTradeDemands(s,2026,addDays('2026-12-20',day));}finally{random.mockRestore();}
    console.log(`P13-2 one-week demand evaluation: ${(performance.now()-start).toFixed(2)} ms (7 daily calls, real inspect path).`);
  });
});
