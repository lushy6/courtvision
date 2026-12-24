import type { HardshipViewDto } from '@nba/server/api';
import { Panel } from './ui';
import { HardshipSignButton } from './hardship-sign-button';

const money = (n: number) => `$${n.toLocaleString('en-US')}`;
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Roster availability and injury hardship (plan 1A). Server data only; signing is one server-checked request. */
export function HardshipPanel({ data }: { data: HardshipViewDto }) {
  const e = data.eligibility, c = data.capacity;
  const out = e.players.filter((p) => p.qualifies);
  const watching = e.players.filter((p) => !p.qualifies);
  const capacity = [
    { label: 'Standard roster', value: `${c.standard} / ${c.standardMax}` },
    { label: 'Two-way roster', value: `${c.twoWay} / ${c.twoWayMax}` },
    { label: 'Hardship spots used', value: c.hardship },
    { label: 'Hardship spots available', value: e.grantsAvailable },
  ];
  return <section id="hardship" aria-labelledby="hardship-title" className="scroll-mt-4">
    <Panel title="Roster capacity and injury hardship">
      <h3 id="hardship-title" className="sr-only">Roster capacity and injury hardship</h3>
      <div className="p-4 sm:p-5">
        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
          {capacity.map(({ label, value }) => <div key={label} className="rounded-lg border border-line bg-white/[.025] px-3 py-2.5">
            <dt>{label}</dt>
            <dd><span className="font-sans text-xl font-semibold tabular-nums">{value}</span></dd>
          </div>)}
        </dl>
        {!e.windowOpen && <p className="mt-3 text-sm text-muted">{e.windowReason}</p>}

        <h4 className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Qualifying absences · {e.qualifying} counted, 4 needed</h4>
        {e.players.length === 0 ? <p className="mt-1.5 text-sm text-soft">No active injuries on the roster.</p>
          : <ul className="mt-1 space-y-1 text-sm">
            {[...out, ...watching].map((p) => <li key={p.injuryId} className="flex flex-wrap justify-between gap-x-3">
              <span className={p.qualifies ? 'text-fg' : 'text-soft'}>{p.name} <span className="text-muted">· missed {p.missedGames} straight{p.expectedReturn ? ` · back ~${day(p.expectedReturn)}` : ''}</span></span>
              <span className="text-xs text-muted">{p.qualifies ? 'Counts' : p.reasons.join(' ')}</span>
            </li>)}
          </ul>}

        {data.candidates.length === 0 && e.grantsAvailable > 0 && <p className="mt-4 text-sm text-muted">No eligible free agents are available to sign.</p>}
        {data.candidates.length > 0 && <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Sign a hardship 10-day</h4>
          <div className="mt-1 overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Hardship 10-day candidates with term, gross pay, cap and tax charge, and league reimbursement</caption>
              <thead><tr className="text-left text-xs text-muted">
                <th scope="col">Player</th><th scope="col">Term</th><th scope="col" className="text-right">Gross pay</th>
                <th scope="col" className="text-right">Cap / tax charge</th><th scope="col" className="text-right">Reimbursed</th><th scope="col"><span className="sr-only">Action</span></th>
              </tr></thead>
              <tbody>{data.candidates.map((k) => <tr key={k.playerId} className="border-t border-line">
                <td>{k.name}{k.overall !== null && <span className="text-muted"> · {k.overall} OVR</span>}{k.ok && <span className="text-muted"> · {k.yos} YOS</span>}</td>
                {k.ok ? <>
                  <td>{day(k.term.start)}–{day(k.term.end)} <span className="text-muted">({k.term.days} days)</span></td>
                  <td className="text-right font-mono tabular-nums">{money(k.pay)}</td>
                  <td className="text-right font-mono tabular-nums">{money(k.capCharge)}</td>
                  <td className="text-right font-mono tabular-nums">{k.leagueReimbursement ? money(k.leagueReimbursement) : '—'}</td>
                  <td className="text-right"><HardshipSignButton playerId={k.playerId} name={k.name} /></td>
                </> : <td colSpan={5} className="text-xs text-muted">{k.reason}</td>}
              </tr>)}</tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted">Hardship deals run above the 15-player limit. They end the day after the term and stay in force even if an injured player returns. Veterans with 3+ years of service are paid in full. The team is charged the 2-year minimum and the league reimburses the difference at season close.</p>
        </>}

        {data.deals.length > 0 && <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Hardship deals this season (dated by CourtVision)</h4>
          <ul className="mt-1 space-y-1 text-sm">{data.deals.map((d) => <li key={d.contractId} className="flex flex-wrap justify-between gap-x-3">
            <span>{d.name} <span className="text-muted">· {day(d.termStart)}–{day(d.termEnd)} · {d.status === 'ACTIVE' ? 'active' : 'ended'}</span></span>
            <span className="font-mono text-xs tabular-nums text-muted">pay {money(d.pay)} · cap {money(d.capCharge)}{d.leagueReimbursement ? ` · reimbursed ${money(d.leagueReimbursement)}` : ''}</span>
          </li>)}</ul>
        </>}

        {data.unresolvedTenDays.length > 0 && <>
          <h4 className="mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Imported 10-day deals (term unknown)</h4>
          <ul className="mt-1 space-y-1 text-sm">{data.unresolvedTenDays.map((u) => <li key={u.contractId}>{u.name} <span className="text-muted">· {u.reason}</span></li>)}</ul>
        </>}
        <details className="mt-4 border-t border-line pt-3 text-xs text-muted">
          <summary className="w-fit cursor-pointer font-medium text-soft">Hardship rules</summary>
          <p className="mt-2">{e.note}</p>
        </details>
      </div>
    </Panel>
  </section>;
}
