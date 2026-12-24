import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { game, openSaveDb, playoffSeries, saveMeta, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { cupGroups } from '../season/cup.js';
import { cupView } from './view.js';
import { registerCupViewRoutes } from './routes.js';
const saves:SaveHandle[]=[];
afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(){const s=acceptanceFixture();saves.push(s);return s;}
function group(s:SaveHandle,lineScore:{home:number[];away:number[]}|null={home:[25,25,25,25,10],away:[25,25,25,25,5]}){
  s.db.insert(game).values({id:'group',season:2026,seasonType:'REGULAR_SEASON',date:'2026-11-20',homeTeamId:'A',awayTeamId:'B',neutralSite:false,status:'FINAL',isPlayoffs:false,isCupGame:true,homeScore:110,awayScore:105,lineScore,userInvolved:true}).run();
}
describe('read-only League Cup projection',()=>{
  it('reuses group ranks and excludes overtime from scoring tiebreakers',()=>{
    const s=fixture();group(s);const before=s.sqlite.serialize(),v=cupView(s);
    expect(v.groups[0]?.rows.map(({name,...r})=>r)).toEqual(cupGroups(s,2026)[0]?.rows);
    expect(v.groups[0]?.rows[0]).toMatchObject({teamId:'A',wins:1,losses:0,pointDiff:0,points:100});
    expect(v.champion).toBeNull();expect(v.mvp).toBeNull();expect(cupView(s)).toEqual(v);expect(s.sqlite.serialize()).toEqual(before);
    const reopened=openSaveDb(before);saves.push(reopened);expect(cupView(reopened)).toEqual(v);
  });
  it('does not turn missing quarter evidence into zero regulation totals',()=>{
    const s=fixture();group(s,null);const v=cupView(s);
    expect(v.groups[0]?.completeRegulationEvidence).toBe(false);
    expect(v.groups[0]?.rows.every(r=>r.points===null&&r.pointDiff===null)).toBe(true);
    expect(v.notes.join(' ')).toContain('provisional');
  });
  it('reads stored bracket, MVP and historical honors without advancing the Cup',()=>{
    const s=fixture();group(s);
    s.db.insert(playoffSeries).values({id:'final',season:2026,round:'CUP_FINAL',highSeedTeamId:'A',lowSeedTeamId:'B',bestOf:1,format:'SINGLE',gameIds:[],highWins:1,lowWins:0,winnerTeamId:'A'}).run();
    const meta=s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({settings:{...meta.settings,cupHistory:{2026:{winnerTeamId:'A',mvpPlayerId:'b',prizePerPlayer:514971},2025:{winnerTeamId:'B'}}}}).run();
    const before=s.sqlite.serialize(),v=cupView(s);
    expect(v.champion).toMatchObject({teamId:'A',source:'HISTORY'});expect(v.mvp?.name).toBe('b Player');expect(v.prizePerPlayer).toBe(514971);
    expect(v.bracket[0]).toMatchObject({round:'CUP_FINAL',high:{wins:1},low:{wins:0}});
    expect(cupView(s,2025).champion?.teamId).toBe('B');expect(s.sqlite.serialize()).toEqual(before);
    s.db.update(saveMeta).set({settings:{cupHistory:{2026:{winnerTeamId:'B',mvpPlayerId:'b'}}}}).run();
    expect(cupView(s).champion).toBeNull();expect(cupView(s).mvp).toBeNull();
  });
  it('handles missing/malformed history and validates season queries without writes',async()=>{
    const s=fixture();s.db.update(saveMeta).set({settings:{cupHistory:[]}}).run();
    const app=Fastify();registerCupViewRoutes(app,s);const before=s.sqlite.serialize();
    try{
      const res=await app.inject('/api/cup');expect(res.statusCode).toBe(200);expect(res.json()).toMatchObject({groups:[],bracket:[],champion:null,mvp:null});
      expect((await app.inject('/api/cup?season=bad')).statusCode).toBe(400);
      expect((await app.inject('/api/cup?season=2020')).statusCode).toBe(404);
      expect(s.sqlite.serialize()).toEqual(before);
    }finally{await app.close();}
  });
});
