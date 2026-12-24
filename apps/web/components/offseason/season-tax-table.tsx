'use client';

import type { SeasonTaxDto } from '@nba/server/api';
import Link from 'next/link';
import { useState } from 'react';
import { teamPath } from '../../lib/api';
import { capScale, seasonTaxStatusInfo, TONE } from '../../lib/cap';
import { TeamLogo } from '../media';
import { CapThermometer, Money } from '../war-room/primitives';
import { SortButton } from '../war-room/team-table';

const columns = [
  { key: 'teamName', label: 'Team' },
  { key: 'salary', label: 'Team salary' },
  { key: 'taxBill', label: 'Tax paid' },
  { key: 'floorShortfall', label: 'Shortfall' },
  { key: 'distributionReceived', label: 'Distribution' },
] as const;
type SortKey = typeof columns[number]['key'];

export function SeasonTaxTable({ tax }: { tax: SeasonTaxDto }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'salary', dir: 'desc' });
  const toggle = (key: SortKey) => setSort(current => current.key === key
    ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
    : { key, dir: key === 'teamName' ? 'asc' : 'desc' });
  const rows = [...tax.teams].sort((a, b) => {
    const byName = (a.teamName ?? a.teamId).localeCompare(b.teamName ?? b.teamId);
    const cmp = sort.key === 'teamName' ? byName : a[sort.key] - b[sort.key];
    return (sort.dir === 'asc' ? cmp : -cmp) || byName;
  });
  const thresholds = tax.payrollThresholds;
  const scale = thresholds ? capScale(tax.teams.map(team => team.salary), thresholds) : null;
  const th = 'sticky top-0 z-10 whitespace-nowrap border-b border-white/[.08] bg-[var(--glass-strong-bg)] px-2.5 py-2 text-[11px] font-semibold uppercase tracking-wider text-muted';
  const td = 'border-b border-line px-2.5 py-1.5 align-middle';
  const sortable = ({ key, label }: typeof columns[number], align: 'left' | 'right' = 'left') =>
    <th scope="col" className={`${th} ${align === 'right' ? 'text-right' : 'text-left'}`}
      aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <SortButton label={label} active={sort.key === key} dir={sort.dir} onClick={() => toggle(key)} />
    </th>;

  return <div className="glass-strong max-h-[34rem] overflow-auto rounded-lg" role="region" aria-label="Financial standings" tabIndex={0}>
    <table className="w-full border-separate border-spacing-0 text-[13px]">
      <caption className="sr-only">Season-end financial standings</caption>
      <thead><tr>
        {sortable(columns[0])}{sortable(columns[1])}
        <th scope="col" className={`${th} text-left`}>Tax status</th>
        {sortable(columns[2], 'right')}{sortable(columns[3], 'right')}{sortable(columns[4], 'right')}
      </tr></thead>
      <tbody>{rows.map(row => {
        const mine = row.teamId === tax.userTeam?.teamId;
        const status = seasonTaxStatusInfo(row.apronStatus);
        return <tr key={row.teamId} data-user-team={mine || undefined} className={mine ? 'bg-white/[.045] hover:bg-white/[.07]' : 'hover:bg-white/[.04]'}>
          <th scope="row" className={`${td} border-l-2 text-left font-medium ${mine ? 'border-l-fg' : 'border-l-transparent'}`}>
            <Link href={teamPath(row.teamId)} className="flex items-center gap-2.5 whitespace-nowrap text-fg">
              <TeamLogo id={row.teamId} size={22} />{row.teamName ?? row.teamId}
              {mine && <span className="rounded bg-fg px-1.5 text-[10px] font-semibold uppercase leading-4 text-bg">You</span>}
            </Link>
          </th>
          <td className={td}><span className="flex items-center gap-2.5">
            <Money value={row.salary} className="w-16 text-right font-mono text-fg" />
            {thresholds && scale && <CapThermometer payroll={row.salary} f={thresholds} scale={scale} className="w-16 min-[1600px]:w-24" />}
          </span></td>
          <td className={td}><span className={`inline-block whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[11px] leading-none ${TONE[status.tone].pill}`}>
            {status.text}
          </span></td>
          <td className={`${td} text-right`}><Money value={row.taxBill} />{row.taxBill > 0 && <span className="block text-[10px] text-muted">{row.isRepeater ? 'Repeater' : 'Standard'}</span>}</td>
          <td className={`${td} text-right`}><Money value={row.floorShortfall} /></td>
          <td className={`${td} text-right`}><Money value={row.distributionReceived} /></td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
