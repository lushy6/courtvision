import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CourtReplayDto, GameDto, PlayByPlayDto } from '@nba/server/api';
import { api, tryApi } from '../../../lib/api';
import GamePage from './page';
vi.mock('../../../lib/api',()=>({api:vi.fn(),tryApi:vi.fn(),teamPath:(id:string)=>`/teams/${id}`,playerPath:(id:string)=>`/players/${id}`}));
afterEach(()=>vi.unstubAllGlobals());
const game:GameDto={id:'saved',date:'2026-11-01',status:'FINAL',periods:4,home:{teamId:'H',city:'Home',name:'Home Team',score:2,lineScore:[2,0,0,0],players:[]},away:{teamId:'A',city:'Away',name:'Away Team',score:0,lineScore:[0,0,0,0],players:[]}};
const pbp:PlayByPlayDto={gameId:'saved',periods:4,homeTeamId:'H',awayTeamId:'A',events:[{index:0,period:1,clockDs:7200,shotClockDs:240,type:'PERIOD_START',teamId:'H',points:0,homeScore:0,awayScore:0,description:'Opening tip'}]};
describe('saved game Court viewer integration',()=>{
  it('loads coaching previews through the existing roster endpoint for scheduled games', async () => {
    vi.mocked(api).mockResolvedValue({ ...game, status: 'SCHEDULED' });
    vi.mocked(tryApi).mockResolvedValue({ team: { id: 'H', headCoach: { staffId: 'coach-h', headCoachName: 'Coach Home', preferredScheme: 'SPREAD_PNR', headshotUrl: '/coach-portraits/home.png' } } });
    const html = renderToStaticMarkup(await GamePage({ params: Promise.resolve({ id: 'scheduled' }) }));
    expect(tryApi).toHaveBeenCalledWith('/teams/A/roster');
    expect(tryApi).toHaveBeenCalledWith('/teams/H/roster');
    expect(html).toContain('Coaching matchup');
    expect(html).toContain('/coach-portraits/home.png');
    expect(html).toContain('The box score will be available after the game is played.');
    expect(html).not.toContain('Loading live match session');
  });
  it('mounts the live viewer for a scheduled game involving the managed team on the current date', async () => {
    vi.mocked(api).mockResolvedValue({ ...game, status: 'SCHEDULED' });
    vi.mocked(tryApi).mockImplementation(async (path) => path === '/league' ? { currentDate: game.date, userTeamId: 'A' } as never : null);
    const html = renderToStaticMarkup(await GamePage({ params: Promise.resolve({ id: 'scheduled' }) }));
    expect(html).toContain('Loading live match session');
  });
  it.each([true,false])('prefers complete stored events when available (%s), otherwise uses verified replay once',async stored=>{
    vi.mocked(api).mockResolvedValue(game);
    vi.mocked(tryApi).mockResolvedValue(stored?{gameId:'saved',periods:4,homeTeamId:'H',awayTeamId:'A',source:'STORED_EVENTS',events:[]} satisfies CourtReplayDto:null);
    const fetchMock=vi.fn().mockResolvedValue(new Response(JSON.stringify(pbp),{status:200}));vi.stubGlobal('fetch',fetchMock);
    const html=renderToStaticMarkup(await GamePage({params:Promise.resolve({id:'saved'})}));
    expect(html).toContain('panel-court');expect(html).toContain('viewBox="0 0 94 50"');expect(html).toContain(stored?'complete stored event history':'verified deterministic replay');
    expect(fetchMock).toHaveBeenCalledTimes(1);expect(tryApi).toHaveBeenCalledWith('/games/saved/court-events');
  });
  it('shows a replay mismatch without exposing fabricated event locations',async()=>{
    vi.mocked(api).mockResolvedValue(game);vi.mocked(tryApi).mockResolvedValue(null);
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(JSON.stringify({code:'REPLAY_MISMATCH'}),{status:409})));
    const html=renderToStaticMarkup(await GamePage({params:Promise.resolve({id:'saved'})}));
    expect(html).toContain('Replay verification failed');expect(html).toContain('Clock unavailable');expect(html).not.toContain('Replay timeline');
  });
});
