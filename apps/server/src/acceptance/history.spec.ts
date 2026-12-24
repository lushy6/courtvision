import { afterEach, describe, expect, it } from 'vitest';
import { award, season } from '@nba/schema';
import { historyArchiveView } from '../history/archive.js';
import { playerAccoladesView } from '../history/playerAccolades.js';
import { cleanup, date, fixture, hasLeague, players, reopen } from './fixtures.js';
afterEach(cleanup);
describe.skipIf(!hasLeague)('GATE-12–14 archive and player accolades',()=>{
  it('retains dated awards across multiple recorded seasons and agrees with the trophy projection',()=>{
    const s=fixture(),id=players(s)[0]!;date(s,'2027-06-20');const base=(label:string)=>playerAccoladesView(s,id)!.trophies.find(t=>t.label===label)?.count??0,baseFinals=base('Finals MVP'),baseRookie=base('All-Rookie');
    for(const type of ['FINALS_MVP','ALL_ROOKIE_1'] as const)s.db.insert(award).values({id:`archive-gate-${type}`,season:2026,type,personId:id}).run();
    const before=historyArchiveView(s,2026),trophies=playerAccoladesView(s,id)!;
    expect(before.awards.find(a=>a.type==='FINALS_MVP')?.winners.map(w=>w.playerId)).toContain(id);
    expect(trophies.trophies.find(t=>t.label==='Finals MVP')?.count).toBe(baseFinals+1);expect(trophies.trophies.find(t=>t.label==='All-Rookie')?.count).toBe(baseRookie+1);
    for(const next of [2027,2028])s.db.insert(season).values({season:next,phase:'REGULAR_SEASON_PRE_DEADLINE'}).run();date(s,'2028-11-01');
    const retained=historyArchiveView(s,2026);expect(retained.awards).toEqual(before.awards);expect(retained.bracket).toEqual(before.bracket);expect(historyArchiveView(reopen(s),2026)).toEqual(retained);
    const bytes=s.sqlite.serialize();playerAccoladesView(s,id);historyArchiveView(s);expect(s.sqlite.serialize()).toEqual(bytes);
    expect(playerAccoladesView(s,id)!.trophies.find(t=>t.label==='League championships')?.count).toBeNull();
  });
});
