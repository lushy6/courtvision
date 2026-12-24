'use client';

import type { RosterPlayerDto, WaiveOptionDto } from '@nba/server/api';
import Link from 'next/link';
import { useMemo } from 'react';
import { height } from '../lib/format';
import { archetypeLabel, contractTypeLabel, injuryLabel } from '../lib/labels';
import { useTableView } from '../lib/use-table-view';
import { PlayerPhoto } from './media';
import { Money, Ovr, TableScroll } from './ui';
import { WaiveButton } from './waive-dialog';

type Key = 'jersey' | 'name' | 'pos' | 'age' | 'height' | 'archetype' | 'overall' | 'potential' | 'injury' | 'slot' | 'capHit' | 'yearsLeft' | 'gp' | 'mpg' | 'ppg' | 'rpg' | 'apg';
/** `wide`: shown only on wide screens so the table fits one screen without horizontal scrolling. */
type Col = { key: Key; label: string; numeric?: boolean; get: (p: RosterPlayerDto) => string | number | null; desc?: boolean; wide?: 'lg' | 'xl' | 'yrs' };

/** Short contract labels keep the column narrow; the full label is the cell tooltip. */
const SHORT_CONTRACT: Record<string, string> = { VETERAN_EXTENSION: 'Vet. ext.', ROOKIE_EXTENSION: 'Rookie ext.', ROOKIE_SCALE: 'Rookie', MINIMUM: 'Minimum', EXHIBIT_10: 'Exhibit 10' };

const POS_ORDER: Record<string, number> = { PG: 1, SG: 2, SF: 3, PF: 4, C: 5 };
const COLS: Col[] = [
  { key: 'jersey', label: '#', numeric: true, get: (p) => p.jersey },
  { key: 'name', label: 'Player', get: (p) => p.name },
  { key: 'pos', label: 'Pos', get: (p) => POS_ORDER[p.positions[0] ?? ''] ?? 9 },
  { key: 'age', label: 'Age', numeric: true, get: (p) => p.age },
  { key: 'height', label: 'Ht', get: (p) => p.heightIn, wide: 'xl' },
  { key: 'overall', label: 'OVR', numeric: true, get: (p) => p.overall, desc: true },
  { key: 'potential', label: 'POT', numeric: true, get: (p) => p.potential, desc: true },
  { key: 'gp', label: 'GP', numeric: true, get: (p) => p.stats?.gp ?? null, desc: true, wide: 'xl' },
  { key: 'mpg', label: 'MIN', numeric: true, get: (p) => p.stats?.mpg ?? null, desc: true },
  { key: 'ppg', label: 'PTS', numeric: true, get: (p) => p.stats?.ppg ?? null, desc: true },
  { key: 'rpg', label: 'REB', numeric: true, get: (p) => p.stats?.rpg ?? null, desc: true },
  { key: 'apg', label: 'AST', numeric: true, get: (p) => p.stats?.apg ?? null, desc: true },
  { key: 'archetype', label: 'Archetype', get: (p) => archetypeLabel(p.archetype), wide: 'xl' },
  { key: 'injury', label: 'Status', get: (p) => (p.injuryStatus === 'HEALTHY' ? 0 : 1) },
  { key: 'slot', label: 'Contract', get: (p) => p.contractType ?? p.slotType },
  { key: 'capHit', label: 'Cap hit', numeric: true, get: (p) => p.capHit, desc: true },
  { key: 'yearsLeft', label: 'Yrs', numeric: true, wide: 'yrs', get: (p) => p.yearsLeft, desc: true },
];

