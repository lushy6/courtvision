'use client';

import type { NegotiatedPreviewDto, TwoWayConversionViewDto } from '@nba/server/api';
import { useRef, useState, useTransition } from 'react';
import { dollars, money, season } from '../lib/format';
import { convertUnilateralAction, offerNegotiatedAction, previewNegotiatedAction, withdrawNegotiatedAction, type NegotiatedTermsInput } from '../lib/two-way-actions';

type Row = TwoWayConversionViewDto['contracts'][number];
const LABEL: Record<string, string> = { CAP_ROOM: 'Cap room', NT_MLE: 'Non-taxpayer MLE', TP_MLE: 'Taxpayer MLE', ROOM_MLE: 'Room MLE', BAE: 'Bi-annual exception', MINIMUM: 'Minimum' };

export function TwoWayConversionRow({ c, mechanisms }: { c: Row; mechanisms: string[] }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [terms, setTerms] = useState<NegotiatedTermsInput>({ mechanism: mechanisms.includes('MINIMUM') ? 'MINIMUM' : mechanisms[0]!, years: 1, firstYearSalary: c.unilateral?.quote.years?.[0]?.annualMinimum ?? c.unilateral?.quote.currentSeason?.standardPay ?? 1_000_000, raisePct: 0 });
  const [preview, setPreview] = useState<NegotiatedPreviewDto | null>(null);
  const key = useRef<string | null>(null);
  const live = c.offers.find((o) => o.status === 'PENDING');
  const u = c.unilateral;
  const run = (fn: () => Promise<unknown>) => start(async () => { setError(''); const r = await fn(); if (r && typeof r === 'object' && 'error' in r) { setError(String((r as { error: string }).error)); key.current = null; } });
  const set = (patch: Partial<NegotiatedTermsInput>) => { setTerms((t) => ({ ...t, ...patch })); setPreview(null); };

  return <div className="min-w-0 text-sm">
    <h4 className="flex flex-wrap items-baseline gap-x-2 font-semibold">{c.name}{c.yos !== null && <span className="text-xs font-normal text-muted">{c.yos} YOS</span>}</h4>
    {c.refusal && <p className="mt-2 text-xs text-muted">{c.refusal}</p>}
    {u && <div className="mt-3 grid items-start gap-3 xl:grid-cols-[minmax(0,1fr)_auto]">
      <dl className="grid min-w-0 gap-3 min-[520px]:grid-cols-3">
        <div>
          <dt>Current salary</dt>
          <dd>{u.originalTerm.map((y) => <span key={y.season} className="block font-sans text-sm font-medium tabular-nums">
            {dollars(y.baseSalary)} <span className="text-xs text-muted">{season(y.season)}</span>
          </span>)}</dd>
        </div>
        <div>
          <dt>Standard salary this season</dt>
          <dd><span className="font-sans text-sm font-medium tabular-nums">{u.quote.currentSeason ? dollars(u.quote.currentSeason.standardPay) : 'Unavailable'}</span></dd>
        </div>
        <div>
          <dt>Team payroll after conversion</dt>
          <dd><span className="font-sans text-sm font-medium tabular-nums" title={`${dollars(u.payroll.teamSalaryBefore)} → ${dollars(u.payroll.teamSalaryAfter)}`}>
            {money(u.payroll.teamSalaryBefore)} → {money(u.payroll.teamSalaryAfter)}
          </span></dd>
        </div>
      </dl>
      {!live && <div className="flex flex-wrap gap-2 xl:justify-end">
        <button type="button" disabled={pending || !u.quote.ok} className="px-3 py-1.5 text-xs" aria-label={`Convert ${c.name} on his current terms`}
          aria-describedby={!u.quote.ok ? `conversion-blocked-${c.contractId}` : undefined}
          onClick={() => run(async () => { key.current ??= `uni-${crypto.randomUUID()}`; return convertUnilateralAction(c.contractId, u.expectedVersion, key.current); })}>Convert on current terms</button>
        <button type="button" className="px-3 py-1.5 text-xs" aria-expanded={open} onClick={() => setOpen((v) => !v)}>Negotiate a new contract</button>
      </div>}
      {!u.quote.ok && <p id={`conversion-blocked-${c.contractId}`} className="text-xs text-ochre xl:col-span-2">{u.quote.blockers.map((b) => b.detail).join(' ')}</p>}
    </div>}

    {live && <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
      <span>Offer pending: {live.terms.years} yr, {dollars(live.salaries[0]!)} first year ({LABEL[live.terms.mechanism] ?? live.terms.mechanism}).</span>
      <button type="button" disabled={pending} className="px-2.5 py-1 text-xs" onClick={() => run(() => withdrawNegotiatedAction(live.id))}>Withdraw offer</button>
    </div>}

    {open && !live && u && <form className="mt-3 grid gap-3 rounded-lg border border-line p-3 sm:grid-cols-2 xl:grid-cols-4" onSubmit={(e) => { e.preventDefault(); run(async () => { const r = await previewNegotiatedAction(c.contractId, terms); if (!('error' in r)) setPreview(r); return r; }); }}>
      <label className="text-xs text-muted">Authority
        <select className="mt-1 block w-full" value={terms.mechanism} onChange={(e) => set({ mechanism: e.target.value })}>
          {mechanisms.map((m) => <option key={m} value={m}>{LABEL[m] ?? m}</option>)}
        </select>
      </label>
      <label className="text-xs text-muted">Years
        <input className="mt-1 block w-full" type="number" min={1} max={5} value={terms.years} onChange={(e) => set({ years: Number(e.target.value) })} />
      </label>
      <label className="text-xs text-muted">{terms.mechanism === 'MINIMUM' ? 'Annual minimum rate ($)' : 'First-year salary ($)'}
        <input className="mt-1 block w-full" type="number" min={1} step="any" value={terms.firstYearSalary} onChange={(e) => set({ firstYearSalary: Number(e.target.value) })} />
      </label>
      <label className="text-xs text-muted">Annual raise (%)
        <input className="mt-1 block w-full" type="number" min={0} max={8} step="any" value={Math.round(terms.raisePct * 1000) / 10} onChange={(e) => set({ raisePct: Number(e.target.value) / 100 })} />
      </label>
      <div className="col-span-full"><button type="submit" disabled={pending} className="px-2.5 py-1 text-xs">Preview terms</button></div>
    </form>}

    {preview && !live && <div className="mt-3 rounded border border-line p-3 text-xs" aria-live="polite">
      <p>{preview.salaries.map((s, i) => `${season(preview.capYear + i)}: ${dollars(s)}`).join(' · ')} · fully guaranteed</p>
      <p className="font-medium">{preview.basis.salary === 'PRORATED_MINIMUM'
        ? `Minimum pay covers ${preview.basis.remainingDays} of ${preview.basis.totalDays} regular-season days.`
        : 'Quoted salaries are the actual contract amounts.'}</p>
      <p className="text-muted">Payroll {dollars(preview.payroll.teamSalaryBefore)} → {dollars(preview.payroll.teamSalaryAfter)} · hard cap after: {preview.authority.hardCapAfter === 'NONE' ? 'none' : preview.authority.hardCapAfter}
        {preview.authority.exceptionUsed ? ` · uses ${dollars(preview.authority.exceptionUsed.amount)} of the ${LABEL[preview.authority.exceptionUsed.type] ?? preview.authority.exceptionUsed.type}` : ''}</p>
      <p className="text-muted">{preview.interest.reading}{preview.interest.agencyPremium ? ' His agency asks your franchise for a premium.' : ''}</p>
      {preview.blockers.length > 0 ? <ul className="mt-1 list-disc pl-4 text-brick">{preview.blockers.map((b, i) => <li key={i}>{b.detail}</li>)}</ul>
        : <button type="button" disabled={pending} className="mt-2 px-2.5 py-1 text-xs" aria-label={`Send the offer to ${c.name}`}
          onClick={() => run(async () => { key.current ??= `neg-${crypto.randomUUID()}`; const r = await offerNegotiatedAction(c.contractId, terms, preview.expectedVersion, key.current); if (!('error' in r)) { key.current = null; setPreview(null); setOpen(false); } return r; })}>Send offer</button>}
      <p className="mt-1 text-muted">{preview.note}</p>
    </div>}
    {error && <p role="alert" className="mt-1 text-xs text-brick">{error}</p>}
  </div>;
}
