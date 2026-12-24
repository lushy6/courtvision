'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { ExtensionDeskDto, ExtensionPreviewDto } from '@nba/server/api';
import { previewExtensionAction, submitExtensionAction, withdrawExtensionAction } from '../lib/extension-actions';
import type { ExtensionCommand, ExtensionTerms } from '../lib/extension-api';
import { createSequencer, parseSalaryInput, raiseSchedule, RAISE_STEP_BP, SALARY_STEP, stepSalary, type FinanceLine } from '../lib/negotiation';
import { Panel } from './ui';
import { label, season } from '../lib/format';
import styles from './extension-editor.module.css';
import ne from './negotiation-editor.module.css';
import { FinancesPanel, InterestMeter, StepperRow, type FinanceColumn } from './negotiation-editor';
import { PromiseDisclosure, PromiseStepper, promiseTerms, type PromiseDisclosureDto, type PromiseMinutes } from './promise-row';
import { extensionBlockerSummary, friendlyExtensionReasons, plainReason } from './extension-entry';

type Row = ExtensionDeskDto['contracts'][number];
type Mode = 'FIXED' | 'ROOKIE' | 'DESIGNATED';
type Book = ExtensionPreviewDto['books'][number];
const statusLabel = (status: string) => status === 'LAPSED' ? 'Expired' : label(status);
const instant = (value: string) => Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value)) : value;
const day = (value: string) => Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value)) : value;
const dollars = (value: number) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const millions = (value: number) => `$${(value / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}M`;
const MIN_SALARY = 1_000_000, MAX_SALARY = 80_000_000, MAX_RAISE_BP = 800, MAX_YEARS = 5;
const MODE_LABEL: Record<Mode, string> = { FIXED: 'Fixed salary', ROOKIE: 'Rookie % of cap (25% base, higher-max)', DESIGNATED: 'Designated veteran % of cap' };

/** Editor terms → the exact server command (integer dollars, or relative basis points + clause). */
export function editorTerms(identity: { playerId: string; contractId: string; firstSeason: number; expectedVersion: string }, mode: Mode, first: number, years: number, raiseBp: number, pctBp: number): ExtensionTerms {
  if (mode === 'FIXED') return { ...identity, salaries: raiseSchedule(first, years, raiseBp) };
  const relativeBasisPoints = Array.from({ length: years }, (_, i) => 10000 + raiseBp * i);
  return { ...identity, relativeBasisPoints, clause: mode === 'ROOKIE' ? { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: pctBp } : { kind: 'CAP_PERCENT', basisPoints: pctBp } };
}

function column(b: Extract<Book, { available: true }>, side: 'before' | 'after', pending: number): FinanceColumn {
  const f = b.finance;
  return side === 'before' ? { committed: f.committedBefore, holds: f.holdsBefore, pending, total: b.before } : { committed: f.committedAfter, holds: f.holdsAfter, pending, total: b.after };
}

