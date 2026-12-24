import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CupDto } from '@nba/server/api';
import { api } from '../../lib/api';
import CupPage from './page';
vi.mock('../../lib/api',()=>({api:vi.fn()}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:vi.fn(),refresh:vi.fn()})}));
const empty:CupDto={season:2026,seasons:[2026],asOf:'2026-12-20',groups:[],bracket:[],champion:null,mvp:null,prizePerPlayer:null,notes:[]};
describe('Cup page',()=>{
  it.skip('uses approved group artwork for matching teams while retaining readable standings', async () => {
    vi.mocked(api).mockResolvedValue({ ...empty, groups: [{ id: 'WA', conference: 'WEST', completeRegulationEvidence: true,
      rows: ['DAL', 'LAC', 'LAL', 'MEM', 'NOP'].map((teamId, i) => ({ teamId, name: teamId, rank: i + 1, wins: 0, losses: 0, pointDiff: null, points: null })) }] } satisfies CupDto);
    const html = renderToStaticMarkup(await CupPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('/cup-groups/west-b.png');
    expect(html).toContain('Group West B tiebreaker standings');
    expect(html).toContain('href="/teams/LAL/schedule"');
    expect(html).not.toContain('Group WA');
  });
  it('shows regulation tiebreak columns and the recorded bracket and honors',async()=>{
    vi.mocked(api).mockResolvedValue({...empty,champion:{teamId:'A',name:'A Champions',source:'HISTORY'},mvp:{playerId:'b',name:'Cup Star'},groups:[{id:'EA',conference:'EAST',completeRegulationEvidence:true,rows:[{teamId:'A',name:'A Champions',rank:1,wins:4,losses:0,pointDiff:25,points:450}]}],bracket:[{id:'final',round:'CUP_FINAL',conference:null,high:{teamId:'A',name:'A Champions',seed:null,wins:1},low:{teamId:'B',name:'B Team',seed:null,wins:0},winnerTeamId:'A',games:[]}]} satisfies CupDto);
    const html=renderToStaticMarkup(await CupPage({searchParams:Promise.resolve({season:'2026'})}))+renderToStaticMarkup(await CupPage({searchParams:Promise.resolve({season:'2026',view:'bracket'})}));
    expect(api).toHaveBeenCalledWith('/cup');
    for(const text of ['Regulation point diff','Regulation points','4–0','+25','Cup Star','Quarterfinals','Semifinals','Championship','B Team'])expect(html).toContain(text);
    expect(html).toContain('scope="col"');expect(html).toContain('href="/teams/A/schedule"');
  });
  it('always opens the current Cup when an older season is supplied in a bookmarked URL',async()=>{
    vi.mocked(api).mockResolvedValue({...empty,seasons:[2026,2025]});
    const html=renderToStaticMarkup(await CupPage({searchParams:Promise.resolve({season:'2025',view:'bracket'})}));
    expect(api).toHaveBeenLastCalledWith('/cup');
    expect(html).toContain('/cup?view=bracket');
    expect(html).not.toMatch(/<select|season=2025/);
  });
  it('shows unavailable evidence without inventing a winner or MVP',async()=>{
    vi.mocked(api).mockResolvedValue(empty);
    const html=renderToStaticMarkup(await CupPage({searchParams:Promise.resolve({})}))+renderToStaticMarkup(await CupPage({searchParams:Promise.resolve({view:'bracket'})}));
    expect(html).toContain('To be decided');expect(html).not.toContain('Unavailable');expect(html).toContain('No group games are recorded');expect(html).toContain('Awaiting qualifiers');expect(html).not.toContain('not generated yet');expect(html).not.toContain('undefined');
  });
});
