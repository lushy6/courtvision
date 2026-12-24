import type { TransactionHistoryDto } from '@nba/server/api';
import Link from 'next/link';
import { playerPath } from '../../lib/api';
import { money } from '../../lib/format';
import { TeamLogo } from '../media';
import { Money, TableScroll } from '../ui';

type Ledger = TransactionHistoryDto['ledger'][number];
type Asset = TransactionHistoryDto['assets'][number];

const TYPE: Record<string, string> = {
  TRADE: 'Trade', SIGNING: 'Signing', SIGN: 'Signing', RELEASE: 'Release', WAIVE: 'Waived', WAIVER_CLAIM: 'Waiver claim', EXTENSION: 'Extension',
  OPTION: 'Contract option', DRAFT: 'Draft', TWO_WAY: 'Two-way', CONVERSION: 'Conversion', BUYOUT: 'Buyout', QUALIFYING_OFFER: 'Qualifying offer',
};
const HARD_CAP: Record<string, string> = { APRON1: 'First apron', APRON2: 'Second apron' };
const typeLabel = (t: string) => TYPE[t] ?? t.replaceAll('_', ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
/** "2027-R2-SAC" to "2027 2nd (SAC)"; anything else is shown as stored. */
const pickLabel = (id: string) => { const m = /^(\d{4})-R([12])-([A-Z]{2,4})$/.exec(id); return m ? `${m[1]} ${m[2] === '1' ? '1st' : '2nd'} (${m[3]})` : id; };
const signedMoney = (n: number) => (n === 0 ? '—' : `${n > 0 ? '+' : '−'}${money(Math.abs(n))}`);

/** One row per transaction: who got what, each team's payroll change, and any hard cap it triggered. */
export function TransactionHistory({ history }: { history: TransactionHistoryDto }) {
  const names = history.playerNames;
  const playerName = (id: string) => names[id] ?? id;
  const groups = new Map<string, Ledger[]>();
  for (const r of history.ledger) groups.set(r.transactionId, [...(groups.get(r.transactionId) ?? []), r]);
  const assetsOf = (tradeId: string | null) => (tradeId ? history.assets.filter((a) => a.tradeId === tradeId) : []);
  const assetText = (a: Asset) => a.assetType === 'PLAYER' && a.refId ? playerName(a.refId)
    : a.assetType === 'PICK' && a.refId ? pickLabel(a.refId)
    : a.assetType === 'CASH' && a.amount !== null ? `${money(a.amount)} cash` : (a.refId ?? a.assetType.toLowerCase());

  return <section className="panel" aria-labelledby="transaction-history">
    <div className="panel-heading"><h2 id="transaction-history">Transaction history</h2><p>All teams · newest first</p></div>
    {!history.ledger.length ? <div className="lottery-copy"><p>No transactions recorded in this save.</p></div> : <TableScroll><table>
      <caption className="sr-only">Transactions, newest first; one accounting row per team is combined into each transaction</caption>
      <thead><tr><th scope="col">Date</th><th scope="col">Type</th><th scope="col">Teams</th><th scope="col">What moved</th><th scope="col" className="numeric">Payroll change</th><th scope="col">Hard cap</th></tr></thead>
      <tbody>{[...groups.entries()].map(([id, rows]) => {
        const first = rows[0]!;
        const teams = [...new Set(rows.flatMap((r) => r.teamIds.length ? r.teamIds : r.teamId ? [r.teamId] : []))];
        const moved = assetsOf(first.tradeId);
        const capped = rows.filter((r) => r.hardCapTriggered && r.teamId);
        return <tr key={id}>
          <th scope="row" className="whitespace-nowrap font-normal"><time dateTime={first.date}>{first.date}</time></th>
          <td className="whitespace-nowrap">{typeLabel(first.type)}</td>
          <td><span className="flex items-center gap-1.5 whitespace-nowrap">{teams.map((t, i) => <span key={t} className="flex items-center gap-1.5">
            {i > 0 && <span aria-hidden="true" className="text-muted">⇄</span>}<TeamLogo id={t} size={20} /><span className="text-xs text-soft">{t}</span></span>)}</span></td>
          <td>{moved.length
            ? <ul className="m-0 list-none space-y-0.5 p-0">{teams.map((t) => {
                const got = moved.filter((a) => a.toTeamId === t);
                return got.length ? <li key={t} className="text-sm"><span className="text-muted">{t} receives </span>{got.map((a, i) => <span key={a.id}>{i > 0 && ', '}
                  {a.assetType === 'PLAYER' && a.refId ? <Link href={playerPath(a.refId)}>{assetText(a)}</Link> : assetText(a)}</span>)}</li> : null;
              })}</ul>
            : <span className="text-sm">{[...first.playerIds.map(playerName), ...first.pickIds.map(pickLabel)].join(', ') || '—'}</span>}</td>
          <td className="numeric"><span className="flex flex-col items-end gap-0.5 whitespace-nowrap text-sm">{rows.filter((r) => r.teamId).map((r) => <span key={r.id}>
            <span className="text-muted">{r.teamId} </span><span className={r.salaryDelta > 0 ? 'text-ochre' : r.salaryDelta < 0 ? 'text-sage' : ''}>{signedMoney(r.salaryDelta)}</span>
            {r.cashDelta !== 0 && <span className="text-muted"> · cash <Money value={r.cashDelta} /></span>}</span>)}</span></td>
          <td className="text-sm">{capped.length ? capped.map((r) => <span key={r.id} className="block whitespace-nowrap">{r.teamId}: {HARD_CAP[r.hardCapTriggered!] ?? typeLabel(r.hardCapTriggered!)}</span>) : <span className="text-muted">—</span>}</td>
        </tr>;
      })}</tbody>
    </table></TableScroll>}

  </section>;
}
