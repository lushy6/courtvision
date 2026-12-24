'use client';

import type { FaOfferPreviewDto } from '@nba/server/api';
import { useEffect, useMemo, useRef, useState } from 'react';
import { fitOfferAction, makeOfferAction, previewOfferAction } from '../../lib/offseason-actions';
import { label as displayLabel, season } from '../../lib/format';
import { cbaBlockerHelp } from '../../lib/cba-blocker-help';
import { createSequencer, parseSalaryInput, RAISE_STEP_BP, SALARY_STEP, stepSalary, type FinanceLine } from '../../lib/negotiation';
import { FinancesPanel, InterestMeter, StepperRow, type FinanceColumn } from '../negotiation-editor';
import ne from '../negotiation-editor.module.css';
import { PromiseDisclosure, PromiseStepper, promiseTerms, type PromiseMinutes } from '../promise-row';

export const MECH_LABEL: Record<string, string> = {
  CAP_ROOM: 'Cap room', FULL_BIRD: 'Full Bird', EARLY_BIRD: 'Early Bird', NON_BIRD: 'Non-Bird', NT_MLE: 'Non-taxpayer MLE',
  TP_MLE: 'Taxpayer MLE', ROOM_MLE: 'Room MLE', BAE: 'Bi-annual exception', MINIMUM: 'Minimum', TWO_WAY_SLOT: 'Two-way',
};
const MIN_SALARY = 500_000, MAX_SALARY = 80_000_000;
const millions = (v: number) => `$${(v / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}M`;
const dollars = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
type Caps = FaOfferPreviewDto['capabilities']['byMechanism'][keyof FaOfferPreviewDto['capabilities']['byMechanism']];
const DEFAULT_CAPS: Caps = { minYears: 1, maxYears: 5, maxRaisePct: 0.08, salaryEditable: true };
const FIXED_CAPS: Record<string, Caps> = {
  MINIMUM: { minYears: 1, maxYears: 2, maxRaisePct: 0, salaryEditable: false },
  TWO_WAY_SLOT: { minYears: 1, maxYears: 1, maxRaisePct: 0, salaryEditable: false },
};

export interface FaOfferTarget { playerId: string; name: string; mechanism: string; estimate: number; minimumSalary?: number | null; atMarket?: boolean }