/** One shared editor (2K-style stepper pattern, CourtVision visuals). The server preview decides every term. */
export function ExtensionEditor({ desk, row }: { desk: ExtensionDeskDto; row: Row }) {
  const router = useRouter();
  const submitting = useRef(false);
  const seq = useRef(createSequencer());
  const modes: Mode[] = ['FIXED', row.type === 'ROOKIE_SCALE' ? 'ROOKIE' : 'DESIGNATED'];
  const [mode, setMode] = useState<Mode>('FIXED');
  const firstChoices = [...new Set([row.firstSeason ?? desk.clock.signingCapYear + 1, desk.clock.signingCapYear + 1, desk.clock.signingCapYear + 2])].sort();
  const [first, setFirst] = useState(firstChoices[0]!);
  const [years, setYears] = useState(3);
  const [salary, setSalary] = useState(10_000_000);
  const [salaryText, setSalaryText] = useState('10.00');
  const [raiseBp, setRaiseBp] = useState(500);
  const [pctBp, setPctBp] = useState(row.type === 'ROOKIE_SCALE' ? 3000 : 3500);
  const [preview, setPreview] = useState<{ terms: ExtensionTerms; result: ExtensionPreviewDto } | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [command, setCommand] = useState<ExtensionCommand | null>(null);
  const [busy, setBusy] = useState(false), [ready, setReady] = useState(false), [message, setMessage] = useState('');
  const [offers, setOffers] = useState(desk.offers.filter(o => o.contractId === row.contractId));
  const storageKey = `nba-extension:${desk.teamId}:${row.contractId}`;
  useEffect(() => { setOffers(desk.offers.filter(o => o.contractId === row.contractId)); }, [desk.offers, row.contractId]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const saved = JSON.parse(raw) as ExtensionCommand;
        if (saved.contractId === row.contractId && saved.playerId === row.playerId && typeof saved.idempotencyKey === 'string' && Number.isInteger(saved.firstSeason) && ('salaries' in saved ? Array.isArray(saved.salaries) : Array.isArray(saved.relativeBasisPoints) && !!saved.clause)) {
          setCommand(saved); setMessage('A previous submission needs confirmation. Retry its exact terms or refresh saved status.');
        }
      }
    } catch { setMessage('Request recovery storage is unavailable. Submission needs browser storage enabled.'); }
    setReady(true);
  }, [storageKey, row.contractId, row.playerId]);
  const activeOffer = offers.find(o => o.status === 'PENDING' || o.status === 'ACCEPTED');
  const blocked = row.blockers.length > 0 || !!activeOffer;
  const [promiseMin, setPromiseMin] = useState<PromiseMinutes>(0);
  const terms = useMemo(() => { const t = editorTerms({ playerId: row.playerId, contractId: row.contractId, firstSeason: first, expectedVersion: desk.stateVersion }, mode, salary, years, raiseBp, pctBp); const pr = promiseTerms(promiseMin); return pr ? { ...t, promise: pr } : t; },
    [row.playerId, row.contractId, first, desk.stateVersion, mode, salary, years, raiseBp, pctBp, promiseMin]);

  // Refresh the preview on every term change; a response renders only if it is still the newest request.
  useEffect(() => {
    if (!ready || blocked || command) return;
    const g = seq.current.next();
    setPreview(null); setPreviewError('');
    const timer = setTimeout(() => {
      void previewExtensionAction(terms).then(reply => {
        if (!seq.current.isCurrent(g)) return;
        if (reply.ok) setPreview({ terms, result: reply.data }); else setPreviewError(reply.error);
      }).catch(() => { if (seq.current.isCurrent(g)) setPreviewError('Preview unavailable. Check the game service and try again.'); });
    }, 200);
    return () => { clearTimeout(timer); seq.current.invalidate(); };
  }, [terms, ready, blocked, command]);

  async function submit() {
    if (submitting.current || !command && !preview) return;
    submitting.current = true;
    const next = command ?? { ...preview!.terms, idempotencyKey: crypto.randomUUID() };
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { setMessage('Cannot store the retry receipt. Enable browser storage before submitting.'); submitting.current = false; return; }
    setCommand(next); setBusy(true); setMessage('Submitting offer…');
    try {
      const reply = await submitExtensionAction(next);
      if (reply.ok) {
        localStorage.removeItem(storageKey); setCommand(null); setPreview(null);
        setOffers(old => [reply.data.offer, ...old.filter(o => o.id !== reply.data.offer.id)]);
        setMessage(`Saved offer: ${statusLabel(reply.data.offer.status)}. Response due ${instant(reply.data.offer.respondOn)}.`); router.refresh();
      } else {
        setMessage(reply.error);
        if (!reply.uncertain) { localStorage.removeItem(storageKey); setCommand(null); setPreview(null); router.refresh(); }
      }
    } catch { setMessage('Offer outcome is unknown. Retry the same request to recover its receipt.'); }
    finally { setBusy(false); submitting.current = false; }
  }
  async function withdraw(id: string) {
    setBusy(true);
    try {
      const reply = await withdrawExtensionAction(id);
      if (reply.ok) { setOffers(old => old.map(o => o.id === id ? reply.data.offer : o)); setMessage('Offer withdrawn.'); router.refresh(); }
      else setMessage(reply.error);
    } catch { setMessage('Withdrawal outcome is unknown. Refresh saved status before retrying withdrawal.'); }
    finally { setBusy(false); }
  }

  const p = preview?.result;
  const rowReasons = [...new Set(row.blockers.map(b => plainReason(b.detail) || 'This contract type cannot be extended in the current version.'))];
  const previewReasons = p ? friendlyExtensionReasons([...p.blockers, ...p.submission.blockers].map(b => b.detail)) : [];
  const primaryReason = previewReasons[0];
  const blockerSummary = primaryReason ? extensionBlockerSummary(primaryReason) : undefined;
  const extraReasons = blockerSummary === primaryReason ? previewReasons.slice(1) : previewReasons;
  const canSubmit = !!p && p.legal && p.submission.available && !busy && !command;
  const firstBook = p?.books.find((b): b is Extract<Book, { available: true }> => b.available && b.season === first);
  const lines: FinanceLine[] = firstBook ? [
    { key: 'cap', label: 'Salary cap', amount: firstBook.finance.lines.cap },
    { key: 'tax', label: 'Luxury tax', amount: firstBook.finance.lines.tax },
    { key: 'apron1', label: 'First apron', amount: firstBook.finance.lines.apron1 },
    { key: 'apron2', label: 'Second apron', amount: firstBook.finance.lines.apron2 },
    ...(firstBook.finance.lines.ownerLimit !== null ? [{ key: 'owner', label: 'Owner payroll limit', amount: firstBook.finance.lines.ownerLimit }] : []),
  ] : [];
  // Other pending (not yet accepted) offers are shown apart; they are not in the payroll totals.
  const pendingOther = offers.filter(o => o.status === 'PENDING').reduce((t, o) => t + (((o.proposal.data as { years?: { season: number; baseSalary: number }[] }).years ?? []).find(y => y.season === first)?.baseSalary ?? 0), 0);
  const scheduleYears = p && p.proposal && 'years' in p.proposal ? (p.proposal as unknown as { years: { season: number; baseSalary: number }[] }).years : null;
  const total = scheduleYears?.reduce((t, y) => t + y.baseSalary, 0) ?? 0;
  const disabled = !ready || busy || !!command || blocked;
  const setSalaryExact = (text: string) => { setSalaryText(text); const n = parseSalaryInput(text); if (n !== null) setSalary(Math.min(MAX_SALARY, Math.max(MIN_SALARY, n))); };
  const stepTo = (n: number) => { setSalary(n); setSalaryText((n / 1e6).toFixed(2)); };

  return <div className={styles.desk}>
    <Panel title="Extension eligibility">
      <div className="flex flex-wrap items-center gap-3">
        <span className={`rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider ${rowReasons.length ? 'bg-brick/15 text-brick' : 'bg-sage/15 text-sage'}`}>{rowReasons.length ? 'Not eligible' : 'Eligible'}</span>
        <p className="m-0 text-soft">{label(row.type)}{row.originalSeasons.length ? ` · signed ${row.originalSeasons.map(season).join(', ')}` : ''}</p>
      </div>
      {rowReasons.length > 0 && <ul className="mt-4 space-y-1 rounded-[var(--radius-control)] border border-brick/25 bg-brick/[.06] px-4 py-3 text-sm text-soft">{rowReasons.map(r => <li key={r}>{r}</li>)}</ul>}
      {row.windows.status === 'KNOWN' ? <dl className="summary-list mt-3">
        {row.type === 'ROOKIE_SCALE' && <div><dt>Rookie extension window</dt><dd><span className="whitespace-nowrap">{day(row.windows.value.rookieExtensionOpenAt)}</span> – <span className="whitespace-nowrap">{day(row.windows.value.rookieExtensionCloseAt)}</span></dd></div>}
        <div><dt>Offseason begins</dt><dd className="whitespace-nowrap">{day(row.windows.value.offseasonStartAt)}</dd></div>
        <div><dt>Regular season begins</dt><dd className="whitespace-nowrap">{day(row.windows.value.regularSeasonStartAt)}</dd></div>
      </dl> : <p className="warning">Extension dates not available yet{plainReason(row.windows.reason) ? `: ${plainReason(row.windows.reason)}` : '.'}</p>}
    </Panel>

    {activeOffer ? <Panel title="Offer details"><p>{statusLabel(activeOffer.status)} extension offer. Review its saved terms below{activeOffer.status === 'PENDING' ? ' or withdraw it before creating another offer' : ''}.</p></Panel> :
      <Panel title="Negotiate extension" note="Fully guaranteed · terms are checked by the league on every change">
        <div className={ne.layout}>
          <div className="grid gap-4 content-start">
            {firstBook ? <FinancesPanel season={season(first)} current={column(firstBook, 'before', pendingOther)} after={column(firstBook, 'after', pendingOther)} lines={lines}
              note={`${firstBook.projected ? 'Projected league figures (GAME projection), ' : ''}an extension doesn't use a roster spot. Pending offers are not counted until accepted.`} />
              : <section className={ne.finances}><h3 className={ne.heading}>Current finances · {season(first)}</h3><p className={ne.muted}>{p ? 'League figures for this season are not saved yet.' : 'Updating…'}</p></section>}
            <InterestMeter band={p?.interest.available ? p.interest.band : null} reasons={p?.interest.available ? p.interest.reasons : []} unavailable={p && !p.interest.available ? p.interest.reason : null} />
          </div>
          <div>
            <h3 className={ne.heading}>Offer details</h3>
            <fieldset disabled={disabled}>
              <legend className="sr-only">Extension terms</legend>
              <StepperRow label="Contract type" display={MODE_LABEL[mode]} canDec={mode !== modes[0]} canInc={mode !== modes[1]} onStep={d => setMode(modes[d < 0 ? 0 : 1]!)} hint={mode === 'FIXED' ? undefined : 'Year one is a percentage of that season’s cap; later years rise by the raise below.'} />
              <StepperRow label="First season" display={season(first)} canDec={first > firstChoices[0]!} canInc={first < firstChoices.at(-1)!} onStep={d => setFirst(f => firstChoices[Math.min(firstChoices.length - 1, Math.max(0, firstChoices.indexOf(f) + d))]!)} />
              <StepperRow label="Years" display={`${years} ${years === 1 ? 'season' : 'seasons'}`} canDec={years > 1} canInc={years < MAX_YEARS} onStep={d => setYears(y => Math.min(MAX_YEARS, Math.max(1, y + d)))} />
              {mode === 'FIXED'
                ? <StepperRow label="First-year salary" display={millions(salary)} canDec={salary > MIN_SALARY} canInc={salary < MAX_SALARY} onStep={d => stepTo(stepSalary(salary, d, MIN_SALARY, MAX_SALARY))} hint={`Steps of ${millions(SALARY_STEP)}; type an exact amount in $M.`}>
                    <input id="extension-schedule" aria-label="First-year salary in millions" inputMode="decimal" value={salaryText} onChange={e => setSalaryExact(e.target.value)} onBlur={() => setSalaryText((salary / 1e6).toFixed(2))} />
                  </StepperRow>
                : <StepperRow label={mode === 'ROOKIE' ? 'Higher-max cap %' : 'Cap percentage'} display={`${(pctBp / 100).toFixed(1)}%`} canDec={pctBp > 50} canInc={pctBp < 3500} onStep={d => setPctBp(v => Math.min(3500, Math.max(50, v + d * 50)))} />}
              <StepperRow label="Annual raise" display={`${(raiseBp / 100).toFixed(1)}% of year one`} canDec={raiseBp > 0} canInc={raiseBp < MAX_RAISE_BP} onStep={d => setRaiseBp(v => Math.min(MAX_RAISE_BP, Math.max(0, v + d * RAISE_STEP_BP)))} />
              <StepperRow label="Option" display="None" canDec={false} canInc={false} hint="This version supports no player, team or early-termination options on extensions." onStep={() => {}} />
              <PromiseStepper minutes={promiseMin} onChange={setPromiseMin} />
            </fieldset>
            <PromiseDisclosure promise={(p as { promise?: PromiseDisclosureDto } | undefined)?.promise} team={desk.teamId} />
            {scheduleYears && <table className={ne.schedule}><caption className="sr-only">Season-by-season salary</caption>
              <thead><tr><th scope="col" style={{ textAlign: 'left' }}>Season</th><th scope="col">Salary</th></tr></thead>
              <tbody>{scheduleYears.map(y => <tr key={y.season}><th scope="row">{season(y.season)}</th><td>{dollars(y.baseSalary)}</td></tr>)}</tbody>
              <tfoot><tr><th scope="row">Total · {scheduleYears.length} {scheduleYears.length === 1 ? 'season' : 'seasons'}</th><td>{dollars(total)}</td></tr>
                {firstBook && <tr><th scope="row">Payroll change {season(first)}</th><td>{firstBook.delta >= 0 ? '+' : '−'}{dollars(Math.abs(firstBook.delta))}</td></tr>}</tfoot>
            </table>}
            {p?.forecast && <p className="warning">{p.forecast.label} Percentage dollars are provisional until official start-year settlement.</p>}
            <div className={ne.extensionFooter}>
              {!p && <p className={previewError ? ne.blocker : ne.muted} role={previewError ? 'alert' : 'status'}>{previewError || 'Checking terms…'}</p>}
              {blockerSummary && <div className={ne.eligibilityNotice}>
                <p role="status"><strong>Offer unavailable</strong><span>{blockerSummary}</span></p>
                {extraReasons.length > 0 && <details>
                  <summary>Eligibility details</summary>
                  <ul>{extraReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
                </details>}
              </div>}
              <button type="button" disabled={!canSubmit} onClick={() => void submit()}>Submit extension offer</button>
            </div>
          </div>
        </div>
        <p role="status" aria-live="polite">{busy ? 'Working… ' : ''}{message}</p>
        {command && <><p className="warning">Submission needs confirmation. The original terms are locked for safe retry.</p><TermsSummary terms={command} /><button type="button" disabled={busy} onClick={() => void submit()}>Retry same submission</button></>}
        <div className="panel-actions"><button type="button" disabled={busy} onClick={() => { seq.current.invalidate(); setPreview(null); router.refresh(); setMessage('Refreshing eligibility and saved offers.'); }}>Refresh status and eligibility</button></div>
      </Panel>}

    <Panel title="Saved extension offers" note="Advance the simulation to reach the response date. Refresh to see the saved outcome.">
      {!offers.length && <p>No extension offers recorded for this contract.</p>}
      {offers.map(offer => <article key={offer.id}><h3>{statusLabel(offer.status)} · {label(offer.kind)}</h3><p>Submitted {instant(offer.createdAt)} · Response {instant(offer.respondOn)} · Expires {instant(offer.expiresAt)}</p>
        <SavedTerms proposal={offer.proposal} />
        {Array.isArray(offer.responseSnapshot?.data.reasons) && <ul>{offer.responseSnapshot.data.reasons.filter((r): r is string => typeof r === 'string').map((reason, i) => <li key={i}>{reason}</li>)}</ul>}
        {offer.status === 'PENDING' && <button type="button" disabled={busy || !!command} onClick={() => void withdraw(offer.id)}>Withdraw offer</button>}
      </article>)}
    </Panel>
  </div>;
}
function TermsSummary({ terms }: { terms: ExtensionTerms }) {
  return <p>Starts {season(terms.firstSeason)}. {'salaries' in terms ? terms.salaries.map((n, i) => <span key={i}>{season(terms.firstSeason + i)}: {dollars(n)}{' '}</span>) : `${terms.relativeBasisPoints.length} years; ${terms.clause.kind === 'CAP_PERCENT' ? 'Agreed cap percentage ' + terms.clause.basisPoints / 100 + '%' : '25% base; higher-max contingency ' + terms.clause.higherBasisPoints / 100 + '%'}. Year ratios: ${terms.relativeBasisPoints.map(n => n / 100 + '%').join(', ')}.`}</p>;
}
function SavedTerms({ proposal }: { proposal: ExtensionDeskDto['offers'][number]['proposal'] }) {
  // Persisted envelope is a server-owned snapshot; only display known proposal fields.
  const data = proposal.data as { firstSeason?: number; years?: { season: number; baseSalary: number }[]; percentageYears?: { season: number; relativeToFirstYearBasisPoints: number }[]; firstYearTerms?: { kind: string; basisPoints?: number; baseBasisPoints?: number; higherBasisPoints?: number } };
  return <div><p>First new season: {data.firstSeason ?? 'Unavailable'} · Fully guaranteed, no options.</p>{data.years?.map(y => <p key={y.season}>{season(y.season)}: {dollars(y.baseSalary)}</p>)}
    {data.percentageYears && <p>{data.firstYearTerms?.kind === 'ROOKIE_PERCENT' ? `25% base; higher-max contingency ${(data.firstYearTerms.higherBasisPoints ?? 0) / 100}%` : `Cap percentage ${(data.firstYearTerms?.basisPoints ?? 0) / 100}%`}. Year ratios: {data.percentageYears.map(y => `${season(y.season)}: ${y.relativeToFirstYearBasisPoints / 100}%`).join(', ')}.</p>}
  </div>;
}
