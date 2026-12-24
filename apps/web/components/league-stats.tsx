'use client';

import type { LeagueStatsDto, LeagueStatsRowDto } from '@nba/server/api';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { playerPath, teamPath } from '../lib/api';
import { PlayerPhoto, TeamLogo } from './media';
import { Panel, TableScroll } from './ui';

/** P10-7 league-wide player stats: per game / totals / per 36 / advanced, sortable and filterable. */
type Mode = 'PER_GAME' | 'TOTALS' | 'PER_36' | 'ADVANCED';
type Row = LeagueStatsRowDto;
interface Col { key: string; label: string; title?: string; value: (r: Row) => number | null; digits: number; pct?: boolean; lowFirst?: boolean }

const per = (mode: Mode) => (r: Row, v: number | null) => v === null ? null : mode === 'PER_GAME' ? (r.gp ? v / r.gp : null) : mode === 'PER_36' ? (r.minutes ? (v * 36) / r.minutes : null) : v;
const ratio = (a: number, b: number) => (b ? a / b : null);

function columns(mode: Mode): Col[] {
  if (mode === 'ADVANCED') return [
    { key: 'gp', label: 'GP', value: (r) => r.gp, digits: 0 },
    { key: 'mpg', label: 'MPG', value: (r) => ratio(r.minutes, r.gp), digits: 1 },
    { key: 'ts', label: 'TS%', title: 'True shooting', value: (r) => r.tsPct, digits: 1, pct: true },
    { key: 'efg', label: 'eFG%', title: 'Effective field goal %', value: (r) => r.efgPct, digits: 1, pct: true },
    { key: 'usg', label: 'USG%', title: 'Usage rate', value: (r) => r.usgPct, digits: 1 },
    { key: 'ortg', label: 'ORTG', title: 'Offensive rating (points produced per 100 possessions)', value: (r) => r.ortg, digits: 1 },
    { key: 'drtg', label: 'DRTG', title: 'Defensive rating (lower is better)', value: (r) => r.drtg, digits: 1, lowFirst: true },
    { key: 'obpm', label: 'OBPM', value: (r) => r.obpm, digits: 1 },
    { key: 'dbpm', label: 'DBPM', value: (r) => r.dbpm, digits: 1 },
    { key: 'bpm', label: 'BPM', title: 'Box plus/minus', value: (r) => r.bpm, digits: 1 },
    { key: 'vorp', label: 'VORP', title: 'Value over replacement player', value: (r) => r.vorp, digits: 1 },
    { key: 'ws', label: 'WS', title: 'Win shares', value: (r) => r.ws, digits: 1 },
    { key: 'ws48', label: 'WS/48', value: (r) => r.ws48, digits: 3 },
    { key: 'onoff', label: 'ON/OFF', title: 'Team net rating with him on court minus off (per 100 possessions)', value: (r) => r.onOff, digits: 1 },
  ];
  const f = per(mode);
  const d = mode === 'TOTALS' ? 0 : 1;
  return [
    { key: 'gp', label: 'GP', value: (r) => r.gp, digits: 0 },
    { key: 'gs', label: 'GS', value: (r) => r.gs, digits: 0 },
    { key: 'min', label: mode === 'TOTALS' ? 'MIN' : 'MPG', value: (r) => (mode === 'PER_36' ? 36 : mode === 'PER_GAME' ? ratio(r.minutes, r.gp) : r.minutes), digits: d },
    { key: 'pts', label: 'PTS', value: (r) => f(r, r.pts), digits: d },
    { key: 'reb', label: 'REB', value: (r) => f(r, r.rebounds ?? (r.orb !== null && r.drb !== null ? r.orb + r.drb : null)), digits: d },
    { key: 'ast', label: 'AST', value: (r) => f(r, r.ast), digits: d },
    { key: 'stl', label: 'STL', value: (r) => f(r, r.stl), digits: d },
    { key: 'blk', label: 'BLK', value: (r) => f(r, r.blk), digits: d },
    { key: 'tov', label: 'TOV', value: (r) => f(r, r.tov), digits: d, lowFirst: true },
    { key: 'fg', label: 'FG%', value: (r) => ratio(r.fgm, r.fga), digits: 1, pct: true },
    { key: '3p', label: '3P%', value: (r) => ratio(r.fg3m, r.fg3a), digits: 1, pct: true },
    { key: '3pa', label: '3PA', value: (r) => f(r, r.fg3a), digits: d },
    { key: 'ft', label: 'FT%', value: (r) => ratio(r.ftm, r.fta), digits: 1, pct: true },
    { key: 'pm', label: '+/-', value: (r) => f(r, r.plusMinus), digits: d },
  ];
}

