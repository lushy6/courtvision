import type { CapSheetDto, ExtensionDeskDto } from '@nba/server/api';
import { ExtensionEntry } from '../../../../components/extension-entry';
import { PlayerPhoto } from '../../../../components/media';
import Link from 'next/link';
import { TeamHeader } from '../../../../components/team-header';
import { Money, Panel, Status, TableScroll } from '../../../../components/ui';
import { api, tryApi, playerPath, type EntityPageProps } from '../../../../lib/api';
import { guaranteeLabel, optionLabel } from '../../../../lib/contracts';
import { label, season } from '../../../../lib/format';
import { contractTypeLabel } from '../../../../lib/labels';

function Distance({ value }: { value: number }) {
  return <span className={value < 0 ? 'danger' : value > 0 ? 'positive' : 'warning'}>
    <Money value={Math.abs(value)} /> <small>{value < 0 ? 'over' : value > 0 ? 'below' : 'at line'}</small>
  </span>;
}

const exceptionNames: Record<string, string> = {
  NT_MLE: 'Non-taxpayer MLE', TP_MLE: 'Taxpayer MLE', ROOM_MLE: 'Room MLE', BAE: 'Bi-annual exception', MINIMUM: 'Minimum salary exception',
};

export default async function CapSheetPage({ params }: EntityPageProps) {
  const { id } = await params;
  const sheet = await api<CapSheetDto>(`/teams/${encodeURIComponent(id)}/cap-sheet`);
  const extensionDesk = await tryApi<ExtensionDeskDto>('/extensions');
  const { summary, seasons } = sheet;
  const deadRows = new Map<string, { name: string; stretched: boolean; hits: Record<number, number> }>();
  for (const d of sheet.deadMoney) {
    const key = `${d.playerId}:${d.stretched}`;
    const row = deadRows.get(key) ?? { name: d.name, stretched: d.stretched, hits: {} };
    row.hits[d.season] = (row.hits[d.season] ?? 0) + d.amount;
    deadRows.set(key, row);
  }
  const owned = extensionDesk !== null && extensionDesk.teamId === sheet.team.id;
  return <>
    <TeamHeader team={sheet.team} active="Cap sheet" />
    <Panel title="Five-season cap sheet" note="Contracted cap hits · Options included at full value">
      <TableScroll><table className="cap-grid">
        <caption className="sr-only">{sheet.team.city} {sheet.team.name} cap commitments by season</caption>
        <thead><tr><th scope="col">Player / contract</th>{seasons.map((s) => <th scope="col" className="numeric" key={s}>{season(s)}</th>)}{owned && <th scope="col" className="ext-cell"><span className="sr-only">Extension</span></th>}</tr></thead>
        <tbody>{sheet.rows.map((row) => <tr key={row.playerId} className={row.contractType === 'TWO_WAY' ? 'two-way-row' : ''}>
          <th scope="row"><span className="flex items-center gap-3"><PlayerPhoto id={row.playerId} name={row.name} teamId={sheet.team.id} size={36} /><span className="min-w-0"><Link href={playerPath(row.playerId)}>{row.name}</Link><span className="cell-detail">{contractTypeLabel(row.contractType, row.contractMechanism)}{row.contractType === 'TWO_WAY' && ' · Excluded from totals'}</span></span></span></th>
          {seasons.map((s) => {
            const hit = row.hits[s];
            const option = optionLabel(row.options[s]);
            const guarantee = guaranteeLabel(row.guarantees[s]);
            return <td className="numeric" key={s}><span className="cap-cell">{hit === undefined ? <span className="cap-amt muted">—</span> : <span className="cap-amt"><Money value={hit} /></span>}<span className="cap-markers">{hit !== undefined && <>{option !== '—' && <abbr title={row.options[s] === 'PLAYER' ? 'Player option' : row.options[s] === 'ETO' ? 'Early termination option' : 'Team option'}>{option}</abbr>}
              {guarantee && <abbr className="warning" title={guarantee === 'NG' ? 'Non-guaranteed' : 'Partially guaranteed'}>{guarantee}</abbr>}</>}</span></span></td>;
          })}
          {owned && <td className="ext-cell"><ExtensionEntry desk={extensionDesk} playerId={row.playerId} owned /></td>}
        </tr>)}</tbody>
        {deadRows.size > 0 && <tbody>
          <tr className="group-row"><th scope="rowgroup" colSpan={seasons.length + 1 + (owned ? 1 : 0)}>Dead money</th></tr>
          {[...deadRows].map(([key, row]) => <tr key={key}>
            <th scope="row">{row.name}<span className="cell-detail">{row.stretched ? 'Stretched dead money' : 'Dead money'}</span></th>
            {seasons.map((s) => <td className="numeric" key={s}><span className="cap-cell"><span className={`cap-amt${row.hits[s] === undefined ? ' muted' : ''}`}>{row.hits[s] === undefined ? '—' : <Money value={row.hits[s]} />}</span><span className="cap-markers" /></span></td>)}{owned && <td />}
          </tr>)}
        </tbody>}
        <tfoot><tr><th scope="row">Total team salary</th>{seasons.map((s) => <td className="numeric" key={s}><span className="cap-cell"><span className="cap-amt"><Money value={sheet.totals[s] ?? 0} /></span><span className="cap-markers" /></span></td>)}{owned && <td />}</tr></tfoot>
      </table></TableScroll>
      <p className="panel-note">PO: player option · TO: team option · ETO: early termination option · NG: non-guaranteed · PG: partially guaranteed. Two-way salaries are excluded from totals.{deadRows.size === 0 && ' No dead money on the books.'}</p>
    </Panel>
    <div className="cap-summary-grid">
      <Panel title="Current-season position">
        <dl className="summary-list">
          <div><dt>Cap status</dt><dd><Status value={summary.status} /></dd></div>
          <div><dt>Team salary</dt><dd><Money value={summary.salary} /></dd></div>
          <div><dt>Cap room</dt><dd className={summary.capRoom > 0 ? 'positive' : 'muted'}><Money value={summary.capRoom} /></dd></div>
          <div><dt>Luxury tax line</dt><dd><Distance value={summary.toTax} /></dd></div>
          <div><dt>First apron</dt><dd><Distance value={summary.toApron1} /></dd></div>
          <div><dt>Second apron</dt><dd><Distance value={summary.toApron2} /></dd></div>
          <div><dt>Floor shortfall</dt><dd><Money value={summary.floorShortfall} /></dd></div>
          <div><dt>Luxury tax estimate</dt><dd className={summary.luxuryTax > 0 ? 'warning' : ''}><Money value={summary.luxuryTax} /></dd></div>
        </dl>
        <p className="panel-note">Tax estimate assumes non-repeater status.</p>
      </Panel>
      <Panel title="Available signing exceptions" note="At current team salary">
        <TableScroll><table>
          <caption className="sr-only">Available exceptions and usable amounts</caption>
          <thead><tr><th scope="col">Exception</th><th scope="col" className="numeric">Full amount</th><th scope="col" className="numeric">Usable now</th></tr></thead>
          <tbody>{sheet.exceptions.map((e) => <tr key={e.type}><th scope="row">{exceptionNames[e.type] ?? label(e.type)}</th><td className="numeric"><Money value={e.amount} /></td><td className="numeric positive"><Money value={e.usableAmount} /></td></tr>)}</tbody>
        </table></TableScroll>
        {sheet.exceptions.length === 0 && <p className="panel-note">No signing exceptions available.</p>}
        <p className="panel-note">Minimum salary depends on years of service. Amounts show salary-based eligibility; prior exception usage is not yet tracked.</p>
      </Panel>
    </div>
  </>;
}
