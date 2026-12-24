import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { game, openSaveDb, playoffSeries, rivalryLedger, saveMeta, team, type SaveHandle } from '@nba/schema';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { refreshRivalries, rivalriesView } from './ledger.js';
import { registerRivalryRoutes } from './routes.js';
const saves:SaveHandle[]=[];afterEach(()=>{for(const s of saves.splice(0))s.close();});
function fixture(){const s=acceptanceFixture();saves.push(s);s.db.update(saveMeta).set({currentDate:'2027-06-01'}).run();for(const id of ['BOS','LAL'])s.db.insert(team).values({id,abbrev:id,city:id,name:id,conference:'EAST',division:'ATLANTIC',baeUsedSeasons:[],designatedPlayerSlotsUsed:0}).run();return s;}
function series(s:SaveHandle,id='series',round='FINALS',complete=true,withGames=true){
  s.db.insert(playoffSeries).values({id,season:2026,round,highSeedTeamId:'A',lowSeedTeamId:'B',bestOf:7,format:'2-2-1-1-1',gameIds:[],highWins:complete?4:3,lowWins:3,winnerTeamId:complete?'A':null}).run();
  if(withGames)for(let n=0;n<7;n++)s.db.insert(game).values({id:`${id}-${n}`,seriesId:id,season:2026,seasonType:'PLAYOFFS',date:`2027-05-${String(10+n).padStart(2,'0')}`,homeTeamId:'A',awayTeamId:'B',neutralSite:false,status:'FINAL',isPlayoffs:true,isCupGame:false,homeScore:n<4?100:90,awayScore:n<4?90:100,userInvolved:true}).run();
}
describe('state-only rivalry evidence ledger',()=>{
  it('seeds canonical historic pairs and escalates a reconciled seven-game playoff series once',()=>{
    const s=fixture();series(s);expect(rivalriesView(s).pairs).toEqual([]);const first=refreshRivalries(s);
    expect(first.inserted).toBe(3);expect(first.view.pairs.find(p=>p.teamA.id==='A')?.intensity).toBe(55);expect(first.view.pairs.find(p=>p.teamA.id==='BOS')?.intensity).toBe(40);
    expect(refreshRivalries(s).inserted).toBe(0);expect(s.db.select().from(rivalryLedger).all()).toHaveLength(3);
    const before=s.sqlite.serialize(),clone=openSaveDb(before);saves.push(clone);expect(rivalriesView(clone)).toEqual(first.view);expect(s.sqlite.serialize()).toEqual(before);
  });
  it('records annual decay per elapsed season, keeps earlier as-of views correct, and clamps intensity',()=>{
    const s=fixture();series(s);refreshRivalries(s);s.db.update(saveMeta).set({currentDate:'2029-08-01'}).run();
    expect(refreshRivalries(s).inserted).toBe(6);expect(rivalriesView(s).pairs.find(p=>p.teamA.id==='A')?.intensity).toBe(31);
    s.db.update(saveMeta).set({currentDate:'2027-06-01'}).run();expect(rivalriesView(s).pairs.find(p=>p.teamA.id==='A')?.intensity).toBe(55);
    s.db.insert(rivalryLedger).values({id:'extra',teamAId:'A',teamBId:'B',season:2026,date:'2027-05-20',kind:'PLAYOFF_MEETING',sourceId:'another-evidenced-test-series',delta:100}).run();expect(rivalriesView(s).pairs[0]?.intensity).toBe(100);
  });
  it('does not invent meetings from Cup, play-in, unfinished or missing dated game evidence',()=>{
    const s=fixture();series(s,'cup','CUP_FINAL');series(s,'play-in','PLAY_IN_FINAL');series(s,'open','R1',false);series(s,'missing','R2',true,false);
    refreshRivalries(s);expect(s.db.select().from(rivalryLedger).all().every(r=>r.kind==='HISTORIC_SEED')).toBe(true);
  });
  it('GET is byte-identical and only explicit POST refresh materializes evidence',async()=>{
    const s=fixture(),app=Fastify();registerRivalryRoutes(app,s);const before=s.sqlite.serialize();
    try{expect((await app.inject('/api/rivalries')).json().pairs).toEqual([]);expect(s.sqlite.serialize()).toEqual(before);
      expect((await app.inject({method:'POST',url:'/api/rivalries/refresh'})).json().inserted).toBe(1);
      const bytes=s.sqlite.serialize();await app.inject('/api/rivalries');expect(s.sqlite.serialize()).toEqual(bytes);
    }finally{await app.close();}
  });
});
