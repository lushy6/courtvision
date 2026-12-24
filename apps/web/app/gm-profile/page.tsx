import Link from 'next/link';
import { SignatureMoves } from '../../components/history/signature-moves';
import type { Metadata } from 'next';
import type { GmProfileDto, GmMovesDto, OwnerOfficeDto } from '@nba/server/api';
import { OwnerOffice } from '../../components/owner-office';
import { api, tryApi } from '../../lib/api';

export const metadata: Metadata = { title: 'GM Profile' };
const unavailable = '—';
const money = (value: number | null) => value === null ? unavailable : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
const record = (r: { wins: number; losses: number; winPct: number | null } | null | undefined) => r ? `${r.wins}–${r.losses} (${r.winPct === null ? '—' : `${(r.winPct * 100).toFixed(1)}%`})` : unavailable;

export default async function GmProfilePage() {
  const [profile, moves, office] = await Promise.all([api<GmProfileDto>('/gm-profile'), tryApi<GmMovesDto>('/gm-moves'), tryApi<OwnerOfficeDto>('/owner-office')]);
  const career = profile.career;
  const cards = [
    ['Regular season', record(career?.regularSeason)], ['Playoffs', record(career?.playoffs)],
    ['Seasons managed', career?.seasonsManaged ?? unavailable], ['Teams led', career?.teamsLed ?? unavailable],
    ['Championships', career?.championships ?? unavailable], ['Finals appearances', career?.finalsAppearances ?? unavailable],
    ['Executive of the Year', unavailable],
  ];
  return <>
    <div className="page-heading"><div><p className="eyebrow">Executive career</p>
      <h1>GM Profile</h1><Link href="/menu/executive" className="text-sm">Lifetime Executive Profile &amp; Trophy Room</Link><p className="subheading">{profile.name} · {profile.tenureStart ? `Verified tenure from ${profile.tenureStart}` : 'New management tenure'}</p></div></div>
    <section aria-label="Career record and trophy case" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {cards.map(([label, value]) => <div key={label} className="rounded-lg border border-white/10 bg-white/[.03] p-4">
        <p className="text-xs text-muted">{label}</p><p className="mt-2 text-xl font-semibold tabular-nums">{value}</p>
      </div>)}
    </section>
    <section className="mt-6" aria-labelledby="ledger-heading"><h2 id="ledger-heading" className="text-lg font-semibold">Franchise ledger</h2>
      <p className="mt-1 text-sm text-muted">{career ? 'Season results alongside your tenure-only record.' : 'Recorded franchise results; these are not credited to your GM career.'}</p>
      <div className="mt-3 overflow-x-auto rounded-lg border border-white/10">
        <table className="w-full whitespace-nowrap text-left text-sm" title="A dash means this value has not been recorded.">
          <caption className="sr-only">Season-by-season franchise results and saved financial evidence</caption>
          <thead className="bg-white/5 text-xs text-muted"><tr>{['Season', 'Team', 'Record', 'Your record', 'Playoffs W–L', 'Seed', 'Playoff result', 'Payroll', 'Apron tier', 'Luxury tax paid', 'Net rating'].map(h => <th key={h} scope="col" className="px-4 py-3">{h}</th>)}</tr></thead>
          <tbody>{profile.ledger.map(row => <tr key={`${row.season}-${row.teamId}`} className="border-t border-white/10 tabular-nums">
            <th scope="row" className="px-4 py-3">{row.season}–{String(row.season + 1).slice(-2)}</th><td className="px-4 py-3">{row.teamName}</td>
            <td className="px-4 py-3">{record(row.regularSeason)}</td><td className="px-4 py-3">{record(row.careerRegularSeason)}</td>
            <td className="px-4 py-3">{record(row.careerPlayoffs)}</td><td className="px-4 py-3">{row.seed ?? unavailable}</td>
            <td className="px-4 py-3">{row.playoffResult ?? unavailable}</td><td className="px-4 py-3">{money(row.payroll)}</td>
            <td className="px-4 py-3">{row.apronTier?.replaceAll('_', ' ') ?? unavailable}</td><td className="px-4 py-3">{money(row.luxuryTaxPaid)}</td>
            <td className="px-4 py-3">{row.netRating?.toFixed(1) ?? unavailable}</td>
          </tr>)}</tbody>
        </table>
        {!profile.ledger.length && <p className="p-4 text-muted">Season summaries will appear here as your franchise progresses.</p>}
      </div>
    </section>
    <OwnerOffice office={office} />
    <SignatureMoves history={moves} />

  </>;
}