/** Free-agent offer on the shared negotiation editor. The server preview decides every term; nothing here is authority. */
export function FaOfferEditor({ target, mechanisms, onClose, onSent, teamName = 'Your front office' }: { target: FaOfferTarget; mechanisms: readonly string[]; onClose: () => void; onSent: (text: string) => void; teamName?: string }) {
  const seq = useRef(createSequencer());
  const caps = useRef<Partial<Record<string, Caps>>>({});
  const [mechanism, setMechanism] = useState(target.mechanism);
  const [years, setYears] = useState(target.mechanism in FIXED_CAPS ? 1 : 2);
  const startSalary = Math.max(target.minimumSalary ?? MIN_SALARY, target.atMarket ? target.estimate : Math.round(target.estimate / SALARY_STEP) * SALARY_STEP);
  const [salary, setSalary] = useState(startSalary);
  const [salaryText, setSalaryText] = useState(() => String(startSalary / 1e6));
  const [raiseBp, setRaiseBp] = useState(0);
  const [promiseMin, setPromiseMin] = useState<PromiseMinutes>(0);
  const [response, setResponse] = useState<{ input: object; data: FaOfferPreviewDto } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [fitting, setFitting] = useState(false);
  const limitsFor = (m: string) => caps.current[m] ?? FIXED_CAPS[m] ?? DEFAULT_CAPS;
  const limits = limitsFor(mechanism);
  const isMinimum = mechanism === 'MINIMUM';
  const missingMinimum = isMinimum && target.minimumSalary == null;
  const firstYearSalary = isMinimum ? target.minimumSalary ?? 1 : mechanism === 'TWO_WAY_SLOT' ? 1 : salary;
  const promise = mechanism === 'TWO_WAY_SLOT' ? null : promiseTerms(promiseMin);
  const input = useMemo(() => ({ playerId: target.playerId, mechanism, years, firstYearSalary, raisePct: raiseBp / 10000, ...(promise ? { promise } : {}) }), [target.playerId, mechanism, years, firstYearSalary, raiseBp, promise?.minutes]);
  // Keep the last rendered preview in place, but require a fresh check before sending.
  const preview = response?.data ?? null;
  const previewIsCurrent = response?.input === input;
  const canSend = previewIsCurrent && preview?.submittable && !busy && !fitting;

  // Every edit re-previews; only the newest request may render (stale responses are dropped).
  useEffect(() => {
    const g = seq.current.next();
    setError('');
    if (missingMinimum) return;
    const timer = setTimeout(() => {
      void previewOfferAction(input).then((r) => {
        if (!seq.current.isCurrent(g)) return;
        if (r.ok) { caps.current = r.data.capabilities.byMechanism; setResponse({ input, data: r.data }); } else setError(r.error);
      }).catch(() => { if (seq.current.isCurrent(g)) setError('Preview unavailable. Check the game service and try again.'); });
    }, 200);
    return () => { clearTimeout(timer); seq.current.invalidate(); };
  }, [input, missingMinimum]);

  // Switching contract type keeps years and raise inside what that type allows.
  const chooseMechanism = (m: string) => {
    const c = limitsFor(m);
    setMechanism(m);
    setYears((y) => Math.min(c.maxYears, Math.max(c.minYears, y)));
    setRaiseBp((r) => Math.min(Math.round(c.maxRaisePct * 10000), r));
  };
  const setSalaryExact = (text: string) => { setSalaryText(text); const n = parseSalaryInput(text); if (n !== null) setSalary(Math.min(MAX_SALARY, Math.max(MIN_SALARY, n))); };
  const stepTo = (n: number) => { setSalary(n); setSalaryText(String(n / 1e6)); };

  async function fitOffer() {
    if (busy || fitting) return;
    setFitting(true);
    setError('');
    try {
      // The minimum is fixed, so use the player's market estimate as the starting target there.
      const result = await fitOfferAction({ ...input, firstYearSalary: isMinimum ? Math.max(firstYearSalary, target.estimate) : firstYearSalary });
      if (!result.ok) { setError(result.error); return; }
      const { mechanism, years, raisePct, firstYearSalary: fittedSalary } = result.data;
      setMechanism(mechanism);
      setYears(years);
      setRaiseBp(Math.round(raisePct * 10_000));
      if (mechanism !== 'MINIMUM' && mechanism !== 'TWO_WAY_SLOT') stepTo(fittedSalary);
    } catch {
      setError('Could not find an affordable offer. Try again in a moment.');
    } finally {
      setFitting(false);
    }
  }

  async function submit() {
    if (!canSend) return;
    setBusy(true);
    const r = await makeOfferAction(input);
    setBusy(false);
    if ('error' in r) { setError(r.error); return; }
    onSent((r.result as { applied: boolean }).applied ? 'Offer sent. The player answers on a later day, once the moratorium has ended.' : 'That offer was already pending.');
  }

  const f = preview?.finance ?? null;
  const col = (side: 'before' | 'after'): FinanceColumn | null => !f ? null : side === 'before'
    ? { committed: f.committedBefore, holds: f.holdsBefore, pending: f.pendingOther, total: f.before }
    : { committed: f.committedAfter, holds: f.holdsAfter, pending: f.pendingOther, total: f.after };
  const lines: FinanceLine[] = f ? [
    { key: 'cap', label: 'Salary cap', amount: f.lines.cap }, { key: 'tax', label: 'Luxury tax', amount: f.lines.tax },
    { key: 'apron1', label: 'First apron', amount: f.lines.apron1 }, { key: 'apron2', label: 'Second apron', amount: f.lines.apron2 },
    ...(f.lines.ownerLimit !== null ? [{ key: 'owner', label: 'Owner payroll limit', amount: f.lines.ownerLimit }] : []),
  ] : [];
  const salaries = preview?.terms.salaries ?? [];
  const first = preview?.season ?? null;
  const total = salaries.reduce((a, s) => a + s, 0);
  const reasons = [...new Set(preview?.blockers.map(b => {
    if (b.code === 'OWNER_SPENDING_LIMIT_EXCEEDED') {
      const limit = f?.lines.ownerLimit;
      return f && limit != null && f.after > limit
        ? `Over the owner's ${millions(limit)} payroll limit. Reduce projected payroll by at least ${dollars(f.after - limit)}.`
        : "Over the owner's luxury tax budget.";
    }
    const detail = b.detail.replace(/(?<![$\w,])\d{6,}(?![\w,])/g, amount => dollars(Number(amount)));
    const remedy = cbaBlockerHelp(b);
    return remedy ? `${detail.replace(/\.?$/, '.')} ${remedy}` : detail;
  }) ?? [])];
  const checking = !previewIsCurrent && !missingMinimum && !error;
  const status = error || (missingMinimum ? 'Minimum salary unavailable.' : reasons[0]);
  const mIdx = mechanisms.indexOf(mechanism);
  const maxRaiseBp = Math.round(limits.maxRaisePct * 10000);

  return <section className="lottery-copy offseason-offer" aria-label={`Offer to ${target.name}`}>
    <p><strong>Offer to {target.name}</strong></p>
    <div className={ne.layout}>
      <div className="grid gap-4 content-start">
        {f ? <FinancesPanel season={first !== null ? season(first) : ''} current={col('before')} after={col('after')} lines={lines}
          note={`${f.projected ? 'Projected league figures. ' : ''}Totals include cap holds (offseason accounting). Other pending offers are shown apart and not counted until accepted.`} />
          : <section className={ne.finances}><h3 className={ne.heading}>Current finances</h3><p className={ne.muted}>{preview ? 'League figures are not available for this offer.' : error || 'Updating…'}</p></section>}
        <InterestMeter band={preview?.interest.available ? preview.interest.band : null} reasons={preview?.interest.available ? preview.interest.reasons : []}
          unavailable={preview && !preview.interest.available ? preview.interest.reason : null} />
        {preview?.interest.available && preview.interest.timing && <p className={ne.muted}>{preview.interest.timing}</p>}
        {preview?.interest.available && preview.interest.comparison.factors.length > 0 && <section aria-label="How he compares qualifying offers">
          <h3 className={ne.heading}>Comparing qualifying offers</h3>
          <ul className={ne.muted}>{preview.interest.comparison.factors.map((f) => <li key={f}>{f}</li>)}</ul>
          <p className={ne.muted}>{preview.interest.comparison.note}</p>
        </section>}
      </div>
      <div>
        <h3 className={ne.heading}>Offer details</h3>
        <fieldset disabled={busy || fitting}>
          <legend className="sr-only">Offer terms</legend>
          <StepperRow label="Contract type" display={MECH_LABEL[mechanism] ?? displayLabel(mechanism)} canDec={mIdx > 0} canInc={mIdx < mechanisms.length - 1}
            onStep={(d) => chooseMechanism(mechanisms[Math.min(mechanisms.length - 1, Math.max(0, mIdx + d))]!)} />
          <StepperRow label="Years" display={`${years} ${years === 1 ? 'season' : 'seasons'}`} canDec={years > limits.minYears} canInc={years < limits.maxYears}
            onStep={(d) => setYears((y) => Math.min(limits.maxYears, Math.max(limits.minYears, y + d)))}
            hint={limits.maxYears < 5 ? `${MECH_LABEL[mechanism] ?? displayLabel(mechanism)} allows at most ${limits.maxYears} ${limits.maxYears === 1 ? 'season' : 'seasons'}.` : undefined} />
          {limits.salaryEditable
            ? <StepperRow label="First-year salary" display={millions(salary)} canDec={salary > MIN_SALARY} canInc={salary < MAX_SALARY}
                onStep={(d) => stepTo(stepSalary(salary, d, MIN_SALARY, MAX_SALARY))} hint={`Steps of ${millions(SALARY_STEP)}; type an exact amount in $M.`}>
                <input id="fa-offer-salary" aria-label="First-year salary in millions" inputMode="decimal" value={salaryText} onChange={(e) => setSalaryExact(e.target.value)} onBlur={() => setSalaryText(String(salary / 1e6))} />
              </StepperRow>
            : <div className={ne.row}><span className={ne.rowLabel}>First-year salary</span>
                <span className={ne.value}>{isMinimum ? (missingMinimum ? 'Unavailable' : dollars(firstYearSalary)) : preview?.terms.mechanism === 'TWO_WAY_SLOT' && salaries[0] != null ? dollars(salaries[0]) : 'Fixed two-way salary'}</span>
              </div>}
          {maxRaiseBp > 0 && <StepperRow label="Annual raise" display={`${(raiseBp / 100).toFixed(1)}% of year one`} canDec={raiseBp > 0} canInc={raiseBp < maxRaiseBp}
            onStep={(d) => setRaiseBp((r) => Math.min(maxRaiseBp, Math.max(0, r + d * RAISE_STEP_BP)))} hint={`Up to ${maxRaiseBp / 100}% for this contract type.`} />}
          <PromiseStepper minutes={promise ? promiseMin : 0} onChange={setPromiseMin} unavailable={mechanism === 'TWO_WAY_SLOT' ? 'Promises are available only with a standard contract.' : undefined} />
        </fieldset>
        <PromiseDisclosure promise={preview?.promise} team={teamName} />
        {salaries.length > 0 && first !== null && <table className={ne.schedule}><caption className="sr-only">Season-by-season salary</caption>
          <thead><tr><th scope="col" style={{ textAlign: 'left' }}>Season</th><th scope="col">Salary</th></tr></thead>
          <tbody>{salaries.map((s, i) => <tr key={i}><th scope="row">{season(first + i)}</th><td>{dollars(s)}</td></tr>)}</tbody>
          <tfoot><tr><th scope="row">Total · {salaries.length} {salaries.length === 1 ? 'season' : 'seasons'}</th><td>{dollars(total)}</td></tr>
            {f && <tr><th scope="row">Payroll change {season(first)}</th><td>{f.delta >= 0 ? '+' : '−'}{dollars(Math.abs(f.delta))}</td></tr>}</tfoot>
        </table>}
        <div className={ne.submitRow}>
          <button type="button" className="primary-button" disabled={!canSend} onClick={() => void submit()}>{busy ? 'Sending…' : 'Send offer'}</button>
          <button type="button" disabled={busy || fitting} onClick={() => void fitOffer()}>{fitting ? 'Finding an offer…' : 'Find affordable offer'}</button>
          <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
          <span className="text-xs text-muted" role="status">{checking && !fitting ? (preview ? 'Updating preview…' : 'Checking terms…') : ''}</span>
        </div>
        {status && <p className={`${ne.blocker} mt-3`} role={error || missingMinimum || previewIsCurrent ? 'alert' : undefined}>{status}</p>}
        {reasons.length > 1 && <details className={ne.muted}><summary>{reasons.length - 1} more {reasons.length === 2 ? 'issue' : 'issues'}</summary>
          <ul>{reasons.slice(1).map(r => <li key={r}>{r}</li>)}</ul></details>}
      </div>
    </div>
  </section>;
}
