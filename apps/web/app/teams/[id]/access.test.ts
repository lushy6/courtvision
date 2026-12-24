import { describe, expect, it, vi } from 'vitest';
import { api } from '../../../lib/api';
import TacticsPage from './tactics/page';
import { TeamHeader } from '../../../components/team-header';
import type { TeamSummaryDto } from '@nba/server/api';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('../../../lib/api', () => ({ api: vi.fn(), teamPath: (id: string) => `/teams/${id}` }));
vi.mock('next/navigation', () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
const team: TeamSummaryDto = { id: 'LAL', city: 'Los Angeles', name: 'Stars', conference: 'WEST', division: 'Pacific', payroll: 1, capStatus: 'UNDER_CAP', rosterCount: 15, twoWayCount: 3 };

describe('opponent team views', () => {
  it('redirects opponent tactics before requesting their game plan', async () => {
    vi.mocked(api).mockResolvedValue({ userTeamId: 'BOS' });
    await expect(TacticsPage({ params: Promise.resolve({ id: 'LAL' }) })).rejects.toThrow('redirect:/teams/LAL');
    expect(vi.mocked(api).mock.calls.every(([path]) => path === '/league')).toBe(true);
  });
  it('only offers the tactics tab for the managed team', async () => {
    vi.mocked(api).mockResolvedValue({ userTeamId: 'BOS' });
    expect(renderToStaticMarkup(await TeamHeader({ team, active: 'Roster' }))).not.toContain('/tactics');
    vi.mocked(api).mockResolvedValue({ userTeamId: 'LAL' });
    expect(renderToStaticMarkup(await TeamHeader({ team, active: 'Roster' }))).toContain('/teams/LAL/tactics');
  });
});
