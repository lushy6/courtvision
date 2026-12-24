import type { LeagueDto, LeagueStatsDto, TeamSummaryDto } from '@nba/server/api';
import type { Metadata } from 'next';
import { LeagueStats } from '../../components/league-stats';
import { api } from '../../lib/api';
import { season } from '../../lib/format';

export const metadata: Metadata = { title: 'Player stats' };

/** P10-7: league-wide player stats. `?type=PLAYOFFS` shows the postseason. */
export default async function StatsPage({ searchParams }: { searchParams: Promise<{ type?: string }> }) {
  const type = (await searchParams).type === 'PLAYOFFS' ? 'PLAYOFFS' : 'REGULAR_SEASON';
  const [stats, league, teams] = await Promise.all([api<LeagueStatsDto>(`/stats/players?type=${type}`), api<LeagueDto>('/league'), api<TeamSummaryDto[]>('/teams')]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">{season(stats.season)} {type === 'PLAYOFFS' ? 'playoffs' : 'regular season'}</p><h1>Player stats</h1>
      <p className="subheading">Every player in the league · click a column to sort</p></div>
      <nav aria-label="Season type" className="inline-flex self-end rounded-full border border-line bg-white/[.03] p-1">{([['Regular season', '/stats', type !== 'PLAYOFFS'], ['Playoffs', '/stats?type=PLAYOFFS', type === 'PLAYOFFS']] as const).map(([text, href, on]) => <a key={href} href={href} aria-current={on ? 'page' : undefined} className={`rounded-full px-4 py-1.5 text-sm font-medium ${on ? 'bg-fg text-bg' : 'text-muted hover:text-fg'}`}>{text}</a>)}</nav></div>
    <LeagueStats stats={stats} teams={[...teams].sort((a, b) => a.name.localeCompare(b.name)).map((t) => ({ id: t.id, name: `${t.city} ${t.name}` }))} userTeamId={league.userTeamId ?? null} />
  </>;
}
