'use client';

import type { WaiveDeadMoneyDto, WaivePreviewDto } from '@nba/server/api';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { dollars, money, season } from '../lib/format';
import { waivePlayerAction, waivePreviewAction } from '../lib/roster-actions';
import { toast } from './game/toaster';
import { useDialogFocus } from './game/use-dialog-focus';

const BASIS: Record<WaivePreviewDto['years'][number]['basis'], string> = {
  GUARANTEE: 'Guaranteed amount',
  OPTION_EXERCISED: 'Exercised option (guaranteed)',
  TEAM_OPTION_UNDECIDED: 'Undecided team option (not owed)',
  FULL_AFTER_GUARANTEE_DATE: 'Full salary (past the Jan 7 guarantee date)',
  PRORATED_EARNED: 'Salary earned through waiver clearance',
};

const total = (rows: WaiveDeadMoneyDto[]) => rows.reduce((a, d) => a + d.amount, 0);

/**
 * "Waive player" button and its confirmation dialog (work-queue Item 8). Every number comes from the
 * server preview; the dialog never computes dead money itself. Keyboard: focus is trapped inside,
 * Esc cancels, Enter confirms (except on a focused button, which keeps its own meaning).
 */
export function WaiveButton({ contractId, playerName, disabledReason = null, compact = false }:
  { contractId: string; playerName: string; disabledReason?: string | null; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState<{ top: number; right: number } | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  // Unavailable waives stay clickable: the click explains why instead of doing nothing.
  useEffect(() => {
    if (!why) return;
    const close = () => setWhy(null);
    const away = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) close(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('pointerdown', away); document.addEventListener('keydown', esc); window.addEventListener('scroll', close, true);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', esc); window.removeEventListener('scroll', close, true); };
  }, [why]);
  return <span ref={wrap} className="relative inline-block">
    <button type="button" className={`${compact ? 'waive-trigger compact' : 'waive-trigger'}${disabledReason ? ' waive-unavailable' : ''}`}
      aria-disabled={disabledReason ? true : undefined} aria-expanded={disabledReason ? !!why : undefined}
      title={disabledReason ? undefined : `Waive ${playerName}`} aria-label={compact ? `Waive ${playerName}${disabledReason ? ' (unavailable)' : ''}` : undefined}
      onClick={(e) => { if (!disabledReason) { setOpen(true); return; } const r = e.currentTarget.getBoundingClientRect(); setWhy((v) => v ? null : { top: Math.min(r.bottom + 8, window.innerHeight - 140), right: Math.max(8, window.innerWidth - r.right) }); }}>
      {compact ? 'Waive' : 'Waive player'}
    </button>
    {/* Keep both overlays outside the roster table's scroll and stacking contexts. */}
    {why && disabledReason && createPortal(<span role="status" style={{ top: why.top, right: why.right }} className="enter-pop fixed z-[70] w-64 whitespace-normal rounded-[var(--radius-control)] border border-[var(--glass-edge)] bg-[#1f1f23] p-3 text-left text-xs font-normal leading-relaxed text-soft shadow-[0_.5rem_1.5rem_rgb(0_0_0/.5)]">
      <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-muted">Can’t waive {playerName}</span>{disabledReason}</span>, document.body)}
    {open && createPortal(<WaiveDialog contractId={contractId} playerName={playerName} onClose={() => setOpen(false)} />, document.body)}
  </span>;
}

function WaiveDialog({ contractId, playerName, onClose }: { contractId: string; playerName: string; onClose: () => void }) {
  const router = useRouter();
  const panel = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descId = useId();
  const [preview, setPreview] = useState<WaivePreviewDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stretch, setStretch] = useState(false);
  const [busy, setBusy] = useState(false);
  useDialogFocus(true, panel);

  useEffect(() => {
    let live = true;
    void waivePreviewAction(contractId).then((r) => {
      if (!live) return;
      if (r.ok) setPreview(r.data); else setError(r.error);
    });
    return () => { live = false; };
  }, [contractId]);
  // Once the numbers are in, Enter means "confirm": move focus to the confirm button.
  useEffect(() => { if (preview) confirmRef.current?.focus(); }, [preview]);

  const close = useCallback(() => { if (!busy) onClose(); }, [busy, onClose]);
  const stretchOk = !!preview?.stretch.available && preview.stretch.legal;
  const rows = preview ? (stretch && stretchOk ? preview.stretch.deadMoney : preview.deadMoney) : [];

  const confirm = async () => {
    if (!preview || busy) return;
    setBusy(true);
    const r = await waivePlayerAction(contractId, stretch && stretchOk);
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    toast(`${preview.playerName} waived`, { detail: `Dead money ${money(r.data.totalDeadMoney)} · ${r.data.roster.standardAfter} of ${r.data.roster.standardMax} standard contracts`, tone: 'good' });
    onClose();
    router.refresh();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); void confirm(); }
  };

  return <div className="modal-backdrop enter-fade" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div ref={panel} className="modal-card waive-dialog enter-pop" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descId} aria-busy={!preview && !error} onKeyDown={onKeyDown}>
      <h2 id={titleId}>Waive {preview?.playerName ?? playerName}?</h2>
      <p id={descId} className="modal-desc">
        {preview
          ? <>The player clears waivers unclaimed and becomes an unrestricted free agent. Guaranteed money stays on your books as dead money{preview.capYear ? ` from ${season(preview.capYear)}` : ''}.</>
          : error ? 'This player cannot be waived right now.' : 'Loading the dead money the league would book…'}
      </p>
      {error && <p className="waive-error" role="alert">{error}</p>}
      {preview && <>
        {preview.stretch.available && <fieldset className="waive-mode">
          <legend className="sr-only">How to waive</legend>
          <label><input type="radio" name="waive-mode" checked={!stretch} onChange={() => setStretch(false)} /> Waive <span className="muted">{money(total(preview.deadMoney))} dead money</span></label>
          <label className={stretchOk ? undefined : 'muted'}><input type="radio" name="waive-mode" checked={stretch} disabled={!stretchOk} onChange={() => setStretch(true)} />
            {' '}Waive and stretch <span className="muted">{stretchOk ? `spread over ${preview.stretch.deadMoney.filter((d) => d.stretched).length} seasons` : preview.stretch.violations.join(' ')}</span></label>
        </fieldset>}
        <table className="waive-table">
          <caption className="sr-only">Dead money by season</caption>
          <thead><tr><th scope="col">Season</th><th scope="col" className="numeric">Dead money</th><th scope="col">Basis</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={3} className="muted">No guaranteed money left: no dead money.</td></tr>}
            {rows.map((d) => {
              const y = preview.years.find((x) => x.season === d.season);
              return <tr key={d.season}>
                <th scope="row">{season(d.season)}</th>
                <td className="numeric"><span className="money" title={dollars(d.amount)}>{money(d.amount)}</span></td>
                <td className="muted">{d.stretched ? 'Stretched' : y ? BASIS[y.basis] : '—'}</td>
              </tr>;
            })}
          </tbody>
          <tfoot><tr><th scope="row">Total</th><td className="numeric strong">{money(total(rows))}</td><td /></tr></tfoot>
        </table>
        <p className="panel-note">Standard contracts: {preview.roster.standardBefore} to {preview.roster.standardAfter} (limit {preview.roster.standardMax}).</p>
        {preview.notes.map((n) => <p key={n} className="panel-note">{n}</p>)}
      </>}
      <div className="modal-actions">
        <button type="button" onClick={close} disabled={busy}>Cancel <kbd className="muted">Esc</kbd></button>
        <button ref={confirmRef} type="button" className="primary-button" onClick={() => void confirm()} disabled={!preview || busy}>
          {busy ? 'Waiving…' : 'Waive player'} {!busy && <kbd>Enter</kbd>}
        </button>
      </div>
    </div>
  </div>;
}