/** `waive`: the managed team's waive options by player id (work-queue Item 8); omitted for other teams. */
export function RosterTable({ players, caption, waive }: { players: RosterPlayerDto[]; caption: string; waive?: Record<string, WaiveOptionDto> }) {
  const [sort, setSort, table] = useTableView<{ key: Key; dir: 1 | -1 }>(`roster:${caption}`, { key: 'overall', dir: -1 });
  const rows = useMemo(() => {
    const col = COLS.find((c) => c.key === sort.key)!;
    return [...players].sort((a, b) => {
      const x = col.get(a);
      const y = col.get(b);
      if (x === y) return a.name.localeCompare(b.name);
      if (x === null) return 1; // unknowns last in either direction
      if (y === null) return -1;
      return (x < y ? -1 : 1) * sort.dir;
    });
  }, [players, sort]);

  const click = (c: Col) => setSort((s) => (s.key === c.key ? { key: c.key, dir: s.dir === 1 ? -1 : 1 } : { key: c.key, dir: c.desc ? -1 : 1 }));

  return <TableScroll ref={table}><table className="sortable roster-table">
    <caption className="sr-only">{caption}</caption>
    <thead><tr>{COLS.map((c) => {
      const active = sort.key === c.key;
      const overall = c.key === 'overall';
      const mark = <span className="sort-mark" aria-hidden="true">{active ? (sort.dir === 1 ? '▲' : '▼') : ''}</span>;
      return <th key={c.key} scope="col" className={[c.numeric ? 'numeric' : '', c.wide ? `col-${c.wide}` : '', overall ? 'roster-ovr' : '', c.key === 'name' ? 'pinned-player' : ''].join(' ').trim() || undefined} aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
        <button type="button" className="sort-button" onClick={() => click(c)}>{overall
          ? <span className="roster-ovr-heading"><span>{c.label}</span>{mark}</span>
          : <>{c.label}{mark}</>}</button>
      </th>;
    })}{waive && <th scope="col" className="roster-actions"><span className="sr-only">Actions</span></th>}</tr></thead>
    <tbody>{rows.map((p) => <tr key={p.id} className={p.slotType === 'TWO_WAY' ? 'row-dim' : undefined}>
      <td className="numeric muted">{p.jerseyDisplay ?? p.jersey ?? '—'}</td>
      <th scope="row" className="pinned-player"><Link href={`/players/${encodeURIComponent(p.id)}`} className="player-cell"><PlayerPhoto id={p.id} name={p.name} size={44} /><span className="player-cell-text">{p.name}<span className="player-cell-sub">{archetypeLabel(p.archetype)}</span></span></Link></th>
      <td className="nowrap">{p.positions.join('/')}</td>
      <td className="numeric">{p.age ?? '—'}</td>
      <td className="nowrap col-xl">{height(p.heightIn)}</td>
      <td className="numeric roster-ovr"><Ovr value={p.overall} change={p.overallChange} /></td>
      <td className="numeric muted">{p.potential ?? '—'}</td>
      <td className="numeric muted col-xl">{p.stats?.gp ?? '—'}</td>
      <td className="numeric">{p.stats ? p.stats.mpg.toFixed(1) : '—'}</td>
      <td className="numeric strong">{p.stats ? p.stats.ppg.toFixed(1) : '—'}</td>
      <td className="numeric">{p.stats ? p.stats.rpg.toFixed(1) : '—'}</td>
      <td className="numeric">{p.stats ? p.stats.apg.toFixed(1) : '—'}</td>
      <td className="col-xl"><span className="roster-archetype" title={archetypeLabel(p.archetype)}>{archetypeLabel(p.archetype)}</span></td>
      {/* One line per row: "Day-to-day" shortens to DTD; the full status and return date stay in the tooltip. */}
      <td className={`nowrap ${p.injuryStatus === 'HEALTHY' ? 'muted' : /^out/i.test(p.injuryStatus) ? 'danger' : 'warning'}`} title={p.injuryStatus === 'HEALTHY' ? undefined : `${injuryLabel(p.injuryStatus)}${p.injuryReturn ? `, back ~${p.injuryReturn}` : ''}`}>{injuryLabel(p.injuryStatus).replace('Day-to-day', 'DTD')}{p.injuryReturn && <span className="muted col-xl"> · ~{p.injuryReturn.slice(5).replace('-', '/')}</span>}</td>
      <td className="nowrap" title={p.contractType ? contractTypeLabel(p.contractType, p.contractMechanism) : undefined}>{p.contractType ? (p.contractType === 'VETERAN_EXTENSION' && p.contractMechanism === 'ROOKIE_EXCEPTION' ? 'Rookie scale ext.' : SHORT_CONTRACT[p.contractType]) ?? contractTypeLabel(p.contractType, p.contractMechanism) : '—'}</td>
      <td className="numeric"><Money value={p.capHit} /></td>
      <td className="numeric col-yrs">{p.yearsLeft}</td>
      {waive && <td className="roster-actions">{waive[p.id]?.contractId
        ? <WaiveButton compact contractId={waive[p.id]!.contractId!} playerName={p.name} disabledReason={waive[p.id]!.waivable ? null : waive[p.id]!.reason} />
        : null}</td>}
    </tr>)}</tbody>
  </table></TableScroll>;
}
