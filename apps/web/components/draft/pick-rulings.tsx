'use client';

import type { PickRulingViewDto, TeamSummaryDto, UserPickRulingInput } from '@nba/server/api';
import { useState, useTransition } from 'react';
import { applyPickRulingAction } from '../../lib/actions';
import { displayText } from '../../lib/format';
import { PillLink } from '../page-links';

type Award = UserPickRulingInput['awards'][number];
const blankAward = (): Award => ({ pickId: '', expectedOwnerId: '', toTeamId: '' });

export function PickRulings({ view, actorTeamId, teams }: {
  view: PickRulingViewDto; actorTeamId: string | null; teams: TeamSummaryDto[];
}) {
  const [awards, setAwards] = useState<Record<string, string>>({});
  const [future, setFuture] = useState<Award[]>([]);
  const [obligations, setObligations] = useState<'' | UserPickRulingInput['remainingObligations']>('');
  const [id, setId] = useState('');
  const [rationale, setRationale] = useState('');
  const [review, setReview] = useState<UserPickRulingInput | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  const teamName = (id: string) => teams.find((t) => t.id === id)?.name ?? id;
  const complete = view.canRule && !!actorTeamId && /^[a-zA-Z0-9_-]{1,80}$/.test(id) && !!rationale.trim()
    && view.pending.every((p) => !!awards[p.pickId]) && obligations !== ''
    && (obligations === 'NONE' ? future.length === 0 : future.length > 0 && future.every((a) => a.pickId.trim() && a.expectedOwnerId && a.toTeamId));
  const selectTeams = (value: string, label: string, onChange: (value: string) => void) => <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} required>
    <option value="">Choose a team</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.city} {t.name} ({t.id})</option>)}
  </select>;

  return <>
    <section className="panel" aria-labelledby="ruling-evidence"><div className="panel-heading"><h2 id="ruling-evidence">Source evidence</h2>
      <span className={`badge ${view.ruling ? 'positive' : 'warning'}`}>{view.ruling ? 'Ruling recorded' : 'User decision required'}</span></div>
      <div className="lottery-copy"><p>A manual pick ruling records your interpretation of unresolved conditions. It does not certify a published League outcome. Awards and fallback obligations have no automatic choices.</p>
        <p>Submitting consumes every pending claim and locks this ruling. Review all transfers before committing.</p>
        {view.evidence.length ? <details><summary>Read original conditions ({view.evidence.length})</summary>
          {view.evidence.map((e, i) => <article className="ruling-source" key={i}>
            <p><strong>{e.draftYear} · Round {e.round} · {e.originalOwnerId} · {e.kind.toLowerCase()}</strong></p>
            <p>{displayText(e.conditionText)}</p><p className="muted">Source: {displayText(e.source)}</p>
          </article>)}
        </details> : <p className="muted">No unresolved source conditions are available.</p>}
      </div>
    </section>
    {view.ruling ? <section className="panel"><div className="panel-heading"><h2>Committed ruling · {view.ruling.id}</h2><span className="badge positive">Locked</span></div>
      <div className="lottery-copy"><p>{view.ruling.rationale}</p><p>Remaining obligations: {view.ruling.remainingObligations}</p>
        <ul>{[...view.ruling.awards, ...view.ruling.futureTransfers].map((a) => <li key={a.pickId}>{a.pickId}: {teamName(a.expectedOwnerId)} to {teamName(a.toTeamId)}</li>)}</ul>
        <PillLink href="/draft/room">Back to draft room</PillLink></div></section>
      : !view.canRule ? <section className="panel"><div className="lottery-copy"><p role="status">{displayText(view.reason ?? 'Rulings are unavailable right now.')}</p></div></section>
      : review ? <section className="panel" aria-labelledby="ruling-review"><div className="panel-heading"><h2 id="ruling-review">Review ruling</h2></div>
        <div className="lottery-copy"><p><strong>{review.id}</strong> · USER_RULING · {view.season + 1}</p><p>{review.rationale}</p>
          <ul>{[...review.awards, ...review.futureTransfers].map((a) => <li key={a.pickId}>{a.pickId}: {teamName(a.expectedOwnerId)} to <strong>{teamName(a.toTeamId)}</strong></li>)}</ul>
          <p>Remaining obligations: {review.remainingObligations === 'NONE' ? 'No remaining obligations; other ambiguous claims are extinguished.' : 'Only the explicit fallback transfers listed above remain.'}</p>
          <label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I reviewed every award and obligation and understand this ruling is immutable.</label>
          <p role="status">{message}</p><div className="plan-actions">
            <button disabled={pending} onClick={() => { setReview(null); setConfirmed(false); }}>Edit choices</button>
            <button disabled={pending || !confirmed} onClick={() => start(async () => {
              try { const result = await applyPickRulingAction(review); setMessage('error' in result ? result.error : 'Ruling committed.'); }
              catch { setMessage('The ruling could not be submitted. Reload the evidence before retrying.'); }
            })}>{pending ? 'Submitting…' : 'Submit immutable ruling'}</button>
          </div></div>
      </section> : <form className="panel" aria-label="Pick ruling choices" onSubmit={(e) => {
        e.preventDefault(); if (!complete || !actorTeamId || !obligations) return;
        setReview({ id, kind: 'USER_RULING', season: view.season, actorTeamId, expectedState: view.expectedState, rationale: rationale.trim(),
          remainingObligations: obligations, awards: view.pending.map((p) => ({ pickId: p.pickId, expectedOwnerId: p.ownerId, toTeamId: awards[p.pickId]! })), futureTransfers: future });
      }}>
        <div className="panel-heading"><h2>Choose every award</h2><p>{view.pending.length} unresolved picks</p></div>
        <div className="table-scroll"><table><caption className="sr-only">Explicit recipients for unresolved draft picks</caption>
          <thead><tr><th>Pick</th><th>Recorded holder &amp; reason</th><th>Your recipient</th></tr></thead>
          <tbody>{view.pending.map((p) => <tr key={p.pickId}><th scope="row">{p.pickId}</th><td><strong>{teamName(p.ownerId)}</strong><p className="pick-rights-note">{displayText(p.reason)}</p></td>
            <td>{selectTeams(awards[p.pickId] ?? '', `Recipient for ${p.pickId}`, (value) => setAwards({ ...awards, [p.pickId]: value }))}</td></tr>)}</tbody>
        </table></div>
        <div className="lottery-copy ruling-fields">
          <label>Ruling reference<input value={id} maxLength={80} pattern="[a-zA-Z0-9_-]{1,80}" required onChange={(e) => setId(e.target.value)} placeholder="Your reference" /></label>
          <label>Rationale<textarea value={rationale} maxLength={4000} required rows={4} onChange={(e) => setRationale(e.target.value)} /></label>
          <label>Remaining obligations<select aria-label="Remaining obligations" value={obligations} required onChange={(e) => { setObligations(e.target.value as typeof obligations); setFuture([]); }}>
            <option value="">Choose an obligation disposition</option><option value="NONE">No remaining obligations — extinguish other ambiguous claims</option>
            <option value="LISTED_TRANSFERS_ONLY">Only explicitly listed fallback transfers</option></select></label>
          {obligations === 'LISTED_TRANSFERS_ONLY' && <fieldset><legend>Explicit fallback transfers</legend>
            <p>Enter an unconsumed fallback asset and its recorded holder. The server rechecks dependent rights and ownership.</p>
            {future.map((a, i) => <div className="ruling-fallback" key={i}>
              <label>Fallback pick ID<input value={a.pickId} required maxLength={80} onChange={(e) => setFuture(future.map((v, j) => j === i ? { ...v, pickId: e.target.value } : v))} /></label>
              <label>Recorded holder{selectTeams(a.expectedOwnerId, `Fallback ${i + 1} recorded holder`, (value) => setFuture(future.map((v, j) => j === i ? { ...v, expectedOwnerId: value } : v)))}</label>
              <label>Recipient{selectTeams(a.toTeamId, `Fallback ${i + 1} recipient`, (value) => setFuture(future.map((v, j) => j === i ? { ...v, toTeamId: value } : v)))}</label>
              <button type="button" onClick={() => setFuture(future.filter((_, j) => j !== i))}>Remove fallback {i + 1}</button>
            </div>)}
            <button type="button" disabled={future.length >= 60} onClick={() => setFuture([...future, blankAward()])}>Add fallback transfer</button>
          </fieldset>}
          {!complete && <p role="status" className="muted">Choose every recipient, enter a reference and rationale, and explicitly resolve remaining obligations to review.</p>}
          <div><button type="submit" disabled={!complete}>Review ruling</button></div>
        </div>
      </form>}
  </>;
}
