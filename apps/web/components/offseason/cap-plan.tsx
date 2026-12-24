'use client';
import type { CapPlanDto, CapPlanInput, CapPlanResultDto } from '@nba/server/api';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { calculateCapPlanAction } from '../../lib/cap-plan-actions';
import { money } from '../../lib/format';

type Books = CapPlanDto['books'];
const rows = [
  ['Committed standard salary', 'committedSalary'], ['Cap holds', 'holdsTotal'], ['Dead money', 'deadMoney'],
  ['Incomplete-roster charge', 'incompleteRosterCharge'], ['Team salary', 'salary'], ['Cap room', 'capRoom'], ['Over cap', 'overCap'],
] as const;
const mleName = { NT_MLE: 'Non-taxpayer MLE', TP_MLE: 'Taxpayer MLE', ROOM_MLE: 'Room MLE' } as const;

export function CapPlan({ initial }: { initial: CapPlanDto }) {
  const [renounced, setRenounced] = useState<string[]>([]);
  const [options, setOptions] = useState<Record<string, string>>({});
  const [second, setSecond] = useState('');
  const [years, setYears] = useState<3 | 4>(3);
  const [mleEnabled, setMleEnabled] = useState(false);
  const [mechanism, setMechanism] = useState<NonNullable<CapPlanInput['mle']>['mechanism']>('NT_MLE');
  const [freeAgent, setFreeAgent] = useState('');
  const [salary, setSalary] = useState(String(initial.books.exceptions.find(e => e.mechanism === 'NT_MLE')?.remaining ?? 0));
  const [result, setResult] = useState<CapPlanResultDto | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const invalidate = () => { setResult(null); setError(''); };
  const key = (r: CapPlanDto['renounce'][number]) => `${r.kind}:${r.playerId}`;
  async function calculate() {
    if (busy.current) return;
    invalidate();
    if (mleEnabled && (!freeAgent || !Number.isSafeInteger(Number(salary)) || Number(salary) < 1)) { setError('Choose a free agent and a positive whole-dollar salary for the MLE scenario.'); return; }
    const input: CapPlanInput = {
      renounce: initial.renounce.filter(r => renounced.includes(key(r))).map(({ playerId, kind }) => ({ playerId, kind })),
      options: initial.options.filter(o => options[o.contractYearId] && options[o.contractYearId] !== 'KEEP').map(o => ({ contractYearId: o.contractYearId, exercise: options[o.contractYearId] === 'EXERCISE' })),
      ...(second ? { secondRound: { playerId: second, years } } : {}),
      ...(mleEnabled ? { mle: { playerId: freeAgent, mechanism, firstYearSalary: Number(salary) } } : {}),
    };
    busy.current = true; setPending(true);
    try { const response = await calculateCapPlanAction(input); if ('error' in response) setError(response.error); else setResult(response.data); }
    catch { setError('The scenario could not be calculated. Your franchise is unchanged.'); }
    finally { busy.current = false; setPending(false); }
  }
  const after = result?.after;
  return <div className="space-y-5">
    <section className="panel"><div className="panel-heading"><h2>Preview only</h2><p>Your franchise is unchanged</p></div><div className="lottery-copy">
      <p>Compare cap-book scenarios before making real decisions. Players have not accepted any hypothetical signings; calendar, roster, owner, exception and apron checks still apply.</p>
      <p>{initial.source === 'PROJECTED' ? 'Projected' : 'Saved league'} {initial.season} financial inputs · snapshot {initial.date}.</p>
      {initial.date < `${initial.season}-07-01` && <p className="warning">July 1 expirations may add free-agent holds. Current-clock cap room is not a promise of spendable July room.</p>}
    </div></section>
    <fieldset disabled={pending} className="grid gap-4 lg:grid-cols-2">
      <section className="panel"><div className="panel-heading"><h2>Renounce holds or draft rights</h2></div><div className="space-y-3 p-4">
        <p className="text-sm text-muted">Scenario only. Renouncing a free-agent hold forfeits Bird rights; renouncing draft rights releases the player as a UFA.</p>
        {initial.renounce.map(r => <label key={key(r)} className="flex items-start gap-3"><input type="checkbox" checked={renounced.includes(key(r))} onChange={e => { invalidate(); setRenounced(e.target.checked ? [...renounced, key(r)] : renounced.filter(x => x !== key(r))); }} /><span>{r.name}<span className="block text-xs text-muted">{r.kind === 'DRAFT_RIGHTS' ? 'Draft rights' : 'Free-agent hold'} · {r.capHold === null ? 'Hold unavailable' : money(r.capHold)}</span></span></label>)}
        {!initial.renounce.length && <p>No renounceable rights in this snapshot.</p>}
      </div></section>
      <section className="panel"><div className="panel-heading"><h2>Team options</h2></div><div className="space-y-3 p-4">{initial.options.map(o => <label key={o.contractYearId} className="block">{o.name} · {money(o.salary)}<span className="block text-xs text-muted">Decision deadline {o.deadline}</span><select value={options[o.contractYearId] ?? 'KEEP'} onChange={e => { invalidate(); setOptions({ ...options, [o.contractYearId]: e.target.value }); }}><option value="KEEP">No scenario change</option><option value="EXERCISE">Exercise</option><option value="DECLINE">Decline</option></select></label>)}{!initial.options.length && <p>No team options are currently actionable. Player-owned options remain the player’s decision.</p>}</div></section>
      <section className="panel"><div className="panel-heading"><h2>Second-round signing</h2></div><div className="space-y-3 p-4">
        <label className="block">Unsigned prospect<select value={second} onChange={e => { invalidate(); setSecond(e.target.value); }}><option value="">No signing</option>{initial.secondRound.map(r => <option key={r.playerId} value={r.playerId}>{r.name}</option>)}</select></label>
        <label className="block">Total term, including the final team option<select value={years} onChange={e => { invalidate(); setYears(e.target.value === '4' ? 4 : 3); }}><option value="3">3 years</option><option value="4">4 years</option></select></label>
        <p className="text-sm text-muted">Uses the second-round exception and its league-validated salary schedule.</p>
      </div></section>
      <section className="panel"><div className="panel-heading"><h2>Conditional MLE signing</h2></div><div className="space-y-3 p-4">
        <label className="flex gap-3"><input type="checkbox" checked={mleEnabled} onChange={e => { invalidate(); setMleEnabled(e.target.checked); }} />Include a one-year MLE scenario</label>
        <label className="block">Exception<select value={mechanism} onChange={e => { invalidate(); const next = e.target.value as typeof mechanism; setMechanism(next); setSalary(String(initial.books.exceptions.find(x => x.mechanism === next)?.remaining ?? 0)); }}>{initial.books.exceptions.map(e => <option key={e.mechanism} value={e.mechanism}>{mleName[e.mechanism]} · {money(e.remaining)} before signing checks</option>)}</select></label>
        <label className="block">Free agent<select value={freeAgent} onChange={e => { invalidate(); setFreeAgent(e.target.value); }}><option value="">Choose a player</option>{initial.freeAgents.map(f => <option key={f.playerId} value={f.playerId}>{f.name}</option>)}</select></label>
        <label className="block">First-year salary ($)<input type="number" min="1" max="200000000" step="1" value={salary} onChange={e => { invalidate(); setSalary(e.target.value); }} /></label>
        {!initial.marketOpen && <p className="text-sm text-muted">Free agency is closed at this clock. A signing scenario must pass the current signing-window checks.</p>}
      </div></section>
    </fieldset>
    <button type="button" className="primary-button" disabled={pending} onClick={() => void calculate()}>{pending ? 'Calculating…' : 'Calculate scenario'}</button>
    {error && <p role="alert" className="danger">{error}</p>}
    <section className="panel" aria-labelledby="cap-plan-results"><div className="panel-heading"><h2 id="cap-plan-results">Cap-book comparison</h2><p role="status">{after ? 'Scenario calculated; no decisions saved' : 'Current snapshot; choose changes and calculate'}</p></div>
      <div className="table-scroll"><table><caption className="sr-only">Current and scenario cap books</caption><thead><tr><th scope="col">Component</th><th scope="col">Current</th><th scope="col">Scenario</th></tr></thead><tbody>{rows.map(([label, field]) => <tr key={field}><th scope="row">{label}</th><td>{money(initial.books[field])}</td><td>{after ? money(after[field]) : '—'}</td></tr>)}<tr><th scope="row">Standard / two-way contracts</th><td>{initial.books.standardContracts} / {initial.books.twoWayContracts}</td><td>{after ? `${after.standardContracts} / ${after.twoWayContracts}` : '—'}</td></tr><tr><th scope="row">Hard-cap line</th><td>{initial.books.hardCapLine === null ? 'None' : money(initial.books.hardCapLine)}</td><td>{after ? after.hardCapLine === null ? 'None' : money(after.hardCapLine) : '—'}</td></tr></tbody></table></div>
      <div className="lottery-copy"><p>Cap {money(initial.financials.cap)} · tax threshold {money(initial.financials.tax)} · first apron {money(initial.financials.apron1)} · second apron {money(initial.financials.apron2)}</p>
        {result?.timingNote && <p className="warning">{result.timingNote}</p>}{result?.conditionalPlayerAcceptance && <p className="warning">{result.conditionalPlayerAcceptance}</p>}
        <details><summary>Cap holds in {after ? 'scenario' : 'current books'}</summary><ul>{(after ?? initial.books).holds.map(h => <li key={h.playerId}>{h.name}: {money(h.amount)}</li>)}</ul></details>
        <details><summary>Remaining exception amounts</summary><ul>{(after ?? initial.books).exceptions.map(e => <li key={e.mechanism}>{mleName[e.mechanism]}: {money(e.remaining)} before eligibility and apron checks</li>)}</ul></details>
        <p>When ready, make real decisions through <Link href="/offseason#your-options">team options</Link>, <Link href="/offseason#free-agency">free agency</Link> or the <Link href="/draft/room#rights-title">prospect reserve</Link>. Player acceptance is evaluated by the existing offer process.</p>
      </div>
    </section>
  </div>;
}
