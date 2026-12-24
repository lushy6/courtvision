import type { DraftPickDto, TeamPicksDto, TeamSummaryDto } from '@nba/server/api';
import Link from 'next/link';
import { TeamHeader } from '../../../../components/team-header';
import { TeamLogo } from '../../../../components/media';
import { Panel, TableScroll } from '../../../../components/ui';
import { api, teamPath, type EntityPageProps } from '../../../../lib/api';

function PickTable({ picks, title, empty }: { picks: DraftPickDto[]; title: string; empty: string }) {
  const sorted = [...picks].sort((a, b) => a.draftYear - b.draftYear || a.round - b.round || a.originalOwnerId.localeCompare(b.originalOwnerId));
  return <Panel title={title} note={`${picks.length} picks`}>
    {picks.length ? <TableScroll><table>
      <caption className="sr-only">{title} by draft year</caption>
      <thead><tr><th scope="col">Draft</th><th scope="col">Original team</th><th scope="col">Current owner</th><th scope="col">Protection / conditions</th><th scope="col">Status</th></tr></thead>
      <tbody>{sorted.map((p) => <tr key={p.id}>
        <th scope="row">{p.draftYear}</th>
        <td><Link href={`${teamPath(p.originalOwnerId)}/picks`} className="inline-flex items-center gap-2"><TeamLogo id={p.originalOwnerId} size={20} />{p.originalOwnerId}</Link></td><td><Link href={`${teamPath(p.currentOwnerId)}/picks`} className="inline-flex items-center gap-2"><TeamLogo id={p.currentOwnerId} size={20} />{p.currentOwnerId}</Link></td>
        <td className="protection">{p.protection ?? 'Unprotected'}</td><td>{p.lockedToEnd ? <span className="badge warning">Frozen · locked to #30</span> : p.frozen ? <span className="badge warning">Frozen</span> : <span className="muted">—</span>}</td>
      </tr>)}</tbody>
    </table></TableScroll> : <p className="panel-note">{empty}</p>}
  </Panel>;
}

export default async function PicksPage({ params, searchParams }: EntityPageProps & { searchParams: Promise<{ round?: string }> }) {
  const { id } = await params;
  const round = (await searchParams).round === '2' ? 2 : 1;
  const [picks, teams] = await Promise.all([
    api<TeamPicksDto>(`/teams/${encodeURIComponent(id)}/picks`), api<TeamSummaryDto[]>('/teams'),
  ]);
  const team = teams.find((t) => t.id === picks.teamId);
  // A valid picks response must reference a team in this same save.
  if (!team) throw new Error('Pick ownership references a missing team');
  return <>
    <TeamHeader team={team} active="Picks" />
    <nav aria-label="Pick round" className="mb-4 inline-flex rounded-full border border-line bg-white/[.03] p-1">
      {([1, 2] as const).map((r) => <Link key={r} href={`?round=${r}`} scroll={false} aria-current={round === r ? 'page' : undefined}
        className={`rounded-full px-4 py-1.5 text-sm font-medium ${round === r ? 'bg-fg text-bg' : 'text-muted hover:text-fg'}`}>{r === 1 ? 'First round' : 'Second round'} <span className="ml-1 font-mono text-xs opacity-70">{picks.owned.filter((p) => p.round === r).length}</span></Link>)}
    </nav>
    <PickTable picks={picks.owned.filter((p) => p.round === round)} title={`Owned ${round === 1 ? 'first' : 'second'}-round picks`} empty={`No ${round === 1 ? 'first' : 'second'}-round picks currently owned.`} />
    <PickTable picks={picks.owedAway.filter((p) => p.round === round)} title={`Owed-away ${round === 1 ? 'first' : 'second'}-round picks`} empty={`All of this franchise’s original ${round === 1 ? 'first' : 'second'}-round picks are retained.`} />
    <p className="muted">Protection text describes conditional conveyance. Ownership reflects the current save.</p>
  </>;
}
