'use client';

import type { PublicProspect } from '@nba/server/api';
import { useMemo } from 'react';
import { useTableView } from '../../lib/use-table-view';
import { ComparePlayerButton, PlayerComparison } from '../player-comparison';

const columns = [
  { key: 'rank', label: 'Rank', numeric: true },
  { key: 'name', label: 'Prospect', numeric: false },
  { key: 'position', label: 'Pos', numeric: false },
  { key: 'age', label: 'Age', numeric: true },
  { key: 'estimatedOverall', label: 'Est. OVR', numeric: true },
] as const;
type SortKey = typeof columns[number]['key'];
const pathwayLabel = (value: string) => ({ NCAA: 'NCAA', INTERNATIONAL_PRO: 'International pro', PRO_PATHWAY: 'Pro pathway', JUCO: 'Junior college', OTHER: 'Other pathway' })[value] ?? value;
const POSITIONS = ['ALL', 'PG', 'SG', 'SF', 'PF', 'C'] as const;
/** Media-rank tiers shown as section rows when the board is in rank order. */
const tierOf = (rank: number) => rank <= 14 ? 'Lottery' : rank <= 30 ? 'First round' : rank <= 60 ? 'Second round' : 'Undrafted watch';
const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('');
// Range bar scale (Est. OVR): prospects sit roughly between 40 and 85.
const LO = 40, HI = 85;
const at = (v: number) => `${Math.min(100, Math.max(0, ((v - LO) / (HI - LO)) * 100))}%`;

export function DraftBoard({ prospects, year }: { prospects: PublicProspect[]; year: number }) {
  type View = { sort: { key: SortKey; direction: 1 | -1 }; position: string; shortlist: string[] };
  const [{ sort, position, shortlist }, setView, table] = useTableView<View>(`draft:${year}`, {
    sort: { key: 'rank', direction: 1 }, position: 'ALL', shortlist: [],
  });
  const compared = shortlist.flatMap(id => prospects.find(p => p.id === id) ?? []);
  const toggle = (id: string) => setView(v => ({ ...v,
    shortlist: v.shortlist.includes(id) ? v.shortlist.filter(p => p !== id) : [...compared.map(p => p.id), id],
  }));
  const rows = useMemo(() => prospects.filter(p => position === 'ALL' || p.position === position).sort((a, b) => {
    const x = a[sort.key]; const y = b[sort.key];
    return (x === y ? a.rank - b.rank : (x < y ? -1 : 1) * sort.direction);
  }), [prospects, position, sort]);
  const tiers = sort.key === 'rank' && sort.direction === 1;
  const span = columns.length + 2;
  return <section className="panel" aria-labelledby="board-title">
    <div className="panel-heading"><h2 id="board-title">Media big board</h2><p role="status">{rows.length} of {prospects.length} prospects</p></div>
    <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3">
      <div role="radiogroup" aria-label="Filter prospects by position" className="inline-flex rounded-full border border-line bg-white/[.03] p-1">
        {POSITIONS.map((p) => <button key={p} type="button" role="radio" aria-checked={position === p} onClick={() => setView(v => ({ ...v, position: p }))}
          className={`min-h-0 rounded-full border-0 px-3.5 py-1 text-sm font-medium shadow-none ${position === p ? 'bg-fg text-bg' : 'bg-transparent text-muted hover:text-fg'}`}>{p === 'ALL' ? 'All' : p}</button>)}
      </div>
      <p className="m-0 text-xs text-muted">Simulated draft class · scouting estimates · age on June 30</p>
    </div>
    <PlayerComparison title="Compare prospects" fields={['Position', 'Age', 'Media rank', 'Estimated OVR', 'Estimated range', 'Pathway']}
      players={compared.map(p => ({ id: p.id, name: p.name,
        values: [p.position, p.age, p.rank, p.estimatedOverall, `${p.estimatedRangeLow}–${p.estimatedRangeHigh}`, pathwayLabel(p.pathway)] }))}
      onRemove={toggle} />
    <div ref={table} className="table-scroll" role="region" aria-label="Draft prospects" tabIndex={0}><table className="sortable">
      <caption className="sr-only">{year} generated draft prospects. Estimated OVR and broad uncertainty ranges, age on June 30.</caption>
      <thead><tr>{columns.map(col => <th key={col.key} scope="col" className={col.key === 'name' ? 'pinned-player' : col.numeric ? 'numeric' : undefined}
        aria-sort={sort.key === col.key ? sort.direction === 1 ? 'ascending' : 'descending' : 'none'}>
        <button className="sort-button" type="button" onClick={() => setView(v => ({ ...v, sort: { key: col.key,
          direction: v.sort.key === col.key ? v.sort.direction === 1 ? -1 : 1 : col.key === 'estimatedOverall' ? -1 : 1 } }))}>
          {col.label}<span className="sort-mark" aria-hidden="true">{sort.key === col.key ? sort.direction === 1 ? '▲' : '▼' : ''}</span>
        </button>
      </th>)}<th scope="col" className="w-[32%]">Est. OVR range</th><th scope="col" className="pinned-action">Compare</th></tr></thead>
      <tbody>{rows.map((p, i) => {
        const tier = tierOf(p.rank), newTier = tiers && (i === 0 || tierOf(rows[i - 1]!.rank) !== tier);
        return [newTier && <tr key={`tier-${tier}`} className="group-row"><th scope="rowgroup" colSpan={span} className="!pt-4 text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">{tier}</th></tr>,
          <tr key={p.id}>
            <td className="numeric"><span className="font-mono text-sm tabular-nums text-soft">{p.rank}</span></td>
            <th scope="row" className="pinned-player"><span className="flex items-center gap-3">
              <span aria-hidden="true" className="grid h-9 w-9 flex-none place-items-center rounded-full bg-white/[.06] text-xs font-semibold tracking-wide text-soft ring-1 ring-white/10">{initials(p.name)}</span>
              <span className="min-w-0"><span className="block truncate font-medium text-fg">{p.name}</span><span className="block text-xs font-normal text-muted">{pathwayLabel(p.pathway)}</span></span>
            </span></th>
            <td><span className="rounded-full bg-white/[.06] px-2 py-0.5 text-xs font-semibold text-soft">{p.position}</span></td>
            <td className="numeric">{p.age}</td>
            <td className="numeric"><span className="font-mono text-base font-semibold tabular-nums text-fg">{p.estimatedOverall}</span></td>
            <td><span className="flex items-center gap-3">
              <span aria-hidden="true" className="relative h-1.5 flex-1 rounded-full bg-white/[.06]">
                <span className="absolute inset-y-0 rounded-full bg-steel/45" style={{ left: at(p.estimatedRangeLow), right: `calc(100% - ${at(p.estimatedRangeHigh)})` }} />
                <span className="absolute top-1/2 h-3 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fg" style={{ left: at(p.estimatedOverall) }} />
              </span>
              <span className="w-12 flex-none text-right font-mono text-xs tabular-nums text-muted">{p.estimatedRangeLow}–{p.estimatedRangeHigh}</span>
            </span></td>
            <td className="pinned-action"><ComparePlayerButton name={p.name} selected={shortlist.includes(p.id)} count={compared.length} onToggle={() => toggle(p.id)} /></td>
          </tr>];
      })}</tbody>
    </table></div>
    {rows.length === 0 && <p className="preview-note">No prospects match this position.</p>}
  </section>;
}
