import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { moraleEventLog, moraleState, player, rosterSlot, trade, tradeAsset, tradeRequest } from '@nba/schema';
import { evaluateStarTradeDemands } from '../demands/service.js';
import { applyTradeDemandLanding, processPublicDemandFines, starDemandExtensionBlocker } from '../demands/consequences.js';
import { refreshMediaFeed } from '../media/feed.js';
import { cleanup, fixture, hasLeague, reopen, tradeScenario } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 star demands and landing consequences',()=>{
  it('freezes legal preferences, distinguishes leak/public fine, and persists non-preferred social refusal idempotently',()=>{
    const s=fixture(),id=tradeScenario(s).chi[0];s.db.update(player).set({overallOffset:100}).where(eq(player.personId,id)).run();
    const state={date:'2026-12-20',morale:20,band:'FURIOUS' as const,components:{},reasons:['Recorded acceptance scenario']};
    s.db.insert(moraleState).values({id:'demand-morale',playerId:id,...state}).onConflictDoUpdate({target:moraleState.playerId,set:state}).run();
    const first=evaluateStarTradeDemands(s,2026,'2026-12-20');expect(first.created).toBe(1);expect(first.inspected).toBeLessThanOrEqual(40);
    const request=s.db.select().from(tradeRequest).where(eq(tradeRequest.playerId,id)).all().find(r=>!r.resolved)!;expect(request.stage).toBe('LEAKED');expect(request.preferredDestinations.length).toBeGreaterThanOrEqual(1);expect(request.preferredDestinations.length).toBeLessThanOrEqual(3);
    expect(processPublicDemandFines(s,'2026-12-20')).toBe(0);expect(refreshMediaFeed(s).posts.some(p=>p.text.includes('Preferred destinations:'))).toBe(true);
    const clone=reopen(s);expect(evaluateStarTradeDemands(clone,2026,'2026-12-20')).toEqual({created:0,inspected:0});expect(clone.db.select().from(tradeRequest).where(eq(tradeRequest.id,request.id)).get()!.preferredDestinations).toEqual(request.preferredDestinations);
    s.db.update(tradeRequest).set({stage:'PUBLIC_DEMAND',publicDate:'2026-12-20'}).where(eq(tradeRequest.id,request.id)).run();expect(processPublicDemandFines(s,'2026-12-20')).toBe(1);expect(processPublicDemandFines(s,'2026-12-20')).toBe(0);
    expect(s.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventKind,'STAR_PUBLIC_DEMAND_FINE')).get()!.payload).toMatchObject({amount:150000,payer:'PLAYER'});
    const landing=['WAS','UTA','NYK','BOS','ATL'].find(t=>!request.preferredDestinations.includes(t))!;
    s.db.insert(trade).values({id:'demand-land',date:'2026-12-20',season:2026,teamIds:['CHI',landing],matchingPlan:{},createdTpeIds:[],hardCapsTriggered:[],consents:[],status:'EXECUTED'}).run();s.db.insert(tradeAsset).values({id:'demand-leg',tradeId:'demand-land',assetType:'PLAYER',fromTeamId:'CHI',toTeamId:landing,refId:id}).run();s.db.update(rosterSlot).set({teamId:landing}).where(eq(rosterSlot.playerId,id)).run();
    expect(applyTradeDemandLanding(s,'demand-land','2026-12-20')).toBe(1);expect(applyTradeDemandLanding(s,'demand-land','2026-12-20')).toBe(0);expect(s.db.select().from(moraleState).where(eq(moraleState.playerId,id)).get()!.morale).toBe(42);
    expect(starDemandExtensionBlocker(s,id,landing,'2026-12-21')).toMatchObject({kind:'UNAVAILABLE',code:'STAR_DEMAND_PLAYER_REFUSAL'});expect(starDemandExtensionBlocker(s,id,landing,'2027-07-01')).toBeNull();
  });
});
