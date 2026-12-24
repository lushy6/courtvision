'use client';
import type { ReactNode } from 'react';
import { crossedLines, INTEREST_LABEL, INTEREST_ORDER, stepperDirection, type FinanceLine, type InterestBand } from '../lib/negotiation';
import styles from './negotiation-editor.module.css';

const money = (n: number) => `$${(n / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}M`;
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money(Math.abs(n))}`;
const list = new Intl.ListFormat('en-US');

/**
 * One ◀ value ▶ offer row. Arrow keys step only while focus is on the row's own buttons/value, never inside a
 * text input placed in `children` (exact typing keeps its normal caret keys).
 */
export function StepperRow({ label, display, onStep, canDec = true, canInc = true, disabled = false, children, hint }: {
  label: string; display: ReactNode; onStep: (dir: -1 | 1) => void; canDec?: boolean; canInc?: boolean; disabled?: boolean; children?: ReactNode; hint?: string | undefined;
}) {
  const key = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'SELECT') return;
    const dir = stepperDirection(e.key);
    if (!dir || disabled || (dir < 0 ? !canDec : !canInc)) return;
    e.preventDefault(); onStep(dir);
  };
  return <div className={styles.row} role="group" aria-label={label} onKeyDown={key}>
    <span className={styles.rowLabel}>{label}</span>
    <div className={styles.control}>
      <button type="button" className={styles.arrow} aria-label={`Decrease ${label}`} disabled={disabled || !canDec} onClick={() => onStep(-1)}>◀</button>
      <span className={styles.value} tabIndex={disabled ? -1 : 0} aria-live="polite">{children ?? display}</span>
      <button type="button" className={styles.arrow} aria-label={`Increase ${label}`} disabled={disabled || !canInc} onClick={() => onStep(1)}>▶</button>
    </div>
    {hint && <span className={styles.hint}>{hint}</span>}
  </div>;
}

export interface FinanceColumn { committed: number; pending: number; holds: number; total: number }
/** Current vs projected-after-offer, with committed payroll, pending offers and cap holds kept apart. */
export function FinancesPanel({ season, current, after, lines, note }: {
  season: string; current: FinanceColumn | null; after: FinanceColumn | null; lines: readonly FinanceLine[]; note?: string;
}) {
  const crossings = current && after ? crossedLines(lines, current.total, after.total) : [];
  const crossed = (direction: 'OVER' | 'UNDER') => list.format(crossings.filter(c => c.direction === direction).map(c => c.line.label.toLowerCase()));
  const row = (label: string, pick: (c: FinanceColumn) => number, strong = false) =>
    <tr className={strong ? styles.total : undefined}><th scope="row">{label}</th><td>{current ? money(pick(current)) : '—'}</td><td>{after ? money(pick(after)) : '—'}</td></tr>;
  return <section className={styles.finances} aria-label="Current finances">
    <h3 className={styles.heading}>Current finances · {season}</h3>
    <table className={styles.fin}>
      <thead><tr><th scope="col"><span className="sr-only">Item</span></th><th scope="col">Now</th><th scope="col">After offer</th></tr></thead>
      <tbody>
        {row('Committed payroll', c => c.committed)}
        {row('Pending offers', c => c.pending)}
        {row('Cap holds', c => c.holds)}
        {row('Team total', c => c.total, true)}
      </tbody>
    </table>
    <dl className={styles.lines}>{lines.map(l => {
      const room = (c: FinanceColumn | null) => c ? l.amount - c.total : null;
      const now = room(current), then = room(after);
      return <div key={l.key}><dt>{l.label} <span className={styles.muted}>{money(l.amount)}</span></dt>
        <dd><span className={now !== null && now < 0 ? styles.over : undefined}>{now === null ? '—' : now >= 0 ? `${money(now)} room` : `${money(-now)} over`}</span>
          <span aria-hidden="true"> → </span>
          <span className={then !== null && then < 0 ? styles.over : undefined}>{then === null ? '—' : then >= 0 ? `${money(then)} room` : `${money(-then)} over`}</span></dd></div>;
    })}</dl>
    {crossings.length > 0 && <p className={styles.flags}>{crossed('OVER') ? `Moves above ${crossed('OVER')}.` : `Moves below ${crossed('UNDER')}.`}</p>}
    {current && after && <p className={styles.muted}>Payroll change {signed(after.total - current.total)}</p>}
    {note && <p className={styles.muted}>{note}</p>}
  </section>;
}

/** Band-only interest from the server's willingness model; never odds. */
export function InterestMeter({ band, reasons, unavailable }: { band: InterestBand | null; reasons: readonly string[]; unavailable?: string | null }) {
  const idx = band ? INTEREST_ORDER.indexOf(band) : -1;
  return <section className={styles.interest} aria-label="Player interest">
    <h3 className={styles.heading}>Interest</h3>
    {band ? <>
      <div className={styles.meter} role="meter" aria-valuemin={1} aria-valuemax={5} aria-valuenow={idx + 1} aria-valuetext={INTEREST_LABEL[band]}>
        {INTEREST_ORDER.map((b, i) => <span key={b} className={i <= idx ? styles[`on${idx}`] : styles.off} />)}
      </div>
      <p className={styles.band}>{INTEREST_LABEL[band]}</p>
      {reasons.length > 0 && <ul className={styles.reasons}>{reasons.slice(0, 3).map(r => <li key={r}>{r}</li>)}</ul>}
      <p className={styles.muted}>He decides on the response date; the market can still move.</p>
    </> : <p className={styles.muted}>{unavailable ?? 'Preview the offer to see his interest.'}</p>}
  </section>;
}
