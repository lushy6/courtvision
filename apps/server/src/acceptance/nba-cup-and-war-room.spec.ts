import { afterEach, describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { and, eq, like } from 'drizzle-orm';
import { contractYear, game, inboxMessage, playoffSeries, saveMeta, teamFinanceSeason } from '@nba/schema';
import { ensureSchedule } from '../season/loop.js';
import { readOfficialSchedule, scheduleSourceOf } from '../season/officialSchedule.js';
import { CUP_PRIZE_PER_PLAYER, cupGroups, progressCup, rankGroup, type CupGroupRow } from '../season/cup.js';
import { seasonSeries } from '../season/postseason.js';
import { inspect } from '../transactions/tradeService.js';
import { setMarketTag } from '../trades/market.js';
import { WAR_ROOM_TICKS, warRoomTick, warRoomView } from '../trades/warRoom.js';
import { cleanup, date, DEFAULT_SCHEDULE, final, fixture, hasLeague, hasSchedule, settings, tradeScenario } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasSchedule)('GATE-6 League Cup flex scheduling and prizes',()=>{
  it('expands 80 to82 games per team, preserves one game per date, and keeps Cup prize outside cap/cash',()=>{
    const s=fixture(),cal=buildLeagueCalendar(2026).keyDates,file=readOfficialSchedule(DEFAULT_SCHEDULE)!;
    settings(s,{scheduleSource:scheduleSourceOf(file)});expect(ensureSchedule(s,{schedulePath:DEFAULT_SCHEDULE})).toBe(1200);
    const initial=s.db.select().from(game).all();expect(new Set([...new Set(initial.flatMap(g=>[g.homeTeamId,g.awayTeamId]))].map(id=>initial.filter(g=>g.homeTeamId===id||g.awayTeamId===id).length))).toEqual(new Set([80]));
    const cap=s.db.select().from(contractYear).all(),cash=s.db.select().from(teamFinanceSeason).all();
    s.db.update(game).set({status:'FINAL',homeScore:100,awayScore:90,periods:4,lineScore:{home:[25,25,25,25],away:[20,20,25,25]}}).where(eq(game.isCupGame,true)).run();
    for(let n=0;n<14;n++){
      const day=addDays(cal.cupKnockoutStart,n);progressCup(s,2026,day);
      const scheduled=s.db.select().from(game).where(and(eq(game.isCupGame,true),eq(game.status,'SCHEDULED'))).all();
      for(const g of scheduled.filter(g=>g.seriesId&&g.date<=day))s.db.update(game).set({status:'FINAL',homeScore:100,awayScore:90,periods:4,lineScore:{home:[25,25,25,25],away:[20,20,25,25]}}).where(eq(game.id,g.id)).run();
      progressCup(s,2026,day);
    }
    const games=s.db.select().from(game).all(),regular=games.filter(g=>g.seasonType==='REGULAR_SEASON');expect(regular).toHaveLength(1230);
    for(const id of new Set(regular.flatMap(g=>[g.homeTeamId,g.awayTeamId])))expect(regular.filter(g=>g.homeTeamId===id||g.awayTeamId===id)).toHaveLength(82);
    const occupied=games.flatMap(g=>[`${g.date}:${g.homeTeamId}`,`${g.date}:${g.awayTeamId}`]);expect(new Set(occupied).size).toBe(occupied.length);
    expect(seasonSeries(s,2026).size).toBe(0);expect(s.db.select().from(playoffSeries).where(like(playoffSeries.round,'CUP_%')).all().every(r=>r.winnerTeamId)).toBe(true);
    const history=s.db.select().from(saveMeta).get()!.settings.cupHistory as Record<string,{prizePerPlayer:number;winnerTeamId:string}>;
    expect(history[2026]?.prizePerPlayer).toBe(CUP_PRIZE_PER_PLAYER);expect(s.db.select().from(inboxMessage).where(eq(inboxMessage.id,'2026-cup-champion')).get()!.body).toContain('cap-exempt');
    expect(s.db.select().from(contractYear).all()).toEqual(cap);expect(s.db.select().from(teamFinanceSeason).all()).toEqual(cash);
    const before=s.sqlite.serialize();progressCup(s,2026,addDays(cal.cupKnockoutStart,14));expect(s.sqlite.serialize()).toEqual(before);
  });
});
describe.skipIf(!hasLeague)('GATE-6 regulation scoring and deadline war room',()=>{
  it('uses regulation-only lines, exact score-only4Q totals, OT ties and unavailable evidence without guessing',()=>{
    const s=fixture();final(s,'ot','CHI','BOS');s.db.update(game).set({isCupGame:true,periods:5,homeScore:115,awayScore:110,lineScore:{home:[25,25,25,25,15],away:[25,25,25,25,10]}}).where(eq(game.id,'ot')).run();
    expect(cupGroups(s,2026)[0]!.rows.find(r=>r.teamId==='CHI')).toMatchObject({wins:1,pointDiff:0,points:100});
    s.db.update(game).set({lineScore:null}).where(eq(game.id,'ot')).run();expect(cupGroups(s,2026)[0]!.rows.find(r=>r.teamId==='CHI')).toMatchObject({pointDiff:0,points:null});
    s.db.update(game).set({periods:4}).where(eq(game.id,'ot')).run();expect(cupGroups(s,2026)[0]!.rows.find(r=>r.teamId==='CHI')).toMatchObject({pointDiff:5,points:115});
    s.db.update(game).set({periods:null}).where(eq(game.id,'ot')).run();expect(cupGroups(s,2026)[0]!.rows[0]).toMatchObject({pointDiff:null,points:null});
    const rows:CupGroupRow[]=[{teamId:'CHI',wins:3,losses:1,rank:0,pointDiff:50,points:500},{teamId:'BOS',wins:3,losses:1,rank:0,pointDiff:0,points:null}];
    expect(rankGroup(rows,[],new Map([['CHI',.2],['BOS',.8]]),41)[0]!.teamId).toBe('CHI');
    rows[1]!.pointDiff=null;expect(rankGroup(rows,[],new Map([['CHI',.2],['BOS',.8]]),41)[0]!.teamId).toBe('BOS');
  });
  it('runs all12 ticks, restricts bids to contenders, adds legal second-round sweeteners and replays identically',()=>{
    const run=()=>{const s=fixture(),assets=tradeScenario(s);date(s,buildLeagueCalendar(2026).keyDates.tradeDeadline);
      for(const contender of ['BOS','NYK'])for(const weak of ['WAS','UTA'])final(s,`${contender}-${weak}`,contender,weak);
      setMarketTag(s,{kind:'PLAYER',assetId:assets.chi[0],status:'ON_THE_BLOCK'});
      expect(warRoomView(s).clock).toBe('12:00 PM');let last=warRoomView(s);
      for(let tick=1;tick<=WAR_ROOM_TICKS;tick++){last=warRoomTick(s);expect(last.tick).toBe(tick);if(tick<9)expect(last.bids.every(b=>!b.sweetened)).toBe(true);}
      expect(last).toMatchObject({tick:12,clock:'3:00 PM',closed:true});expect(last.bids.length).toBeGreaterThanOrEqual(2);expect(last.bids.some(b=>b.sweetened)).toBe(true);
      for(const bid of last.bids){expect(['BOS','NYK']).toContain(bid.teamId);expect(inspect(s,bid.proposal,{version:false}).preview.committable).toBe(true);if(bid.sweetened)expect(bid.proposal.assets.some(a=>a.kind==='PICK'&&a.from===bid.teamId&&a.to==='CHI')).toBe(true);}
      expect(()=>warRoomTick(s)).toThrow(/deadline has passed/);return last.bids;};
    expect(run()).toEqual(run());
  },60000);
});
