import type { TradePreview } from '@nba/server/api';
import { money, label } from '../../lib/format';
import { capStatus } from '../../lib/trade-text';
import { TeamLogo } from '../media';
import { TradeReview } from './review';

const HARD_CAP: Record<string, string> = { NONE: 'None', APRON1: '1st apron', APRON2: '2nd apron' };
const PATH: Record<string, string> = { MATCHING: 'Salary matching', ROOM: 'Cap room', CAP_ROOM: 'Cap room', TPE: 'Trade exception', EXCEPTION: 'Trade exception' };
const DIRECTION: Record<string, string> = { REBUILD: 'Rebuilding', BALANCED: 'Balanced', CONTEND: 'Contending' };
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${money(Math.abs(n))}`;
const tone = (n: number) => (n > 0 ? 'text-sage' : n < 0 ? 'text-brick' : 'text-soft');

/**
 * Readable front-office breakdown: each team's cap sheet after the deal and, for two-team deals, how the
 * other front office values every piece. The raw server output stays one more click away.
 */
export function TradeAnalysis({ preview, nameOf, assetName }: {
  preview: TradePreview; nameOf: (teamId: string) => string; assetName: (assetId: string) => string;
}) {
  const a = preview.acceptance;
  const teams = Object.entries(preview.validation.teams);
  const th = 'px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-muted';
  const td = 'whitespace-nowrap px-3 py-2 text-sm';
  return <div className="space-y-5">
    <section>
      <h3 className="mb-2 text-sm font-semibold normal-case tracking-normal text-fg">Cap sheets after the trade</h3>
      <div className="overflow-x-auto rounded-[var(--radius-control)] border border-line">
        <table className="w-full border-collapse">
          <thead><tr className="border-b border-line">
            <th scope="col" className={th}>Team</th><th scope="col" className={`${th} text-right`}>Payroll</th>
            <th scope="col" className={`${th} text-right`}>Sends</th><th scope="col" className={`${th} text-right`}>Receives</th>
            <th scope="col" className={th}>Status after</th><th scope="col" className={th}>How it fits</th>
            <th scope="col" className={th}>Hard cap</th><th scope="col" className={`${th} text-right`}>New trade exception</th>
          </tr></thead>
          <tbody>{teams.map(([id, t]) => {
            const s = capStatus(t.statusAfter);
            return <tr key={id} className="border-b border-line last:border-0">
              <th scope="row" className={`${td} text-left font-semibold`}><span className="flex items-center gap-2"><TeamLogo id={id} size={20} />{nameOf(id)}</span></th>
              <td className={`${td} text-right font-mono tabular-nums`}>{money(t.preSalary)} to <span className="text-fg">{money(t.postSalary)}</span></td>
              <td className={`${td} text-right font-mono tabular-nums`}>{money(t.outgoing)}</td>
              <td className={`${td} text-right font-mono tabular-nums`}>{money(t.incoming)}</td>
              <td className={`${td} ${s.tone === 'bad' ? 'text-brick' : s.tone === 'warn' ? 'text-ochre' : s.tone === 'good' ? 'text-sage' : 'text-soft'}`}>{s.label}</td>
              <td className={`${td} text-soft`}>{PATH[t.path] ?? label(t.path)}</td>
              <td className={`${td} text-soft`}>{HARD_CAP[t.hardCapAfter] ?? label(t.hardCapAfter)}</td>
              <td className={`${td} text-right font-mono tabular-nums text-soft`}>{t.tpeCreated ? money(t.tpeCreated) : '—'}</td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </section>

    {a && <section>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="m-0 text-sm font-semibold normal-case tracking-normal text-fg">How {nameOf(a.teamId)} value it</h3>
        <p className="m-0 text-xs text-muted">{DIRECTION[a.direction] ?? a.direction} front office · needs at least {money(a.minimumEdge)} of value to say yes</p>
      </div>
      <div className="overflow-x-auto rounded-[var(--radius-control)] border border-line">
        <table className="w-full border-collapse">
          <thead><tr className="border-b border-line">
            <th scope="col" className={th}>Player or pick</th><th scope="col" className={th}>For {nameOf(a.teamId)}</th>
            <th scope="col" className={`${th} text-right`}>Projected wins added</th><th scope="col" className={`${th} text-right`}>On-court value</th>
            <th scope="col" className={`${th} text-right`}>Contract cost</th><th scope="col" className={`${th} text-right`}>Effect on them</th>
          </tr></thead>
          <tbody>{a.components.map((c) => <tr key={`${c.side}-${c.id}`} className="border-b border-line last:border-0">
            <th scope="row" className={`${td} text-left font-normal text-fg`}>{assetName(c.id)}</th>
            <td className={`${td} ${c.side === 'IN' ? 'text-sage' : 'text-brick'}`}>{c.side === 'IN' ? 'Receives' : 'Gives up'}</td>
            <td className={`${td} text-right font-mono tabular-nums`}>{c.projectedWar.toFixed(1)}</td>
            <td className={`${td} text-right font-mono tabular-nums`}>{money(c.productionDollars)}</td>
            <td className={`${td} text-right font-mono tabular-nums`}>{money(c.salaryDollars)}</td>
            <td className={`${td} text-right font-mono tabular-nums ${tone(c.side === 'OUT' ? -c.surplusDollars : c.surplusDollars)}`}>{signed(c.side === 'OUT' ? -c.surplusDollars : c.surplusDollars)}</td>
          </tr>)}</tbody>
          <tfoot><tr className="border-t border-line-strong bg-transparent [&>*]:bg-transparent">
            <th scope="row" colSpan={5} className={`${td} text-right font-semibold text-soft`}>Overall for {nameOf(a.teamId)}</th>
            <td className={`${td} text-right font-mono font-semibold tabular-nums ${a.accepted ? 'text-sage' : 'text-brick'}`}>{signed(a.utility)}</td>
          </tr></tfoot>
        </table>
      </div>
      <p className="mt-2 text-xs text-muted">Values cover every remaining contract year, with aging and a 12% yearly discount. On-court value uses {money(a.economy.dollarsPerWar)} per projected win. These are game estimates.</p>
    </section>}

    <details className="text-sm">
      <summary className="cursor-pointer text-xs text-muted hover:text-soft">Technical details (raw server output)</summary>
      <div className="mt-3"><TradeReview preview={preview} /></div>
    </details>
  </div>;
}
