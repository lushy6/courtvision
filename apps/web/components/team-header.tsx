import type { LeagueDto, TeamSummaryDto } from '@nba/server/api';
import Link from 'next/link';
import { api, teamPath } from '../lib/api';
import { ARENAS } from '../lib/arenas';
import { label } from '../lib/format';
import { CoachPortrait } from './coach-portrait';
import { TeamLogo } from './media';
import { Money, Status } from './ui';

export async function TeamHeader({ team, active }: { team: TeamSummaryDto; active: 'Roster' | 'Tactics' | 'Schedule' | 'Cap sheet' | 'Picks' }) {
  const ownTeam = (await api<LeagueDto>('/league')).userTeamId === team.id;
  const tabs = [['Roster', ''], ['Tactics', '/tactics'], ['Schedule', '/schedule'], ['Cap sheet', '/cap-sheet'], ['Picks', '/picks']] as const;
  const arena = ARENAS[team.id];
  return <>
    {arena && <figure className="team-arena" style={{ backgroundImage: `url(${arena.src})` }}>
      <figcaption>{arena.arena} · <a href={arena.source} target="_blank" rel="noreferrer">Photo: {arena.author}, {arena.license}</a></figcaption>
    </figure>}
    <div className="page-heading">
      <div className="team-heading-identity"><TeamLogo id={team.id} size={64} /><div><p className="eyebrow"><Link href="/">League</Link> / {team.id}</p>
        <h1>{team.city} {team.name}</h1>
        <p className="subheading">{label(team.conference)} Conference · {label(team.division)} Division · {team.rosterCount} standard / {team.twoWayCount} two-way</p>
      </div></div>
      <div className="team-finance"><Money value={team.payroll} /><Status value={team.capStatus} /></div>
    </div>
    {team.headCoach && <div className="mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-white/[.025] px-4 py-3"><CoachPortrait id={team.headCoach.staffId} name={team.headCoach.headCoachName} teamId={team.id} headshotUrl={team.headCoach.headshotUrl} playerId={team.headCoach.playerId} size={36} /><div><p className="text-xs uppercase tracking-widest text-muted">Head coach</p><p className="font-semibold">{team.headCoach.headCoachName}</p></div><span className="badge muted">{label(team.headCoach.preferredScheme)}</span><span className="ml-auto whitespace-nowrap text-xs text-muted">Tactics <b className="tabular-nums text-fg">{Math.round((team.headCoach.tacticalOffense + team.headCoach.tacticalDefense) / 2)}</b></span></div>}
    <nav className="tabs" aria-label="Team views">
      {tabs.filter(([title]) => ownTeam || title !== 'Tactics').map(([title, suffix]) => <Link key={title} href={`${teamPath(team.id)}${suffix}`} aria-current={active === title ? 'page' : undefined}>{title}</Link>)}
      <Link href={`/franchise-history?team=${encodeURIComponent(team.id)}`}>Franchise museum</Link>
    </nav>
  </>;
}
