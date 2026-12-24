import { describe, expect, it, vi } from 'vitest';
import type { CourtEvent, PlayByPlayDto } from '@nba/server/api';
import { courtPoint, cursorState, elapsedDs, nextCursor, orderedEvents, periodLength, periodStart, playbackDelay, qualifies, replayTimer, REPLAY_SPEEDS, verifiedCourtReplay } from './court-replay';
const event=(seq:number,patch:Partial<CourtEvent>={}):CourtEvent=>({seq,period:1,clockDs:7100-seq*10,shotClockDs:null,type:'SHOT',teamId:'H',playerId:'p',points:2,homeScore:2,awayScore:0,zone:'RIM',made:true,description:'Recorded shot',...patch});
const filter={mode:'all' as const,team:'',player:'',period:null};
const events=[event(0,{type:'PERIOD_START',clockDs:7200,points:0,homeScore:0}),event(1,{clockDs:7000}),event(2,{type:'FREE_THROW',clockDs:7000,zone:'FREE_THROW',points:1,homeScore:3}),event(3,{type:'SHOT',clockDs:6900,teamId:'A',playerId:'a',points:3,homeScore:3,awayScore:3,zone:'THREE'}),event(4,{type:'TURNOVER',clockDs:6800,points:0,homeScore:3,awayScore:3}),event(5,{type:'GAME_END',period:6,clockDs:0,zone:null,points:0,homeScore:3,awayScore:3})];
describe('court geometry and replay reconstruction',()=>{
  it('maps verified replay without altering inputs and cancels pending playback on pause/cleanup',()=>{
    const data:PlayByPlayDto={gameId:'saved',periods:4,homeTeamId:'H',awayTeamId:'A',events:[{index:0,period:1,clockDs:7100,shotClockDs:170,type:'FREE_THROW',teamId:'H',playerId:'p',points:1,homeScore:1,awayScore:0,description:'Made free throw'}]},before=JSON.stringify(data);
    expect(verifiedCourtReplay(data)).toMatchObject({source:'VERIFIED_REPLAY',events:[{seq:0,zone:'FREE_THROW',made:true,shotClockDs:170}]});expect(JSON.stringify(data)).toBe(before);
    vi.useFakeTimers();try{const advance=vi.fn(),cancel=replayTimer(1000,advance);vi.advanceTimersByTime(500);cancel();vi.advanceTimersByTime(1000);expect(advance).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);replayTimer(100,advance);vi.advanceTimersByTime(100);expect(advance).toHaveBeenCalledTimes(1);}finally{vi.useRealTimers();}
  });
  it.each(['RIM','PAINT','MID','MID-RANGE','CORNER_3','ABOVE_BREAK_3','FREE_THROW','THREE'])('places %s deterministically within court and zone bounds, mirrored at the other basket',zone=>{
    for(let seq=0;seq<60;seq++){
      const e=event(seq,{zone,teamId:'A'}),a=courtPoint('game',e,'H')!,b=courtPoint('game',{...e,teamId:'H'},'H')!;
      // Team is part of stable identity; compare transforms using the same event and opposing home-id mapping.
      const mirror=courtPoint('game',e,'A')!;expect(mirror.x+a.x).toBeCloseTo(94);expect(mirror.y+a.y).toBeCloseTo(50);
      expect(a).toEqual(courtPoint('game',JSON.parse(JSON.stringify(e)),'H'));expect(a.x).toBeGreaterThanOrEqual(0);expect(a.x).toBeLessThanOrEqual(47);expect(a.y).toBeGreaterThanOrEqual(0);expect(a.y).toBeLessThanOrEqual(50);expect(b.x).toBeGreaterThan(47);
      const distance=Math.hypot(a.x-5.25,a.y-25);
      if(zone==='RIM')expect(distance).toBeLessThan(4);
      if(zone==='PAINT'){expect(a.x).toBeLessThan(19);expect(a.y).toBeGreaterThan(17);expect(a.y).toBeLessThan(33);expect(distance).toBeGreaterThan(4);}
      if(zone==='MID'||zone==='MID-RANGE'){expect(distance).toBeLessThan(23.75);expect(a.y<17||a.y>33).toBe(true);}
      if(zone==='CORNER_3'){expect(a.x).toBeLessThan(14.2);expect(a.y<3||a.y>47).toBe(true);}
      if(zone==='ABOVE_BREAK_3')expect(distance).toBeGreaterThan(23.75);
      if(zone==='FREE_THROW')expect(a.x).toBe(19);
    }
  });
  it('never mutates events or uses random draws; unknown zones stay unplaced and turnovers distinct',()=>{
    const copy=JSON.stringify(events);for(const e of events)for(const speed of REPLAY_SPEEDS){courtPoint('game',e,'H');playbackDelay(events[0],e,speed);}
    expect(JSON.stringify(events)).toBe(copy);expect(courtPoint('game',event(10,{zone:null}),'H')).toBeNull();expect(courtPoint('game',event(10,{zone:'UNKNOWN'}),'H')).toBeNull();
    expect(courtPoint('game',events[4]!,'H')!.zone).toContain('Turnover location unavailable');
  });
  it('keeps fixed team ends in every quarter and overtime and reconstructs clocks accurately',()=>{
    expect(periodLength(4)).toBe(7200);expect(periodLength(5)).toBe(3000);
    expect(elapsedDs(4,0)).toBe(28800);expect(elapsedDs(5,3000)).toBe(28800);expect(elapsedDs(6,3000)).toBe(31800);
    for(let period=1;period<=8;period++){const p=courtPoint('game',event(10,{period}),'H')!;expect(p.x).toBeGreaterThan(47);}
  });
  it('uses stable sequence order, includes hidden scores and free throws, and reconstructs rewind',()=>{
    expect(orderedEvents([...events].reverse())).toEqual(events);
    const tied=[event(1),event(1,{description:'second at same index'})];expect(orderedEvents(tied)).toEqual(tied);
    expect(nextCursor(events,1,1,{...filter,mode:'scoring'})).toBe(2);
    expect(nextCursor(events,2,1,{...filter,team:'H'})).toBe(4);
    expect(cursorState(events,4)).toMatchObject({home:3,away:3});expect(cursorState(events,1)).toMatchObject({home:2,away:0});
    expect(events.filter(e=>qualifies(e,{...filter,player:'p',mode:'scoring'})).map(e=>e.seq)).toEqual([1,2]);
    expect(nextCursor(events,4,-1,{...filter,player:'p'})).toBe(2);
  });
  it('supports empty periods, multiple overtime jumps and opening-tip clocks without fabricated shot clocks',()=>{
    expect(cursorState(events,-1)).toMatchObject({home:0,away:0,period:1,clockDs:7200,shotClockDs:null});
    expect(cursorState(events,periodStart(events,2),2)).toMatchObject({home:3,away:3,period:2,clockDs:7200,shotClockDs:null});
    expect(cursorState(events,periodStart(events,5),5)).toMatchObject({period:5,clockDs:3000});
    expect(periodStart([],4)).toBe(-1);expect(nextCursor(events,0,1,{...filter,period:2})).toBeNull();
  });
  it('all speeds select identical plays and scores; delay uses game-clock deltas including period transitions',()=>{
    for(const speed of REPLAY_SPEEDS){let cursor=-1;const seen:number[]=[];while(true){const next=nextCursor(events,cursor,1,filter);if(next===null)break;cursor=next;seen.push(events[cursor]!.seq);}expect(seen).toEqual([1,2,3,4]);expect(cursorState(events,cursor)).toMatchObject({home:3,away:3});
      expect(playbackDelay(events[1],events[2]!,speed)).toBe(0);
      expect(playbackDelay(event(10,{period:4,clockDs:100}),event(11,{period:5,clockDs:2900}),speed)).toBe(speed==='instant'?0:20000/speed);
    }
    expect(playbackDelay(undefined,events[1]!,1)).toBe(20000);
  });
});
