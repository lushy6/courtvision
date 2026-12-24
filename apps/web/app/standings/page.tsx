import type { LeagueDto, StandingsDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { StandingsBoard } from '../../components/standings-board';
import { api } from '../../lib/api';
import { season } from '../../lib/format';
import { LeagueLogo } from '../../components/media';

export const metadata: Metadata = { title: 'Standings' };

export default async function StandingsPage() {
  const [s, league] = await Promise.all([api<StandingsDto>('/standings'), api<LeagueDto>('/league')]);
  return <div className="standings-page">
    <div className="page-heading"><div className="flex items-center gap-4"><LeagueLogo size={56} /><div><p className="eyebrow">{season(s.season)} regular season</p><h1>Standings</h1></div></div>

    </div>
    <StandingsBoard standings={s} userTeamId={league.userTeamId ?? null} />
  </div>;
}
