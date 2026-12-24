import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { game, openSaveDb, playEvent, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { storedCourtEvents } from './events.js';
import { registerCourtRoutes } from './routes.js';
const saves:SaveHandle[]=[];afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(){
  const s=acceptanceFixture();saves.push(s);
  s.db.insert(game).values({id:'stored',season:2026,seasonType:'REGULAR_SEASON',date:'2026-11-01',homeTeamId:'A',awayTeamId:'B',neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:false,homeScore:2,awayScore:1,periods:6,userInvolved:true}).run();
  const events=[{type:'PERIOD_START',period:1,clockDs:7200,scoreHome:0,scoreAway:0},{type:'SHOT',period:1,clockDs:7100,scoreHome:2,scoreAway:0},{type:'FREE_THROW',period:1,clockDs:7100,scoreHome:2,scoreAway:1},{type:'TURNOVER',period:5,clockDs:2000,scoreHome:2,scoreAway:1},{type:'GAME_END',period:6,clockDs:0,scoreHome:2,scoreAway:1}] as const;
  for(const [seq,e]of events.entries())s.db.insert(playEvent).values({gameId:'stored',seq,possessionId:seq,chanceIndex:0,...e,actors:{primary:'b'},offTeamId:seq===2?'B':'A',textKey:'Recorded play',textParams:{zone:'RIM'},ft:seq===2?{attempt:1,of:1,made:true,technical:true}:null,flags:0}).run();
  return s;
}
describe('stored court event view',()=>{
  it('preserves sequence at equal clocks, free throws, null shot clocks and multiple overtime',()=>{
    const s=fixture(),v=storedCourtEvents(s,'stored')!;
    expect(v.source).toBe('STORED_EVENTS');expect(v.periods).toBe(6);expect(v.events.map(e=>e.seq)).toEqual([0,1,2,3,4]);
    expect(v.events[1]).toMatchObject({points:2,made:true,teamId:'A',zone:'RIM',shotClockDs:null});
    expect(v.events[2]).toMatchObject({points:1,made:true,teamId:'B',zone:'FREE_THROW'});
    expect(v.events[3]).toMatchObject({type:'TURNOVER',points:0,period:5});
  });
  it('does not present thin, rewound, missing-sequence or final-score mismatch coverage as complete',()=>{
    const s=fixture();s.db.update(game).set({awayScore:5}).run();expect(storedCourtEvents(s,'stored')).toBeNull();
    s.db.update(game).set({awayScore:1}).run();s.db.delete(playEvent).where(eq(playEvent.seq,2)).run();expect(storedCourtEvents(s,'stored')).toBeNull();
  });
  it('GET and reopen perform no writes or simulation and preserve coordinates inputs',async()=>{
    const s=fixture(),before=s.sqlite.serialize(),v=storedCourtEvents(s,'stored');
    const reopened=openSaveDb(before);saves.push(reopened);expect(storedCourtEvents(reopened,'stored')).toEqual(v);
    const app=Fastify();registerCourtRoutes(app,s);try{expect((await app.inject('/api/games/stored/court-events')).json()).toEqual(v);expect((await app.inject('/api/games/missing/court-events')).statusCode).toBe(404);expect(s.sqlite.serialize()).toEqual(before);}finally{await app.close();}
  });
});
