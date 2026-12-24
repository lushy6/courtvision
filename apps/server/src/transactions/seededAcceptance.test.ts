import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { contract, contractYear, injury, leagueFinancials, person, player, playerAttributes, rosterSlot, playerSeasonAdvanced, playerSeasonStats, trade, tradeOffer, openSaveDb } from '@nba/schema';
import { bpmFromOverall } from '@nba/engine';
import { eq } from 'drizzle-orm';
import { SaveReader } from '../save/readModel.js';
import { acceptanceFixture } from './acceptanceFixture.js';
import { commitTrade, validateTradeProposal } from './tradeService.js';
import { registerTradeRoutes } from './routes.js';
import type { Trade } from '@nba/cba';
const proposal: Trade = { teams: ['A', 'B'], assets: [
  { kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' }, { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' },
] };
function fixture() {
  const s = acceptanceFixture();
  // Reuse the existing two players with authoritative ownership and equal legal salary.
  s.sqlite.exec("UPDATE contract SET team_id='A' WHERE player_id='c'; UPDATE contract_year SET team_id='A' WHERE contract_id='c-c'; UPDATE roster_slot SET team_id='A' WHERE player_id='c'");
  for (const [id, owner, bpm] of [['b','B',0], ['c','A',6]] as const) {
    s.db.insert(playerSeasonAdvanced).values({ playerId: id, teamId: owner, season: 2026, seasonType: 'REGULAR_SEASON' , dirty: false, computedAt: '2026-12-20', bpm }).run();
    s.db.insert(playerSeasonStats).values({ playerId: id, teamId: owner, season: 2026, seasonType: 'REGULAR_SEASON' , gp: 20, gs: 20, secondsDs: 600*600,
      pts: 100, fgm: 40, fga: 80, fg3m: 10, fg3a: 30, ftm: 10, fta: 12, orb: 5, drb: 20, ast: 30, stl: 5, blk: 2, tov: 10, pf: 20, plusMinus: 0 }).run();
  }
  return s;
}
describe('trusted E2 production boundary', () => {
  it.each([1,4])('rejects the legal reviewed star/filler exchange with %i contract years and no writes', years => {
    const s=fixture();
    try {
      s.db.update(leagueFinancials).set({cap:170e6}).run();
      for (const [id,bpm,salaries] of [['b',7,[50e6,52e6,54e6,56e6]],['c',3,[5e6,5.3e6,5.6e6,7e6]]] as const) {
        s.db.update(playerSeasonAdvanced).set({bpm}).where(eq(playerSeasonAdvanced.playerId,id)).run();
        const row=s.db.select().from(contractYear).where(eq(contractYear.contractId,`c-${id}`)).get()!;
        s.db.update(contractYear).set({baseSalary:salaries[0],capHit:salaries[0],taxHit:salaries[0],guaranteeAmount:salaries[0]}).where(eq(contractYear.id,row.id)).run();
        for(let i=1;i<years;i++) s.db.insert(contractYear).values({...row,id:`future-${id}-${i}`,season:2026+i,baseSalary:salaries[i]!,capHit:salaries[i]!,taxHit:salaries[i]!,guaranteeAmount:salaries[i]!}).run();
      }
      const personRow=s.db.select().from(person).where(eq(person.id,'c')).get()!;
      const playerRow=s.db.select().from(player).where(eq(player.personId,'c')).get()!;
      const contractRow=s.db.select().from(contract).where(eq(contract.id,'c-c')).get()!;
      const year=s.db.select().from(contractYear).where(eq(contractYear.id,'y-c')).get()!;
      const slot=s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId,'c')).get()!;
      s.db.insert(person).values({...personRow,id:'filler'}).run();
      s.db.insert(player).values({...playerRow,personId:'filler'}).run();
      s.db.insert(contract).values({...contractRow,id:'c-filler',playerId:'filler'}).run();
      s.db.insert(contractYear).values({...year,id:'y-filler',contractId:'c-filler',baseSalary:40e6,capHit:40e6,taxHit:40e6,guaranteeAmount:40e6}).run();
      s.db.insert(rosterSlot).values({...slot,id:'slot-filler',playerId:'filler'}).run();
      s.db.insert(playerSeasonAdvanced).values({...s.db.select().from(playerSeasonAdvanced).where(eq(playerSeasonAdvanced.playerId,'c')).get()!,playerId:'filler',bpm:-1}).run();
      s.db.insert(playerSeasonStats).values({...s.db.select().from(playerSeasonStats).where(eq(playerSeasonStats.playerId,'c')).get()!,playerId:'filler'}).run();
      const p:Trade={...proposal,assets:[...proposal.assets,{kind:'PLAYER',playerId:'filler',from:'A',to:'B'},{kind:'CASH',amount:500_000,from:'A',to:'B'}]};
      const before=s.sqlite.serialize(); const v=validateTradeProposal(s,p);
      expect(s.sqlite.serialize()).toEqual(before); // previews are pure reads
      expect(v.validation.legal).toBe(true); expect(v.committable).toBe(false);
      // Multi-year terms are now valued (B9); the star is still protected by gross-WAR concentration.
      expect(v.acceptance).toMatchObject({accepted:false,checks:{concentration:false}});
      expect(v.acceptance!.components.find(c=>c.id==='b')!.years).toHaveLength(years);
      expect(v.acceptance!.reasons.map(r=>r.code)).toContain('AI_STAR_CONCENTRATION');
      const cmd={proposal:p,expectedVersion:v.version,idempotencyKey:'star-exploit'};
      expect(()=>commitTrade(s,cmd)).toThrow(expect.objectContaining({code:'TRADE_REJECTED'}));
      // The refusal is persisted negotiation memory only: no trade, ledger or ownership write.
      expect(s.db.select().from(tradeOffer).all()).toMatchObject([{id:'offer-star-exploit',status:'REJECTED',proposerTeamId:'A'}]);
      expect(s.db.select().from(trade).all()).toEqual([]);
      expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId,'b')).get()!.teamId).toBe('B');
      const after=s.sqlite.serialize();
      // Exact replay returns the stored refusal without re-evaluating or writing.
      expect(()=>commitTrade(s,cmd)).toThrow(expect.objectContaining({code:'TRADE_REJECTED'}));
      expect(s.sqlite.serialize()).toEqual(after);
      expect(()=>commitTrade(s,{...cmd,proposal:proposal})).toThrow(expect.objectContaining({code:'IDEMPOTENCY_CONFLICT'}));
    } finally {s.close();}
  });
  it('accepts explicit synthetic evidence through production HTTP and records one replayable receipt', async () => {
    const s = fixture(); const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const before = s.sqlite.serialize();
      const response = await app.inject({ method:'POST', url:'/api/trades/validate', payload:proposal });
      const v = response.json(); expect(response.statusCode).toBe(200);
      expect(v).toMatchObject({ committable: true, acceptance: { accepted: true, currency: 'SURPLUS_DOLLARS_V3', reasons: [{ code: 'AI_ACCEPTED' }] } });
      expect(s.sqlite.serialize()).toEqual(before);
      const cmd = { proposal, expectedVersion:v.version, idempotencyKey:'trusted' };
      expect((await app.inject({ method:'POST', url:'/api/trades/commit', payload:cmd })).json()).toEqual({ tradeId:'trade-trusted', applied:true });
      expect(s.db.select().from(trade).get()!.matchingPlan._acceptance).toEqual(v.acceptance);
      expect((await app.inject({ method:'POST', url:'/api/trades/commit', payload:cmd })).json()).toEqual({ tradeId:'trade-trusted', applied:false });
      expect(s.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { await app.close(); s.close(); }
  });
  it('reload/retry retains acceptance, and real evidence changes invalidate a preview', () => {
    const s = fixture();
    try {
      const v = validateTradeProposal(s, proposal);
      // Serialize into a fresh connection, as save reload does; no process state is retained.
      const dir = mkdtempSync(join(tmpdir(), 'e2-reload-'));
      const path = join(dir, 'save.sqlite'); writeFileSync(path, s.sqlite.serialize());
      const clone = openSaveDb(path);
      try { expect(validateTradeProposal(clone, proposal)).toEqual(v); } finally { clone.close(); rmSync(dir, { recursive:true, force:true }); }
      for(let i=0;i<10;i++) expect(validateTradeProposal(s, proposal)).toEqual(v);
      s.db.update(playerSeasonAdvanced).set({ bpm:-2 }).where(eq(playerSeasonAdvanced.playerId,'c')).run();
      expect(() => commitTrade(s, { proposal, expectedVersion:v.version, idempotencyKey:'stale' })).toThrow(expect.objectContaining({ code:'STALE_TRADE' }));
      expect(validateTradeProposal(s,proposal).committable).toBe(false);
    } finally { s.close(); }
  });
  it('cash splits, team ordering and asset ordering produce identical valuation without lowering the hurdle', () => {
    const s=fixture();
    try {
      const one: Trade={...proposal, assets:[...proposal.assets,{kind:'CASH',amount:100,from:'A',to:'B'}]};
      const split: Trade={teams:['B','A'],assets:[...proposal.assets].reverse().concat(Array.from({length:10},()=>({kind:'CASH' as const,amount:10,from:'A',to:'B'})))};
      expect(validateTradeProposal(s,split).acceptance).toEqual(validateTradeProposal(s,one).acceptance);
    } finally {s.close();}
  });
  it.each(['2026-12-20', '2026-12-20T23:59:59.999Z', '2026-12-21T00:30:00+02:00'])('accepts same UTC date evidence %s', computedAt => {
    const s = fixture();
    try { s.db.update(playerSeasonAdvanced).set({ computedAt }).run(); expect(validateTradeProposal(s,proposal).committable).toBe(true); }
    finally {s.close();}
  });
  it.each(['2026-12-21T00:00:00Z', '2026-02-30', '2026-12-20junk'])('blocks future or malformed evidence date %s', computedAt => {
    const s = fixture();
    try { s.db.update(playerSeasonAdvanced).set({ computedAt }).run(); expect(validateTradeProposal(s,proposal)).toMatchObject({committable:false,blockers:expect.arrayContaining([expect.objectContaining({code:'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE'})])}); }
    finally {s.close();}
  });
  it('values multi-year terms with the discount and aging curve instead of refusing them', () => {
    const s = fixture();
    try {
      const row=s.db.select().from(contractYear).where(eq(contractYear.contractId,'c-c')).get()!;
      s.db.insert(contractYear).values({...row,id:'future-c',season:2027}).run();
      s.sqlite.exec("UPDATE person SET birth_date='1992-01-01' WHERE id='c'");
      const v = validateTradeProposal(s,proposal);
      const c = v.acceptance!.components.find(x=>x.id==='c')!;
      expect(c.years.map(y=>y.offset)).toEqual([0,1]);
      expect(c.years[1]!.bpm).toBeLessThan(c.years[0]!.bpm); // a 34-year-old declines
      expect(c.years[1]!.weight).toBeCloseTo(v.acceptance!.economy.discountPerYear);
      expect(v.blockers.map(b=>b.code)).not.toContain('COUNTERPARTY_ACCEPTANCE_UNAVAILABLE');
    } finally {s.close();}
  });
  it('values options, partial guarantees and injuries on the real adapter', () => {
    const s = fixture();
    try {
      const row=s.db.select().from(contractYear).where(eq(contractYear.contractId,'c-c')).get()!;
      s.db.insert(contractYear).values({...row,id:'opt-c',season:2027,optionType:'PLAYER'}).run();
      s.db.update(contractYear).set({guaranteeType:'PARTIAL',guaranteeAmount:4e6}).where(eq(contractYear.id,'y-b')).run();
      s.db.insert(injury).values({id:'inj-c',playerId:'c',class:'MODERATE',bodyPart:'ankle',gameId:null,dateOccurred:'2026-12-15',expectedReturn:'2027-01-20',actualReturn:null,permanentEffects:null,earlyReturnOverride:false}).run();
      s.sqlite.exec("UPDATE player SET injury_status='Out (ankle)' WHERE person_id='c'");
      const v = validateTradeProposal(s,proposal);
      const c = v.acceptance!.components.find(x=>x.id==='c')!, b = v.acceptance!.components.find(x=>x.id==='b')!;
      expect(c.availability).toBeGreaterThan(0.6); expect(c.availability).toBeLessThan(1);
      expect(c.years[1]).toMatchObject({option:'PLAYER',decision:'OPT_OUT'}); // a +6 BPM player beats a $10M salary
      expect(b.years[0]!.guaranteed).toBe(4e6);
      // A season-ending injury is the one injury case that stays unvaluable.
      s.db.update(injury).set({expectedReturn:'2027-06-01'}).run();
      expect(validateTradeProposal(s,proposal).blockers).toContainEqual(expect.objectContaining({code:'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE',assetId:'c'}));
    } finally {s.close();}
  });
  it('a hot 15-game streak no longer replaces the public rating (work-queue Item 1)', () => {
    const s = fixture();
    try {
      s.db.insert(playerAttributes).values({ playerId:'c', attrKey:'speed', current:60, potential:70, lastDelta:0, updatedAt:'2026-10-01', dataQuality:'DERIVED' }).run();
      const rating = bpmFromOverall(new SaveReader(s).publicRatings(['c']).get('c')!.overall!);
      s.db.update(playerSeasonAdvanced).set({ bpm:12 }).where(eq(playerSeasonAdvanced.playerId,'c')).run();
      s.db.update(playerSeasonStats).set({ gp:15, secondsDs:500*600 }).where(eq(playerSeasonStats.playerId,'c')).run();
      const value = () => validateTradeProposal(s, proposal).acceptance!.components.find(x => x.id === 'c')!;
      // Before Item 1, 500 minutes and 10 games valued him at +12 alone. Now w = min(0.65, 500/1200, 15/30) = 5/12.
      expect(value().years[0]!.bpm).toBeCloseTo((5 / 12) * 12 + (7 / 12) * rating);
      expect(value().years[0]!.bpm).toBeLessThan(12 - 1);
      expect(value()).toEqual(value()); // deterministic: the same save gives the same valuation
    } finally { s.close(); }
  });
  it.each(['missing','dirty','future','negative','consent','pick','free','cash-split','sample','stats-missing','bpm-range','position','malformed-position','future-term'])('fails closed for %s', reason => {
    const s = fixture(); let p = structuredClone(proposal);
    try {
      if(reason==='sample') s.db.update(playerSeasonStats).set({secondsDs:1}).run();
      if(reason==='stats-missing') s.db.delete(playerSeasonStats).run();
      if(reason==='bpm-range') s.db.update(playerSeasonAdvanced).set({bpm:99}).run();
      if(reason==='injured') s.sqlite.exec("UPDATE player SET injury_status='OUT' WHERE person_id='c'");
      if(reason==='position') s.sqlite.exec("UPDATE player SET positions='[]' WHERE person_id='c'");
      if(reason==='malformed-position') s.sqlite.exec("UPDATE player SET positions='null' WHERE person_id='c'");
      if(reason==='partial') s.db.update(contractYear).set({guaranteeType:'PARTIAL'}).run();
      if(reason==='future-term') s.sqlite.exec("UPDATE contract_year SET season=2028 WHERE contract_id='c-c'");
      if(reason==='missing') s.db.delete(playerSeasonAdvanced).run();
      if(reason==='dirty') s.db.update(playerSeasonAdvanced).set({ dirty:true }).run();
      if(reason==='future') s.db.update(playerSeasonAdvanced).set({ computedAt:'2027-01-01' }).run();
      if(reason==='option') s.db.update(contractYear).set({ optionType:'PLAYER' }).run();
      if(reason==='negative') s.db.update(playerSeasonAdvanced).set({ bpm:-2 }).run();
      if(reason==='consent') { s.sqlite.exec("UPDATE player SET no_trade_clause=1 WHERE person_id='b'"); p.consents=['b']; }
      if(reason==='pick') p.assets=[...p.assets,{kind:'PICK',pickId:'absent',from:'A',to:'B'}];
      if(reason==='free') p.assets=p.assets.filter(a=>a.from==='B');
      if(reason==='cash-split') { p.assets=p.assets.filter(a=>a.from==='B'); for(let i=0;i<10;i++)p.assets=[...p.assets,{kind:'CASH',amount:1,from:'A',to:'B'}]; }
      const before=s.sqlite.serialize(); const v=validateTradeProposal(s,p); expect(v.committable).toBe(false);
      expect(()=>commitTrade(s,{proposal:p,expectedVersion:v.version,idempotencyKey:'rejected',acceptance:{accepted:true}})).toThrow(expect.objectContaining({code:'TRADE_REJECTED'}));
      // A legal exchange the AI refuses leaves only cooldown memory; everything else writes nothing.
      if(reason==='negative') { expect(s.db.select().from(tradeOffer).all()).toHaveLength(1); expect(s.db.select().from(trade).all()).toEqual([]); }
      else expect(s.sqlite.serialize()).toEqual(before);
    } finally {s.close();}
  });
});
