import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlayerStatsDto } from '@nba/server/api';
import { api } from '../../../../lib/api';
import PlayerStatsPage from './page';
vi.mock('../../../../lib/api',()=>({api:vi.fn()}));
const empty:PlayerStatsDto={playerId:'p',name:'Recorded Player',seasons:[2026,2025],selectedSeason:'career',split:'PLAYOFFS',line:null,history:[],notes:['Missing years stay unavailable.']};
describe('player statistics page',()=>{
  it('shows imported League averages with their source alongside recorded franchise statistics',async()=>{
    vi.mocked(api).mockResolvedValue({...empty,split:'REGULAR_SEASON',importedHistory:[{
      season:2025,games:70,mpg:30,ppg:22.5,rpg:8,apg:5,spg:1,bpg:null,fgPct:50,threePct:37,ftPct:80,
      source:'https://www.basketball-reference.com/leagues/NBA_2026_totals.html',
    }]});
    const html=renderToStaticMarkup(await PlayerStatsPage({params:Promise.resolve({id:'p'}),searchParams:Promise.resolve({})}));
    for(const text of ['League seasons before this save','22.5','Basketball Reference','NBA_2026_totals.html','Recorded season history'])expect(html).toContain(text);
  });
  it('renders production bases, samples and metric definitions with explicit unavailable rates',async()=>{
    const counts={pts:20,fgm:8,fga:16,fg3m:2,fg3a:6,ftm:2,fta:2,orb:1,drb:4,reb:5,ast:3,stl:1,blk:0,tov:2,pf:3};
    vi.mocked(api).mockResolvedValue({...empty,line:{season:'career',teams:['A','B'],totals:{...counts,gp:1,gs:1,minutes:30},perGame:counts,per36:counts,per100:counts,coverage:{recordedGames:1,matchedGames:0,onCourtPossessions:null,onCourtOpponentPossessions:null,teamContextComplete:false},metrics:[{key:'ts',label:'TS% (estimate)',value:59.2,unit:'percent',definition:'PTS / [2 × (FGA + 0.44 × FTA)]',denominator:33.76,minimum:20,reason:null},{key:'usage',label:'Usage% (estimate)',value:null,unit:'percent',definition:'Estimated share of used possessions',denominator:null,minimum:100,reason:'Complete recorded denominator evidence unavailable'}],notes:['Small sample: fewer than 10 recorded appearances.']}} satisfies PlayerStatsDto);
    const html=renderToStaticMarkup(await PlayerStatsPage({params:Promise.resolve({id:'p'}),searchParams:Promise.resolve({})}));
    for(const text of ['Recorded career totals','Per game','Per 36 minutes','Per 100 on-court possessions','59.2%','Display minimum','Complete recorded denominator','Small sample','FGM','3PA','PF'])expect(html).toContain(text);
    expect(html).toContain('scope="col"');expect(html).not.toContain('undefined');
  });
  it('exposes season/career and playoff selectors separately from ratings and labels missing evidence',async()=>{
    vi.mocked(api).mockResolvedValue(empty);
    const html=renderToStaticMarkup(await PlayerStatsPage({params:Promise.resolve({id:'p'}),searchParams:Promise.resolve({season:'career',split:'PLAYOFFS'})}));
    expect(api).toHaveBeenCalledWith('/players/p/stats?season=career&split=PLAYOFFS');
    for(const text of ['Recorded career','Regular season','Playoffs','attribute ratings','Unavailable','Missing years','for="stats-season"','for="stats-split"'])expect(html).toContain(text);
    expect(html).not.toContain('undefined');expect(html).not.toContain('zero-stat season</td>');
  });
});
