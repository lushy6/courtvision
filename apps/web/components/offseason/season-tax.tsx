import type { SeasonTaxDto } from '@nba/server/api';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { playerPath } from '../../lib/api';
import { seasonTaxStatusInfo } from '../../lib/cap';
import { Money, TableScroll } from '../ui';
import { SeasonTaxTable } from './season-tax-table';

const label = (s: number) => `${s}-${String(s + 1).slice(2)}`;

function TaxMetric({ title, amount, note }: { title: string; amount: number; note?: ReactNode }) {
  return <div className="min-w-0 rounded-lg border border-line bg-white/[.025] px-3.5 py-3">
    <p className="m-0 text-xs font-medium text-muted">{title}</p>
    <p className="m-0 mt-1 text-xl font-semibold tabular-nums"><Money value={amount} /></p>
    {note && <p className="m-0 mt-1 text-xs text-muted">{note}</p>}
  </div>;
}

/** Read-only: the saved season-end assessment. Nothing here computes, charges or pays. */
export function SeasonTaxPanel({ tax }: { tax: SeasonTaxDto | null }) {
  if (!tax) return null;
  const season = label(tax.season);
  if (tax.status === 'UNAVAILABLE') {
    return <section className="panel" aria-labelledby="season-tax">
      <div className="panel-heading"><h2 id="season-tax">{season} luxury tax and floor</h2><span className="badge warning">Not assessed</span></div>
      <div className="lottery-copy"><p>{tax.reason}</p><p>No tax was charged, distributed or paid for this season.</p></div>
    </section>;
  }
  const me = tax.userTeam, d = tax.distribution!;
  return <section className="panel" aria-labelledby="season-tax">
    <div className="panel-heading"><h2 id="season-tax">{season} luxury tax and floor</h2><p>Settled <time dateTime={tax.date}>{tax.date}</time></p></div>
    {me && <div className="grid gap-2.5 p-4 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]">
      <TaxMetric title="Your team salary" amount={me.salary} note={seasonTaxStatusInfo(me.apronStatus).text} />
      <TaxMetric title="Luxury tax paid" amount={me.taxBill} note={me.taxBill > 0 ? (me.isRepeater ? 'Repeater rates' : 'Standard rates') : undefined} />
      <TaxMetric title="Tax distribution received" amount={me.distributionReceived}
        note={me.taxBill > 0 ? 'Taxpaying teams are ineligible.' : me.belowFloor ? 'Below the salary floor.' : undefined} />
      {me.floorShortfall > 0 && <TaxMetric title="Floor shortfall paid" amount={me.floorShortfall - me.floorShortfallUnpaid}
        note={me.floorShortfallUnpaid > 0 ? <><Money value={me.floorShortfallUnpaid} /> unpaid · no eligible player</> : undefined} />}
    </div>}
    {me && me.shortfallPayments.length > 0 && <details className="pick-rights-detail"><summary>Shortfall paid by player</summary>
        <TableScroll><table>
          <caption className="sr-only">Floor shortfall payments to your players</caption>
          <thead><tr><th scope="col">Player</th><th scope="col" className="numeric">Paid</th></tr></thead>
          <tbody>{me.shortfallPayments.map((p) => <tr key={p.playerId}><th scope="row"><Link href={playerPath(p.playerId)}>{p.name}</Link></th><td className="numeric"><Money value={p.amount} /></td></tr>)}</tbody>
        </table></TableScroll>
    </details>}
    <details className="pick-rights-detail"><summary>League totals and thresholds</summary>
      <div className="lottery-copy">
        <p className="text-sm text-muted">Based on team salary at the last regular-season game.</p>
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          <TaxMetric title="Tax line" amount={tax.financials.tax} />
          <TaxMetric title="Salary floor" amount={tax.financials.floor} />
          <TaxMetric title="Total tax" amount={d.totalProceeds} />
          <TaxMetric title="Shared with teams" amount={d.distributed}
            note={<>{d.recipients.length} {d.recipients.length === 1 ? 'team' : 'teams'} · <Money value={d.perTeam} /> each</>} />
          <TaxMetric title="Retained by the league" amount={d.leagueRetained} />
        </div>
      </div>
    </details>
    <details className="pick-rights-detail"><summary>Financial standings · {tax.teams.length} teams</summary>
      <SeasonTaxTable tax={tax} />
    </details>
    <details className="pick-rights-detail"><summary>How it works</summary>
      <ul className="my-2 list-disc space-y-1 pl-5 text-sm text-soft">
        <li>Payroll is measured at each team’s last regular-season game.</li>
        <li>Repeater rates use the tax history in this save.</li>
        <li>Eligible teams split half the tax collected.</li>
      </ul>
      {tax.conventions.length > 0 && <details className="mt-3 text-xs text-muted">
        <summary className="cursor-pointer">Full calculation notes</summary>
        <ul className="mt-2 max-w-3xl list-disc space-y-2 pl-5 leading-relaxed">
          {tax.conventions.map(note => <li key={note}>{note.replace(/^GAME:\s*/, '')}</li>)}
        </ul>
      </details>}
    </details>
  </section>;
}
