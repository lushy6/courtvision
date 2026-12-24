'use client';

import type { TeamSummaryDto } from '@nba/server/api';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { capScale, STANDARD_MAX, TWO_WAY_MAX, type Financials } from '../../lib/cap';
import { label } from '../../lib/format';
import { TeamLogo } from '../media';
import { CapStatusPill, CapThermometer, miniButton, Money } from './primitives';

type SortKey = 'team' | 'payroll';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

/**
 * Dense franchise table for one conference (or the whole league). Sorting is client-side only;
 * everything else is plain data from the server, so the table renders fully without JS.
 */
export function TeamTable({ title, teams, allTeams, financials, userTeamId, initialSort = { key: 'team', dir: 'asc' } }: {
  title: string; teams: TeamSummaryDto[]; allTeams: TeamSummaryDto[]; financials: Financials;
  userTeamId: string | null; initialSort?: Sort;
}) {
  const [sort, setSort] = useState<Sort>(initialSort);
  // Axis spans the whole league so the East and West views share one visual scale.
  const scale = useMemo(() => capScale(allTeams.map((t) => t.payroll), financials), [allTeams, financials]);
  const rows = useMemo(() => {
    const sign = sort.dir === 'asc' ? 1 : -1;
    return [...teams].sort((a, b) => sign * (sort.key === 'payroll'
      ? a.payroll - b.payroll
      : `${a.city} ${a.name}`.localeCompare(`${b.city} ${b.name}`)));
  }, [teams, sort]);

  const toggle = (key: SortKey) => setSort((s) => s.key === key
    ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
    : { key, dir: key === 'payroll' ? 'desc' : 'asc' });

  const th = 'px-2.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted bg-[var(--glass-strong-bg)] sticky top-0 z-10 border-b border-white/[.08] whitespace-nowrap';
  const td = 'px-2.5 py-1.5 border-b border-line align-middle';

  return <section aria-labelledby="team-table-title" className="flex min-h-0 flex-col overflow-hidden rounded-[var(--radius-panel)] glass-strong">
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <h1 id="team-table-title" className="font-display text-lg font-semibold uppercase tracking-[0.04em] text-fg">{title}</h1>
      <p className="text-xs text-muted">{teams.length} teams · open standard spots in <span className="text-sage">sage</span></p>
    </div>
    <div className="min-h-0 overflow-y-auto overflow-x-hidden" role="region" aria-label={`${title} table`} tabIndex={0}>
      <table className="w-full border-separate border-spacing-0 text-[13px]">
        <caption className="sr-only">{title}: payroll, cap status and roster slots</caption>
        <thead className="sticky top-0 z-10">
          <tr>
            <th scope="col" className={`${th} text-left`} aria-sort={sort.key === 'team' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}><SortButton label="Team" active={sort.key === 'team'} dir={sort.dir} onClick={() => toggle('team')} /></th>
            <th scope="col" className={`${th} text-left`} aria-sort={sort.key === 'payroll' ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}><SortButton label="Payroll" active={sort.key === 'payroll'} dir={sort.dir} onClick={() => toggle('payroll')} /></th>
            <th scope="col" className={`${th} text-left hidden min-[1700px]:table-cell`}>Division</th>
            <th scope="col" className={`${th} text-left`}>Cap Status</th>
            <th scope="col" className={`${th} text-right`}>Standard</th>
            <th scope="col" className={`${th} text-right hidden min-[1500px]:table-cell`}>Two-Way</th>
            <th scope="col" className={`${th} text-right`}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t) => {
            const mine = t.id === userTeamId;
            const open = t.rosterCount < STANDARD_MAX;
            return <tr key={t.id} data-user-team={mine || undefined} className={mine ? 'bg-white/[0.045] hover:bg-white/[0.07]' : 'bg-transparent hover:bg-white/[.04]'}>
              <th scope="row" className={`${td} text-left font-medium ${mine ? 'border-l-2 border-l-fg' : 'border-l-2 border-l-transparent'}`}>
                <Link href={`/teams/${t.id}`} className="flex items-center gap-2.5 text-fg hover:text-fg">
                  <TeamLogo id={t.id} size={22} />
                  <span className="truncate">{t.city} {t.name}</span>
                  {mine && <span className="rounded bg-fg px-1.5 text-[10px] font-semibold uppercase leading-4 text-bg">You</span>}
                </Link>
              </th>
              <td className={td}><span className="flex items-center gap-2.5"><Money value={t.payroll} className="w-14 text-right font-mono text-fg" /><CapThermometer payroll={t.payroll} f={financials} scale={scale} className="w-16 min-[1600px]:w-24" /></span></td>
              <td className={`${td} hidden whitespace-nowrap text-muted min-[1700px]:table-cell`}>{label(t.division)}</td>
              <td className={td}><CapStatusPill status={t.capStatus} /></td>
              <td className={`${td} text-right font-mono tabular-nums ${open ? 'font-semibold text-sage' : 'text-muted'}`} title={open ? `${STANDARD_MAX - t.rosterCount} open standard spot(s)` : 'Standard roster full'}>{t.rosterCount}/{STANDARD_MAX}</td>
              <td className={`${td} hidden text-right font-mono tabular-nums min-[1500px]:table-cell ${t.twoWayCount < TWO_WAY_MAX ? 'font-semibold text-sage' : 'text-muted'}`}>{t.twoWayCount}/{TWO_WAY_MAX}</td>
              <td className={`${td} whitespace-nowrap text-right`}>
                <span className="inline-flex gap-1.5">
                  <Link href={`/teams/${t.id}`} className={miniButton} aria-label={`Inspect ${t.city} ${t.name}`}>Inspect</Link>
                  {mine
                    ? <span className={`${miniButton} invisible`} aria-hidden="true">Trade</span>
                    : <Link href={`/trades?to=${t.id}`} className={miniButton} aria-label={`Trade with ${t.city} ${t.name}`}>Trade</Link>}
                </span>
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  </section>;
}

export function SortButton({ label, active, dir, onClick }: { label: string; active: boolean; dir: 'asc' | 'desc'; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-[11px] font-semibold uppercase tracking-wider text-muted hover:text-fg">
    {label}
    <svg aria-hidden="true" viewBox="0 0 10 12" className="h-3 w-2.5">
      <path d="M5 1 9 5H1z" className={active && dir === 'asc' ? 'fill-fg' : 'fill-faint'} />
      <path d="M5 11 1 7h8z" className={active && dir === 'desc' ? 'fill-fg' : 'fill-faint'} />
    </svg>
  </button>;
}
