import type { Metadata } from 'next';
import type { FranchiseMuseumDto, LeagueDto, TeamSummaryDto } from '@nba/server/api';
import { api } from '../../lib/api';
import { TeamLogo } from '../../components/media';
import { Museum } from '../../components/franchise-history/museum';
import { PillLink } from '../../components/page-links';

export const metadata: Metadata = { title: 'Franchise History Museum' };
export default async function MuseumPage({ searchParams }: { searchParams: Promise<{ team?: string; decade?: string }> }) {
  const [params, teams, league] = await Promise.all([searchParams, api<TeamSummaryDto[]>('/teams'), api<LeagueDto>('/league')]);
  const selected = params.team ?? league.userTeamId ?? teams[0]?.id;
  const franchise = teams.find(t => t.id === selected);
  const data = franchise ? await api<FranchiseMuseumDto>(`/history/franchises/${encodeURIComponent(franchise.id)}`) : null;
  return <>
    <header className="page-heading"><div className="flex items-center gap-4">{franchise && <TeamLogo id={franchise.id} size={56} />}<div>
      <p className="eyebrow">{franchise ? `${franchise.city} ${franchise.name}` : 'League archive'}</p><h1>Franchise History Museum</h1>
      <p className="subheading">The rafters, record books and people behind every era.</p>
    </div></div><PillLink href={franchise ? `/teams/${encodeURIComponent(franchise.id)}` : '/history'}>Back to {franchise ? 'roster' : 'league history'}</PillLink></header>
    <form method="get" className="museum-picker">
      <label htmlFor="museum-team">Franchise</label><select key={franchise?.id} id="museum-team" name="team" defaultValue={franchise?.id ?? ''} className="max-w-full rounded-md border border-line bg-bg px-3 py-2">
        {!franchise && <option value="">Choose a franchise</option>}{[...teams].sort((a, b) => `${a.city} ${a.name}`.localeCompare(`${b.city} ${b.name}`)).map(t => <option key={t.id} value={t.id}>{t.city} {t.name}</option>)}
      </select><button type="submit" className="rounded-md border border-line px-4 py-2">Visit museum</button>
    </form>
    {data && franchise ? <Museum data={data} teamId={franchise.id} decade={params.decade} /> : <p role="status">Choose a franchise to explore its museum.</p>}
  </>;
}