const fmt = (c: Col, v: number | null) => (v === null || !Number.isFinite(v) ? '—' : (c.pct ? v * 100 : v).toFixed(c.digits));
const MODES: { id: Mode; text: string }[] = [{ id: 'PER_GAME', text: 'Per game' }, { id: 'TOTALS', text: 'Totals' }, { id: 'PER_36', text: 'Per 36' }, { id: 'ADVANCED', text: 'Advanced' }];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'] as const;
const PAGE = 100;

export function LeagueStats({ stats, teams, userTeamId }: { stats: LeagueStatsDto; teams: { id: string; name: string }[]; userTeamId: string | null }) {
  const [mode, setMode] = useState<Mode>('PER_GAME');
  const [team, setTeam] = useState('ALL');
  const [pos, setPos] = useState('ALL');
  const [qualified, setQualified] = useState(true);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 }>({ key: 'pts', dir: -1 });
  const [shown, setShown] = useState(PAGE);
  const cols = columns(mode);
  const sortCol = cols.find((c) => c.key === sort.key) ?? cols.find((c) => c.key === 'bpm') ?? cols[3]!;

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return stats.rows
      .filter((r) => (team === 'ALL' || r.teams.includes(team)) && (pos === 'ALL' || r.position === pos) && (!qualified || r.qualified) && (!q || r.name.toLowerCase().includes(q)))
      .map((r) => ({ r, v: sortCol.value(r) }))
      .sort((a, b) => (a.v === null ? 1 : b.v === null ? -1 : (a.v - b.v) * sort.dir) || a.r.name.localeCompare(b.r.name))
      .map((x) => x.r);
  }, [stats.rows, team, pos, qualified, query, sortCol, sort.dir]);

  const onSort = (c: Col) => setSort((s) => (s.key === c.key ? { key: c.key, dir: s.dir === 1 ? -1 : 1 } : { key: c.key, dir: c.lowFirst ? 1 : -1 }));
  const setModeKeepSort = (m: Mode) => { setMode(m); if (!columns(m).some((c) => c.key === sort.key)) setSort({ key: m === 'ADVANCED' ? 'bpm' : 'pts', dir: -1 }); };
  const control = 'rounded-[var(--radius-control)] border border-line bg-white/[.04] px-2 py-1 text-sm';

  return <div className="space-y-3">
    {stats.importedSource && <p className="text-sm text-muted">League regular-season totals by <a href={stats.importedSource.url}>{stats.importedSource.provider}</a> · retrieved {stats.importedSource.retrievedOn} · <a href={stats.importedSource.license}>{stats.importedSource.licenseLabel ?? 'CC BY 4.0'}</a>. Team is the one listed by the source.{stats.importedSource.estimates && <> Advanced estimates: <a href={stats.importedSource.estimates.url}>{stats.importedSource.estimates.provider}</a> (<a href={stats.importedSource.estimates.license}>CC BY 4.0</a>).</>}{stats.advancedEstimated && ' Advanced columns are CourtVision estimates computed from these totals.'}</p>}
    <div className="stats-toolbar">
      <div role="tablist" aria-label="Stat view" className="inline-flex rounded-[var(--radius-control)] border border-line bg-white/[.03] p-1">
        {MODES.map((m) => <button key={m.id} type="button" role="tab" aria-selected={mode === m.id} onClick={() => setModeKeepSort(m.id)}
          className={`min-h-0 rounded-[calc(var(--radius-control)-2px)] border-0 px-3 py-1.5 text-sm font-semibold shadow-none ${mode === m.id ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`}>{m.text}</button>)}
      </div>
      <label className="toolbar-field">Team <select className={control} value={team} onChange={(e) => { setTeam(e.target.value); setShown(PAGE); }}>
        <option value="ALL">All teams</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      {!stats.importedSource && <label className="toolbar-field">Position <select className={control} value={pos} onChange={(e) => { setPos(e.target.value); setShown(PAGE); }}>
        <option value="ALL">All</option>{POSITIONS.map((p) => <option key={p} value={p}>{p}</option>)}</select></label>}
      <label className="toolbar-toggle"><input type="checkbox" role="switch" checked={qualified} onChange={(e) => { setQualified(e.target.checked); setShown(PAGE); }} />
        Qualified only <span className="text-faint">({stats.qualifiedMinGames}+ GP)</span></label>
      <input type="search" className={`${control} toolbar-search`} placeholder="Find a player" aria-label="Find a player" value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }} />
    </div>
    <Panel title={`${rows.length} player${rows.length === 1 ? '' : 's'}`} {...(mode === 'ADVANCED' ? { note: 'Players traded mid-season: rates weighted by minutes, WS and VORP summed.' } : {})}>
      {rows.length === 0 ? <p className="muted px-4 py-3">{stats.rows.length ? 'No player matches these filters.' : 'No box scores yet. Player stats start with the first game simulated in this save; imported real results carry final scores only.'}</p> :
        <TableScroll><table className="standings-table">
          <caption className="sr-only">League player stats, sortable by column</caption>
          <thead><tr><th scope="col" className="numeric">#</th><th scope="col">Player</th><th scope="col">Team</th>
            {cols.map((c) => {
              const active = sortCol.key === c.key;
              return <th key={c.key} scope="col" className="numeric" aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
                <button type="button" onClick={() => onSort(c)} title={c.title ? `${c.title} · click to sort` : 'Click to sort'}
                  className={`inline-flex min-h-0 items-center gap-1 border-0 bg-transparent p-0 text-inherit font-inherit shadow-none hover:text-fg ${active ? 'text-fg' : ''}`}>
                  {c.label}<span aria-hidden="true" className={`text-[9px] ${active ? 'opacity-100' : 'opacity-0'}`}>{sort.dir === 1 ? '▲' : '▼'}</span>
                </button></th>;
            })}</tr></thead>
          <tbody>{rows.slice(0, shown).map((r, i) => <tr key={r.playerId} className={r.teams.includes(userTeamId ?? '') ? 'user-team' : undefined}>
            <td className="numeric seed">{i + 1}</td>
            <th scope="row"><span className="flex items-center gap-2.5"><PlayerPhoto id={r.photoId ?? r.playerId} name={r.name} teamId={r.teamId} size={32} /><span className="min-w-0">{r.profileAvailable === false ? r.name : <Link href={playerPath(r.playerId)}>{r.name}</Link>} <span className="text-[11px] font-normal text-muted">{r.position ?? ''}</span></span></span></th>
            <td><Link href={teamPath(r.teamId)} className="standings-team"><TeamLogo id={r.teamId} size={20} /><span>{r.teamId}</span></Link>
              {r.teams.length > 1 && <span className="text-[11px] text-muted"> +{r.teams.length - 1}</span>}</td>
            {cols.map((c) => <td key={c.key} className={`numeric ${c.key === sortCol.key ? 'strong' : ''}`}>{fmt(c, c.value(r))}</td>)}
          </tr>)}</tbody>
        </table></TableScroll>}
      {rows.length > shown && <div className="px-4 py-3"><button type="button" onClick={() => setShown((n) => n + PAGE)}>Show {Math.min(PAGE, rows.length - shown)} more</button></div>}
    </Panel>
  </div>;
}
