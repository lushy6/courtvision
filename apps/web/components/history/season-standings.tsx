'use client';

import Link from 'next/link';
import type { HistoryArchiveDto } from '@nba/server/api';
import { useState } from 'react';
import { label } from '../../lib/format';
import { TeamLogo } from '../media';
import { StandingsFilters, type StandingsView } from '../standings-filters';

const metric = (value: number | null | undefined) => value == null ? '—' : value.toFixed(1);
const cell = 'px-3 py-3 text-right';

export function seasonStandingsRows(rows: HistoryArchiveDto['standings'], view: StandingsView, division: string | null) {
  return rows.filter(row => view === 'LEAGUE' || (row.conference === view && (!division || row.division === division)))
    .sort((a, b) => (b.winPct ?? -1) - (a.winPct ?? -1) || b.wins - a.wins || a.teamId.localeCompare(b.teamId));
}

export function SeasonStandings({ rows }: { rows: HistoryArchiveDto['standings'] }) {
  const [view, setView] = useState<StandingsView>(() => rows.some(row => row.conference === 'EAST') ? 'EAST' : rows.some(row => row.conference === 'WEST') ? 'WEST' : 'LEAGUE');
  const [division, setDivision] = useState<string | null>(null);
  const [divisionsOpen, setDivisionsOpen] = useState(true);
  const divisions = [...new Set(rows.flatMap(row => row.conference === view && row.division ? [row.division] : []))].sort();
  const teams = seasonStandingsRows(rows, view, division);
  const title = division ? `${label(division)} Division` : view === 'LEAGUE' ? 'League-wide' : view === 'EAST' ? 'Eastern Conference' : 'Western Conference';
  return <div className="mt-4 space-y-3">
    <StandingsFilters view={view} divisionsOpen={divisionsOpen} divisions={divisions} division={division} onDivision={setDivision} onView={next => {
      setDivisionsOpen(next !== 'LEAGUE' && (next !== view || !divisionsOpen));
      setDivision(null);
      setView(next);
    }} />
    <section className="overflow-hidden rounded-xl border border-white/10 bg-white/[.025]">
      <h3 className="border-b border-white/10 px-4 py-3 text-xs font-semibold uppercase tracking-widest text-muted">{title}</h3>
      {!teams.length && <p className="px-4 py-3 text-sm text-muted">No standings recorded for this selection.</p>}
      {teams.length > 0 &&
      <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm tabular-nums">
        <caption className="sr-only">{title} recorded standings and team metrics</caption>
        <thead className="bg-white/[.03] text-xs text-muted"><tr><th className="px-3 py-3 text-left">#</th><th className="px-3 py-3 text-left">Team</th>{['W', 'L', 'PCT', 'Seed', 'PPG', 'OPPG', 'ORTG', 'DRTG', 'NET', 'PACE'].map(label => <th key={label} scope="col" className={cell}>{label}</th>)}</tr></thead>
        <tbody>{teams.map((team, index) => <tr key={team.teamId} className="border-t border-white/10 hover:bg-white/[.035]">
          <td className="px-3 py-3 text-muted">{index + 1}</td><th scope="row" className="px-3 py-3 text-left"><Link href={`/teams/${encodeURIComponent(team.teamId)}`} className="flex items-center gap-3"><TeamLogo id={team.teamId} size={26} /><span>{team.name}</span></Link></th>
          <td className={cell}>{team.wins}</td><td className={cell}>{team.losses}</td><td className={cell}>{team.winPct === null ? '—' : `${(team.winPct * 100).toFixed(1)}%`}</td><td className={`${cell} text-muted`}>{team.seed ?? '—'}</td>
          {[team.ppg, team.oppg, team.ortg, team.drtg, team.netRating, team.pace].map((value, i) => <td key={i} className={cell}>{metric(value)}</td>)}
        </tr>)}</tbody>
      </table></div>}
    </section>
  </div>;
}
