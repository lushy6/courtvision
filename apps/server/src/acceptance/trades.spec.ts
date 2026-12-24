import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { inboxMessage, player, rosterSlot, saveMeta, trade, tradeAsset, tradeOffer, transactionLedger, type SaveHandle } from '@nba/schema';
import { inspect, commitTrade } from '../transactions/tradeService.js';
import { searchOffers } from '../trades/finder.js';
import { setMarketTag, tradeMarketView } from '../trades/market.js';
import { captureOfferDelivery, isMutedOffer, setOfferDelivery } from '../trades/offerDelivery.js';
import { CPU_OFFER_CODE, expireCpuOffers, listCpuOffers, respondToCpuOffer, runCpuTradeDay } from '../transactions/cpuTrades.js';
import { cleanup, date, fixture, hasLeague, reopen, tradeScenario } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 trade workflows',()=>{
  it('delivery controls preserve CPU generation, transaction receipts and world ownership across replay',()=>{
    const on=fixture(),off=reopen(on);setOfferDelivery(off,{enabled:false});
    const digest=(s:SaveHandle)=>createHash('sha256').update(JSON.stringify([s.db.select().from(trade).all(),s.db.select().from(tradeAsset).all(),s.db.select().from(tradeOffer).all(),s.db.select().from(transactionLedger).all(),s.db.select().from(rosterSlot).all()])).digest('hex');
    for(let i=0;i<3;i++){
      const day=addDays(buildLeagueCalendar(2026).keyDates.tradeDeadline,-13+i);date(on,day);date(off,day);
      const run=(s:SaveHandle)=>s.sqlite.transaction(()=>runCpuTradeDay(s,day,{dayIndex:100+i,phase:'REGULAR_SEASON_PRE_DEADLINE'}))();
      const a=run(on),b=run(off);expect({...a,ms:0}).toEqual({...b,ms:0});expect(digest(on)).toBe(digest(off));expect(listCpuOffers(off)).toEqual([]);
    }
    setOfferDelivery(off,{enabled:true});expect(listCpuOffers(off)).toEqual([]);
  },60000);
  it('routes a three-team exchange atomically through real acceptance, preserves receipts, and ignores stale tags',()=>{
    const s=fixture(),a=tradeScenario(s),proposal={teams:['CHI','BOS','NYK'],assets:[{kind:'PLAYER' as const,playerId:a.chi[0],from:'CHI',to:'BOS'},{kind:'PLAYER' as const,playerId:a.chi[1],from:'CHI',to:'NYK'},{kind:'PLAYER' as const,playerId:a.bos,from:'BOS',to:'CHI'},{kind:'PLAYER' as const,playerId:a.nyk,from:'NYK',to:'CHI'}]};
    setMarketTag(s,{kind:'PLAYER',assetId:a.chi[0],status:'ON_THE_BLOCK'});
    const before=s.sqlite.serialize();s.db.update(player).set({noTradeClause:true}).where(eq(player.personId,a.nyk)).run();
    const blocked=inspect(s,proposal).preview;expect(blocked.committable).toBe(false);const owners=s.db.select().from(rosterSlot).all();
    expect(()=>commitTrade(s,{proposal,expectedVersion:blocked.version,idempotencyKey:'blocked'})).toThrow();expect(s.db.select().from(rosterSlot).all()).toEqual(owners);
    s.db.update(player).set({noTradeClause:false}).where(eq(player.personId,a.nyk)).run();
    const preview=inspect(s,proposal).preview;expect(preview.committable,JSON.stringify(preview.blockers)).toBe(true);expect(preview.acceptances?.every(a=>a.accepted)).toBe(true);
    const command={proposal,expectedVersion:preview.version,idempotencyKey:'three-team-acceptance'};
    const receipt=commitTrade(s,command);expect(receipt.applied).toBe(true);expect(commitTrade(s,command).applied).toBe(false);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId,a.chi[0])).get()!.teamId).toBe('BOS');expect(tradeMarketView(s).tags.some(t=>t.assetId===a.chi[0])).toBe(false);
    expect(tradeMarketView(reopen(s))).toEqual(tradeMarketView(s));expect(before.length).toBeGreaterThan(0);
  });
  it('finder proposals follow manual legality/acceptance and untouchable controls',()=>{
    const s=fixture(),a=tradeScenario(s),input={mode:'SHOP' as const,assets:[{kind:'PLAYER' as const,assetId:a.chi[0]}]},before=s.sqlite.serialize();
    const found=searchOffers(s,input,['BOS']);expect(found.offers.length).toBeGreaterThan(0);
    for(const offer of found.offers)expect(offer.preview).toEqual(inspect(s,offer.proposal).preview);
    expect(s.sqlite.serialize()).toEqual(before);setMarketTag(s,{kind:'PLAYER',assetId:a.chi[0],status:'UNTOUCHABLE'});
    expect(()=>searchOffers(s,input,['BOS'])).toThrow(/untouchable/i);
  });
  it('muted creation stays hidden after re-enable, rejects acceptance, and prunes expiration identity',()=>{
    const s=fixture(),a=tradeScenario(s),id='gate-muted';
    s.db.insert(tradeOffer).values({id,createdDate:'2026-12-20',proposerTeamId:'BOS',teamIds:['CHI','BOS'],status:'PROPOSED',isUserInvolved:true,roundNumber:1,legalityResult:{legal:true,violations:[],warnings:[{code:CPU_OFFER_CODE,detail:JSON.stringify({proposal:{teams:['CHI','BOS'],assets:[{kind:'PLAYER',playerId:a.bos,from:'BOS',to:'CHI'},{kind:'PLAYER',playerId:a.chi[0],from:'CHI',to:'BOS'}]},expires:'2026-12-23',window:'WEEKLY',motive:'BUY',proposer:'BOS',proposerUtility:1,userUtility:null})}]}}).run();
    setOfferDelivery(s,{enabled:false});expect(captureOfferDelivery(s,id)).toBe(false);setOfferDelivery(s,{enabled:true});
    expect(isMutedOffer(s,id)).toBe(true);expect(listCpuOffers(s)).toEqual([]);expect(()=>respondToCpuOffer(s,id,'ACCEPT')).toThrow(expect.objectContaining({code:'OFFER_MUTED'}));
    expireCpuOffers(s,'2026-12-24');expect(isMutedOffer(s,id)).toBe(true);expect(listCpuOffers(reopen(s))).toEqual([]);
    expect(s.db.select().from(inboxMessage).all().some(m=>m.id===`offer-${id}`)).toBe(false);expect(a.chi).toHaveLength(2);
  });
});
