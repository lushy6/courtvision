import type { TwoWayConversionViewDto } from '@nba/server/api';
import { Panel } from './ui';
import { TwoWayConversionRow } from './two-way-conversion-row';

/** Plan 1B: convert a two-way player on his current terms, or negotiate a new standard contract. */
export function TwoWayConversionPanel({ data }: { data: TwoWayConversionViewDto }) {
  if (data.contracts.length === 0 && data.recent.length === 0) return null;
  return <section id="two-way" aria-labelledby="two-way-title" className="scroll-mt-4">
    <Panel title="Two-way conversions" note="Players respond to negotiated offers the next day.">
      <h3 id="two-way-title" className="sr-only">Two-way conversions</h3>
      {data.contracts.length === 0 ? <p className="panel-note">No two-way contracts on the roster.</p>
        : <ul className="divide-y divide-line">{data.contracts.map((c) => <li key={c.contractId} className="px-4 py-4 sm:px-5"><TwoWayConversionRow c={c} mechanisms={data.mechanisms} /></li>)}</ul>}
      {data.recent.length > 0 && <div className="border-t border-line p-4 sm:px-5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted">Recent answers</h4>
        <ul className="mt-1 space-y-1 text-sm">{data.recent.map((o) => <li key={o.id}>
          {o.name} <span className="text-muted">· {o.status.toLowerCase()} · {o.decidedDate}</span>
          {o.explanation && <span className="block text-xs text-muted">{o.explanation}</span>}
        </li>)}</ul>
      </div>}
    </Panel>
  </section>;
}
