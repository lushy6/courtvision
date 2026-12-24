import { afterEach, describe, expect, it } from 'vitest';
import { game, gameSimInput } from '@nba/schema';
import type { CourtEvent } from '../court/events.js';
import { storedCourtEvents } from '../court/events.js';
import { verifyAndReplayGame } from '../season/replay.js';
import { courtPoint, cursorState, nextCursor, orderedEvents, periodStart, playbackDelay, REPLAY_SPEEDS } from '../../../web/lib/court-replay.js';
import { cleanup, fixture, hasLeague, reopen } from './fixtures.js';
afterEach(cleanup);
const event=(seq:number,patch:Partial<CourtEvent>={}):CourtEvent=>({seq,period:1,clockDs:7000-seq*10,shotClockDs:null,type:'SHOT',teamId:'CHI',playerId:'recorded-player',points:2,homeScore:2,awayScore:0,zone:'RIM',made:true,description:'Saved event',...patch});
describe('GATE-COURT-VIEWER geometry and timeline',()=>{
  it('keeps deterministic illustrative coordinates in zone/court bounds with fixed opposite ends through regulation and OT',()=>{
    for(const zone of ['RIM','PAINT','MID','CORNER_3','ABOVE_BREAK_3','FREE_THROW'])for(let i=0;i<20;i++){
      const e=event(i,{zone,period:i%7+1}),before=JSON.stringify(e),right=courtPoint('saved-game',e,'CHI')!,left=courtPoint('saved-game',e,'BOS')!;
      expect(right.x).toBeGreaterThan(47);expect(right.x).toBeLessThanOrEqual(94);expect(right.y).toBeGreaterThanOrEqual(0);expect(right.y).toBeLessThanOrEqual(50);expect(right.x+left.x).toBeCloseTo(94);expect(right.y+left.y).toBeCloseTo(50);
      const distance=Math.hypot(left.x-5.25,left.y-25);if(zone==='RIM')expect(distance).toBeLessThan(4);if(zone==='ABOVE_BREAK_3')expect(distance).toBeGreaterThan(23.75);if(zone==='CORNER_3')expect(left.y<3||left.y>47).toBe(true);if(zone==='FREE_THROW')expect(left.x).toBe(19);
      expect(courtPoint('saved-game',JSON.parse(before),'CHI')).toEqual(right);expect(JSON.stringify(e)).toBe(before);
    }
  });
  it('reconstructs authoritative scores across hidden events, tied clocks, rewind, quarter jumps and all playback speeds',()=>{
    const events=orderedEvents([event(0,{type:'PERIOD_START',clockDs:7200,points:0,homeScore:0}),event(1),event(2,{type:'FREE_THROW',clockDs:6990,homeScore:3,points:1,zone:'FREE_THROW'}),event(3,{teamId:'BOS',playerId:'hidden',homeScore:3,awayScore:3,points:3,zone:'THREE'}),event(4,{type:'TURNOVER',points:0,homeScore:3,awayScore:3}),event(5,{type:'GAME_END',period:6,clockDs:0,points:0,homeScore:3,awayScore:3})]);
    const filter={mode:'all' as const,team:'CHI',player:'',period:null};expect(cursorState(events,4)).toMatchObject({home:3,away:3});expect(cursorState(events,1)).toMatchObject({home:2,away:0});expect(cursorState(events,periodStart(events,5),5)).toMatchObject({period:5,clockDs:3000});
    for(const speed of REPLAY_SPEEDS){let cursor=-1;const seen:number[]=[];while(true){const next=nextCursor(events,cursor,1,filter);if(next===null)break;expect(playbackDelay(events[cursor],events[next]!,speed)).toBeGreaterThanOrEqual(0);cursor=next;seen.push(events[cursor]!.seq);}expect(seen).toEqual([1,2,4]);expect(cursorState(events,cursor)).toMatchObject({home:3,away:3});}
    expect(orderedEvents([...events].reverse())).toEqual(events);expect(nextCursor(events,1,1,{...filter,mode:'scoring'})).toBe(2);
  });
});
describe.skipIf(!hasLeague)('GATE-COURT-VIEWER imported score-only evidence',()=>{
  it('REAL_RESULTS_V1 finals without a simulation record expose no fabricated replay and preserve the save',()=>{
    const s=fixture();s.db.insert(game).values({id:'real-result',season:2026,seasonType:'REGULAR_SEASON',date:'2026-11-01',homeTeamId:'CHI',awayTeamId:'BOS',neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:false,userInvolved:false,homeScore:105,awayScore:100,periods:4,engineVersion:'REAL_RESULTS_V1'}).run();
    const before=s.sqlite.serialize();expect(s.db.select().from(gameSimInput).all()).toEqual([]);expect(storedCourtEvents(s,'real-result')).toBeNull();expect(()=>verifyAndReplayGame(s,'real-result')).toThrow(expect.objectContaining({code:'PLAY_BY_PLAY_UNAVAILABLE',statusCode:404}));
    expect(()=>verifyAndReplayGame(reopen(s),'real-result')).toThrow(/unavailable/i);expect(s.sqlite.serialize()).toEqual(before);
  });
});
