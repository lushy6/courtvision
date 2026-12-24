import { afterEach, describe, expect, it } from 'vitest';
import { game, playoffSeries, rivalryLedger } from '@nba/schema';
import { refreshRivalries, rivalriesView } from '../rivalries/ledger.js';
import { cleanup, date, fixture, hasLeague, reopen } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 rivalry evidence and decay',()=>{
  it('uses canonical unique receipts for completed League series, annual decay and read-only as-of views',()=>{
    const s=fixture();date(s,'2027-06-01');expect(rivalriesView(s).pairs).toEqual([]);
    s.db.insert(playoffSeries).values({id:'gate-finals',season:2026,round:'FINALS',highSeedTeamId:'CHI',lowSeedTeamId:'BOS',bestOf:7,format:'2-2-1-1-1',gameIds:[],highWins:4,lowWins:3,winnerTeamId:'CHI'}).run();
    for(let n=0;n<7;n++)s.db.insert(game).values({id:`gate-final-${n}`,season:2026,seasonType:'PLAYOFFS',date:`2027-05-${10+n}`,homeTeamId:'CHI',awayTeamId:'BOS',seriesId:'gate-finals',neutralSite:false,status:'FINAL',isPlayoffs:true,isCupGame:false,userInvolved:true,homeScore:n<4?110:100,awayScore:n<4?100:110,periods:4}).run();
    refreshRivalries(s);const find=()=>rivalriesView(s).pairs.find(p=>p.teamA.id==='BOS'&&p.teamB.id==='CHI')!;
    expect(find().intensity).toBe(55);expect(find().receipts.map(r=>r.delta)).toEqual([20,35]);expect(refreshRivalries(s).inserted).toBe(0);
    date(s,'2027-07-02');refreshRivalries(s);expect(find().intensity).toBe(47);const count=s.db.select().from(rivalryLedger).all().length;expect(refreshRivalries(s).inserted).toBe(0);expect(s.db.select().from(rivalryLedger).all()).toHaveLength(count);
    const before=s.sqlite.serialize();expect(rivalriesView(reopen(s))).toEqual(rivalriesView(s));expect(s.sqlite.serialize()).toEqual(before);date(s,'2027-06-01');expect(find().intensity).toBe(55);
    expect(rivalriesView(s).notes.join(' ')).toContain('grudge matches (P14-3)');
  });
});
