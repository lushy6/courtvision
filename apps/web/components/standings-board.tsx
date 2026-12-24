'use client';

import type { StandingRowDto, StandingsDto } from '@nba/server/api';
import Link from 'next/link';
import { useState } from 'react';
import { teamPath } from '../lib/api';
import { label } from '../lib/format';
import { TeamLogo } from './media';
import { StandingsFilters, type StandingsView } from './standings-filters';
import { Panel, TableScroll } from './ui';

type Row = StandingRowDto & { conference: string; rank: number; gbView: number };
type Key = 'rank' | 'name' | 'wins' | 'losses' | 'pct' | 'gbView' | 'home' | 'away' | 'conf' | 'last10' | 'streak' | 'diff' | 'ortg' | 'drtg' | 'netRtg' | 'pace';

const pct = (v: number) => v.toFixed(3).replace(/^0/, '');
const signed = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(1)}`;
const rtg = (v: number | null) => (v == null ? '—' : v.toFixed(1));
const tone = (v: number | null) => (v == null || v === 0 ? '' : v > 0 ? 'positive' : 'danger');
/** "10-3" sorts by its win share; "W5"/"L2" by signed length. */
const recordPct = (s: string) => { const [w, l] = s.split('-').map(Number); return w! + l! ? w! / (w! + l!) : 0; };
const streakValue = (s: string) => (s ? (s.startsWith('W') ? 1 : -1) * Number(s.slice(1)) : 0);
const sortValue = (r: Row, k: Key): number | string => {
  if (k === 'home' || k === 'away' || k === 'conf' || k === 'last10') return recordPct(r[k]);
  if (k === 'streak') return streakValue(r.streak);
  const v = r[k];
  return v ?? Number.NEGATIVE_INFINITY;
};
/** Bigger is better for these, so their first click sorts high → low. DRTG and GB are the reverse. */
const LOW_FIRST = new Set<Key>(['rank', 'name', 'losses', 'gbView', 'drtg']);

const COLUMNS: { key: Key; label: string; title?: string; numeric?: boolean }[] = [
  { key: 'rank', label: '#', numeric: true }, { key: 'name', label: 'Team' },
  { key: 'wins', label: 'W', numeric: true }, { key: 'losses', label: 'L', numeric: true }, { key: 'pct', label: 'PCT', numeric: true },
  { key: 'gbView', label: 'GB', title: 'Games behind the leader', numeric: true }, { key: 'home', label: 'Home', numeric: true },
  { key: 'away', label: 'Away', numeric: true }, { key: 'conf', label: 'Conf', title: 'Record against the conference', numeric: true },
  { key: 'last10', label: 'L10', title: 'Last 10 games', numeric: true }, { key: 'streak', label: 'Strk', title: 'Current streak', numeric: true },
  { key: 'diff', label: 'DIFF', title: 'Average point differential', numeric: true },
  { key: 'ortg', label: 'ORTG', title: 'Offensive rating: points scored per 100 possessions (simulated games only)', numeric: true },
  { key: 'drtg', label: 'DRTG', title: 'Defensive rating: points allowed per 100 possessions, lower is better (simulated games only)', numeric: true },
  { key: 'netRtg', label: 'NET', title: 'Net rating: ORTG minus DRTG (simulated games only)', numeric: true }, { key: 'pace', label: 'PACE', title: 'Possessions per 48 minutes (simulated games only)', numeric: true },
];

/** Seeds 1–6 go straight to the playoffs, 7–10 to the play-in tournament. */
const zone = (seed: number) => (seed <= 6 ? 'zone-playoff' : seed <= 10 ? 'zone-playin' : '');

export function divisionStandings(rows: Row[], division: string | null): Row[] {
  if (!division) return [...rows];
  const members = rows.filter(r => r.division === division).sort((a, b) => a.seed - b.seed);
  const leader = members[0];
  return members.map((r, i) => ({ ...r, rank: i + 1, gbView: leader ? (leader.wins - r.wins + r.losses - leader.losses) / 2 : 0 }));
}
export function StandingsBoard({ standings, userTeamId }: { standings: StandingsDto; userTeamId: string | null }) {
  const mine = standings.conferences.find((c) => c.rows.some((r) => r.teamId === userTeamId))?.name;
  const [view, setView] = useState<StandingsView>((mine?.toUpperCase() as StandingsView) ?? 'EAST');
  // The opening conference shows its division filters immediately (clicking the active tab still collapses them).
  const [divisionsOpen, setDivisionsOpen] = useState(true);
  const [division, setDivision] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: Key; dir: 1 | -1 }>({ key: 'rank', dir: 1 });

  const conference = (name: string): Row[] => standings.conferences.find((c) => c.name.toUpperCase() === name)?.rows
    .map((r) => ({ ...r, conference: name, rank: r.seed, gbView: r.gb })) ?? [];
  const league = (): Row[] => {
    const all = standings.conferences.flatMap((c) => c.rows.map((r) => ({ ...r, conference: c.name.toUpperCase() })))
      .sort((a, b) => b.pct - a.pct || b.diff - a.diff);
    const top = all[0];
    return all.map((r, i) => ({ ...r, rank: i + 1, gbView: top ? (top.wins - r.wins + r.losses - top.losses) / 2 : 0 }));
  };
  const base = view === 'LEAGUE' ? league() : conference(view);
  const divisions = [...new Set(base.map(r => r.division).filter((d): d is string => !!d))].sort();
  const rows = divisionStandings(base, division).sort((a, b) => {
    const x = sortValue(a, sort.key), y = sortValue(b, sort.key);
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return c * sort.dir || a.rank - b.rank;
  });
  // Playoff zones only read correctly in seed order within a conference.
  const zones = view !== 'LEAGUE' && sort.key === 'rank' && sort.dir === 1;
  const onSort = (key: Key) => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: LOW_FIRST.has(key) ? 1 : -1 }));

  const title = division ? `${label(division)} Division` : view === 'LEAGUE' ? 'League-wide' : `${label(view)} Conference`;
  const selectView = (next: StandingsView) => {
    setDivisionsOpen(next !== 'LEAGUE' && (next !== view || !divisionsOpen));
    setDivision(null); setView(next); setSort({ key: 'rank', dir: 1 });
  };

  return <div className="space-y-3">
    <StandingsFilters view={view} divisionsOpen={divisionsOpen} divisions={divisions} division={division} onView={selectView} onDivision={next => { setDivision(next); setSort({ key: 'rank', dir: 1 }); }} />
    {view !== 'LEAGUE' && !division && <img src={`/league/${view === 'EAST' ? 'eastern' : 'western'}-conference.png`} alt={`${label(view)} Conference`} className="conference-mark" />}
    {division && <p className="text-xs text-muted">Division rank and games back. Conference seeds appear beside each team.</p>}
    <Panel title={title} note="ORTG · DRTG · NET · PACE use simulated games only (imported real results have no possession data)">
      <TableScroll><table className={`standings-table${zones ? " zoned" : ""}`}>
        <caption className="sr-only">{title} standings, sortable by column</caption>
        <thead><tr>{COLUMNS.map((c) => {
          const active = sort.key === c.key;
          return <th key={c.key} scope="col" className={c.numeric ? 'numeric' : undefined} aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
            <button type="button" onClick={() => onSort(c.key)} title={c.title ? `${c.title} · click to sort` : 'Click to sort'}
              className={`inline-flex min-h-0 items-center gap-1 border-0 bg-transparent p-0 text-inherit font-inherit shadow-none hover:text-fg ${active ? 'text-fg' : ''}`}>
              {c.key === 'rank' && view === 'LEAGUE' ? '#' : c.label}
              <span aria-hidden="true" className={`text-[9px] ${active ? 'opacity-100' : 'opacity-0'}`}>{sort.dir === 1 ? '▲' : '▼'}</span>
            </button>
          </th>;
        })}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r.teamId} className={[zones ? zone(r.seed) : '', r.teamId === userTeamId ? 'user-team' : ''].join(' ').trim() || undefined}>
          <td className="numeric seed">{r.rank}</td>
          <th scope="row"><Link href={teamPath(r.teamId)} className="standings-team"><TeamLogo id={r.teamId} size={24} /><span>{r.name}</span>
            {(view === 'LEAGUE' || division) && <span className="ml-1 text-[11px] font-normal text-muted">{r.conference === 'EAST' ? 'E' : 'W'}{r.seed}</span>}</Link></th>
          <td className="numeric strong">{r.wins}</td><td className="numeric">{r.losses}</td><td className="numeric">{pct(r.pct)}</td>
          <td className="numeric muted">{r.gbView === 0 ? '—' : r.gbView.toFixed(1)}</td>
          <td className="numeric">{r.home}</td><td className="numeric">{r.away}</td><td className="numeric">{r.conf}</td><td className="numeric">{r.last10}</td>
          <td className={`numeric ${r.streak.startsWith('W') ? 'positive' : r.streak.startsWith('L') ? 'danger' : ''}`}>{r.streak || '—'}</td>
          <td className={`numeric ${tone(r.diff)}`}>{signed(r.diff)}</td>
          <td className="numeric">{rtg(r.ortg)}</td><td className="numeric">{rtg(r.drtg)}</td>
          <td className={`numeric strong ${tone(r.netRtg)}`}>{r.netRtg == null ? '—' : signed(r.netRtg)}</td><td className="numeric muted">{rtg(r.pace)}</td>
        </tr>)}</tbody>
      </table></TableScroll>
    </Panel>
  </div>;
}
