import type { LeagueDto, TeamPicksDto, TeamSummaryDto, TransactionHistoryDto } from '@nba/server/api';
import Link from 'next/link';
import { AnalyticsRail } from '../components/war-room/analytics-rail';
import { TeamLogo } from '../components/media';
import { TransactionHistory } from '../components/trades/history';
import { miniButton } from '../components/war-room/primitives';
import { TeamTable } from '../components/war-room/team-table';
import { api } from '../lib/api';

const VIEWS = [
  { id: 'east', label: 'East Conference' },
  { id: 'west', label: 'West Conference' },
  { id: 'finance', label: 'Cap & finances' },
  { id: 'draft', label: 'Draft overview' },
  { id: 'transactions', label: 'Transactions' },
] as const;
type ViewId = (typeof VIEWS)[number]['id'];

export const metadata = { title: 'League overview' };

export default async function LeaguePage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const [league, teams, params] = await Promise.all([api<LeagueDto>('/league'), api<TeamSummaryDto[]>('/teams'), searchParams]);
  const userTeam = teams.find((t) => t.id === league.userTeamId);
  // Default to the user's own conference; unknown ?view values fall back instead of 404ing.
  const fallback: ViewId = userTeam?.conference === 'WEST' ? 'west' : 'east';
  const requested = Array.isArray(params.view) ? params.view[0] : params.view;
  const view: ViewId = VIEWS.some((v) => v.id === requested) ? requested as ViewId : fallback;
  const f = league.financials;

  return <>
    <nav aria-label="League views" className="league-view-tabs">
      {VIEWS.map((v) => {
        const active = v.id === view;
        return <Link key={v.id} href={`/?view=${v.id}`} scroll={false} aria-current={active ? 'page' : undefined}
          className="liquid-tab">
          {v.label}
        </Link>;
      })}
    </nav>

    <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 min-[1360px]:grid-cols-[minmax(0,1fr)_360px] min-[1360px]:overflow-hidden">
      <div className="flex min-h-0 flex-col">
        {view === 'east' && <TeamTable title="Eastern Conference Overview" teams={teams.filter((t) => t.conference === 'EAST')} allTeams={teams} financials={f} userTeamId={league.userTeamId} />}
        {view === 'west' && <TeamTable title="Western Conference Overview" teams={teams.filter((t) => t.conference === 'WEST')} allTeams={teams} financials={f} userTeamId={league.userTeamId} />}
        {view === 'finance' && <TeamTable title="League Payrolls" teams={teams} allTeams={teams} financials={f} userTeamId={league.userTeamId} initialSort={{ key: 'payroll', dir: 'desc' }} />}
        {view === 'draft' && <DraftView teams={teams} userTeamId={league.userTeamId} />}
        {view === 'transactions' && <div className="min-h-0 overflow-y-auto"><TransactionHistory history={await api<TransactionHistoryDto>('/transactions')} /></div>}
      </div>
      <div className="min-h-0 min-[1360px]:overflow-y-auto">
        <AnalyticsRail teams={teams} financials={f} userTeam={userTeam} />
      </div>
    </div>
  </>;
}

async function DraftView({ teams, userTeamId }: { teams: TeamSummaryDto[]; userTeamId: string | null }) {
  // 30 small local requests, issued in parallel against the same-machine API.
  const picks = await Promise.all(teams.map((t) => api<TeamPicksDto>(`/teams/${t.id}/picks`)));
  const rows = teams.map((t, i) => {
    const p = picks[i]!;
    const firsts = p.owned.filter((k) => k.round === 1);
    return {
      team: t,
      ownFirsts: firsts.filter((k) => k.originalOwnerId === t.id).length,
      acquiredFirsts: firsts.filter((k) => k.originalOwnerId !== t.id).length,
      seconds: p.owned.filter((k) => k.round === 2).length,
      owedFirsts: p.owedAway.filter((k) => k.round === 1).length,
      protectedOwed: p.owedAway.filter((k) => k.protection).length,
    };
  }).sort((a, b) => (b.ownFirsts + b.acquiredFirsts) - (a.ownFirsts + a.acquiredFirsts) || a.team.id.localeCompare(b.team.id));
  const th = 'px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted bg-[var(--glass-strong-bg)] sticky top-0 z-10 border-b border-white/[.08] whitespace-nowrap';
  const td = 'px-3 py-1.5 border-b border-line text-right font-mono tabular-nums';
  return <section aria-labelledby="draft-title" className="flex min-h-0 flex-col overflow-hidden rounded-[var(--radius-panel)] glass-strong">
    <div className="flex items-center justify-between px-4 py-3">
      <h1 id="draft-title" className="font-display text-lg font-semibold uppercase tracking-[0.04em] text-fg">League Draft Capital</h1>
      <p className="text-xs text-muted">All future picks on the books · most 1sts first</p>
    </div>
    <div className="min-h-0 overflow-auto" role="region" aria-label="League draft capital table" tabIndex={0}>
      <table className="w-full border-separate border-spacing-0 text-[13px]">
        <caption className="sr-only">Draft picks owned and owed by each team</caption>
        <thead className="sticky top-0"><tr>
          <th scope="col" className={`${th} text-left`}>Team</th>
          <th scope="col" className={`${th} text-right`}>Own 1sts</th><th scope="col" className={`${th} text-right`}>Acquired 1sts</th>
          <th scope="col" className={`${th} text-right`}>2nds</th><th scope="col" className={`${th} text-right`}>1sts owed away</th>
          <th scope="col" className={`${th} text-right`}>Protected owed</th><th scope="col" className={`${th} text-right`}>Actions</th>
        </tr></thead>
        <tbody>{rows.map((r) => {
          const mine = r.team.id === userTeamId;
          return <tr key={r.team.id} className={mine ? 'bg-white/[0.045]' : 'hover:bg-white/[.04]'}>
            <th scope="row" className={`px-3 py-1.5 border-b border-line border-l-2 text-left font-medium text-fg ${mine ? 'border-l-fg' : 'border-l-transparent'}`}>
              <span className="flex items-center gap-2.5"><TeamLogo id={r.team.id} size={22} />{r.team.city} {r.team.name}</span>
            </th>
            <td className={`${td} text-fg`}>{r.ownFirsts}</td>
            <td className={`${td} ${r.acquiredFirsts ? 'font-semibold text-sage' : 'text-muted'}`}>{r.acquiredFirsts}</td>
            <td className={`${td} text-soft`}>{r.seconds}</td>
            <td className={`${td} ${r.owedFirsts ? 'text-ochre' : 'text-muted'}`}>{r.owedFirsts}</td>
            <td className={`${td} text-muted`}>{r.protectedOwed}</td>
            <td className="px-3 py-1.5 border-b border-line text-right"><Link href={`/teams/${r.team.id}/picks`} className={miniButton}>Picks</Link></td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </section>;
}
