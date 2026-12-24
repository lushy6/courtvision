import type { TradePreview, TradeProposalDto } from '@nba/server/api';
import { cbaBlockerHelp } from '../../lib/cba-blocker-help';
import { readableDetail, reasonHeadline } from '../../lib/trade-text';
import { Money, TableScroll } from '../ui';

type PickAssignment = NonNullable<TradePreview['pickAssignments']>[number];
type Leg = TradeProposalDto['assets'][number];

/**
 * Task 2E: one server-derived conditional-claim assignment. Every value comes from the preview's
 * `pickAssignments` summary (saved rows and source evidence); nothing here is computed or assumed.
 */
export function PickAssignmentReview({ assignment: a }: { assignment: PickAssignment }) {
  const [protectedFrom, protectedTo] = a.outcomes.protectedSlots;
  const [conveysFrom, conveysTo] = a.outcomes.conveysSlots;
  return <li className="trade-claim">
    <p><strong>Conditional claim assignment</strong>: {a.from} transfers its entire {a.draftYear} first-round entitlement on the {a.debtorTeamId} pick to {a.to}. It is not a guaranteed first-round pick.</p>
    <p>Condition (unchanged by this trade): top-{a.condition.n} protected, fallback {a.fallback}.</p>
    <ul>
      <li>Pick lands {protectedFrom}–{protectedTo}: {a.outcomes.retainedBy} keeps it and the entitlement is extinguished; nothing is owed later.</li>
      <li>Pick lands {conveysFrom}–{conveysTo}: it conveys to {a.outcomes.conveysTo}.</li>
    </ul>
    <p className="muted">Assignment receipt recorded on commit: source record {a.sourceRecordId}, assignment sequence {a.sequence}, terms {a.termsDigest.slice(0, 12)}…, source {a.sourceDigest.slice(0, 12)}…. Commit re-checks the source, creditor and receipt chain.</p>
  </li>;
}

/**
 * Offers the claim mode only for picks the server preview lists in `claimAssignable` and that are
 * still sent outright. Choosing it changes the leg's mode only; the server re-inspects the terms.
 */
export function ClaimModeOffer({ preview, assets, onAssign }: { preview: TradePreview; assets: readonly Leg[]; onAssign: (pickId: string) => void }) {
  const eligible = (preview.claimAssignable ?? []).filter(id => assets.some(a => a.kind === 'PICK' && a.pickId === id && !a.assignment));
  if (!eligible.length) return null;
  return <section className="panel" aria-labelledby="claim-mode"><div className="lottery-copy">
    <h2 id="claim-mode">Conditional claim available</h2>
    <p>The server found that these protected firsts cannot move outright but can be transferred whole as an existing conditional claim. The protection and fallback stay exactly as recorded; validate again to see both outcomes.</p>
    <ul>{eligible.map(id => <li key={id}><button type="button" onClick={() => onAssign(id)}>Transfer {id} as the entire conditional claim</button></li>)}</ul>
  </div></section>;
}

export function TradeReview({ preview }: { preview: TradePreview }) {
  const reasons = [...preview.validation.violations, ...preview.blockers];
  return <section className="panel" aria-labelledby="trade-review">
    <div className="panel-heading"><h2 id="trade-review">2. Server validation</h2><span className={`badge ${preview.committable ? 'positive' : 'danger'}`}>{preview.committable ? 'Ready to commit' : 'Cannot commit'}</span></div>
    <div className="lottery-copy">
      <p>Snapshot: <time dateTime={preview.date}>{preview.date}</time> · cap season {preview.season}. Validation is read-only. Commit rechecks the current save.</p>
      {reasons.length > 0 && <ul>{reasons.map((r, i) => {
        const headline = reasonHeadline(r, id => id);
        const detail = readableDetail(r.detail);
        const remedy = cbaBlockerHelp(r);
        return <li key={i}><strong>{headline}</strong>{detail !== headline && <p>{detail}</p>}{remedy && <p>{remedy}</p>}<small className="muted">{r.code}</small></li>;
      })}</ul>}
      {preview.pickAssignments && preview.pickAssignments.length > 0 && <div>
        <h3>Conditional pick claims</h3>
        <ul>{preview.pickAssignments.map(a => <PickAssignmentReview key={a.pickId} assignment={a} />)}</ul>
      </div>}
      {preview.acceptance && <div>
        <h3>Counterparty valuation (provisional)</h3>
        <p>Direction: {preview.acceptance.direction}. Decision: {preview.acceptance.accepted ? 'Accept' : 'Reject'}. Currency: surplus dollars.</p>
        {preview.acceptance.reasons && <ul>{preview.acceptance.reasons.map(r => <li key={r.code}><strong>{r.code}</strong>: {r.detail}</li>)}</ul>}
        <p>Cap-budget proxy version 1: <Money value={preview.acceptance.economy.dollarsPerWar} /> per WAR, using cap <Money value={preview.acceptance.economy.cap} /> and replacement minimum salary <Money value={preview.acceptance.economy.minimumSalary} />. Remaining contract years are projected with a game aging curve and discounted {preview.acceptance.economy.discountPerYear !== undefined ? `${Math.round((1 - preview.acceptance.economy.discountPerYear) * 100)}%` : ''} per season (game approximation).</p>
        <p>Gross production: largest incoming/outgoing {preview.acceptance.quality.largestIncomingWar.toFixed(2)} / {preview.acceptance.quality.largestOutgoingWar.toFixed(2)} WAR; total incoming/outgoing {preview.acceptance.quality.incomingWar.toFixed(2)} / {preview.acceptance.quality.outgoingWar.toFixed(2)} WAR.</p>
        <p>Decision checks: {Object.entries(preview.acceptance.checks).map(([name, passes]) => `${name}: ${passes ? 'pass' : 'fail'}`).join('; ')}.</p>
        <p>Utility <Money value={preview.acceptance.utility} />; required edge <Money value={preview.acceptance.minimumEdge} />. Incoming <Money value={preview.acceptance.incomingValue} />, outgoing <Money value={preview.acceptance.outgoingValue} />, roster needs <Money value={preview.acceptance.needDelta} />, cash <Money value={preview.acceptance.cashDelta} />.</p>
        <ul>{preview.acceptance.components.map(c => <li key={`${c.side}-${c.id}`}>{c.side} {c.id}: projected WAR {c.projectedWar.toFixed(2)}, production <Money value={c.productionDollars} />, contract cost <Money value={c.salaryDollars} />, surplus <Money value={c.surplusDollars} />.</li>)}</ul>
      </div>}
      <p>{preview.committable ? 'Projected effects if committed:' : 'Diagnostic projections only; no effects are authorized while blocked.'}</p>
    </div>
    <TableScroll><table><caption className="sr-only">Server salary matching and accounting projection</caption>
      <thead><tr>{['Team', 'Salary before', 'Outgoing', 'Incoming', 'Salary after', 'Path / cap status', 'Hard cap after', 'TPE used / created'].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
      <tbody>{Object.entries(preview.validation.teams).map(([id, t]) => <tr key={id}><th scope="row">{id}</th><td><Money value={t.preSalary} /></td><td><Money value={t.outgoing} /></td><td><Money value={t.incoming} /></td><td><Money value={t.postSalary} /></td><td>{t.path} / {t.statusAfter}{t.aggregated ? ' · aggregated' : ''}</td><td>{t.hardCapAfter}</td><td>{t.usedTpeId ?? 'None'} / <Money value={t.tpeCreated} /></td></tr>)}</tbody>
    </table></TableScroll>
  </section>;
}
