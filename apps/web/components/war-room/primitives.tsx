import type { ReactNode } from 'react';
import { capStatusInfo, payrollTone, TONE, type CapScale, type PayrollThresholds, type Tone } from '../../lib/cap';
import { dollars, money } from '../../lib/format';
import { teamColor } from '../../lib/teams';

export const miniButton = 'press inline-flex items-center px-2 py-1 text-xs font-medium leading-none text-fg btn-glass rounded-full focus-visible:outline-2 focus-visible:outline-fg';

export function TeamPill({ id, size = 'sm' }: { id: string; size?: 'sm' | 'md' }) {
  return <span
    aria-hidden="true"
    style={{ backgroundColor: teamColor(id) }}
    className={`inline-grid shrink-0 place-items-center rounded font-bold tracking-wide text-fg ring-1 ring-white/15 ${size === 'md' ? 'h-9 w-11 text-xs' : 'h-5 w-10 text-[10px]'}`}
  >{id}</span>;
}

export function Money({ value, className = '' }: { value: number; className?: string }) {
  return <span className={`tabular-nums whitespace-nowrap ${className}`} title={dollars(value)}>{money(value)}</span>;
}

export function CapStatusPill({ status }: { status: string }) {
  const s = capStatusInfo(status);
  return <span className={`inline-block whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[11px] leading-none ${TONE[s.tone].pill}`}>{s.text}</span>;
}

/** Horizontal payroll bar on the shared axis, with tick marks at the cap and tax lines. */
export function CapThermometer({ payroll, f, scale, className = 'w-24' }: { payroll: number; f: PayrollThresholds; scale: CapScale; className?: string }) {
  const tone = payrollTone(payroll, f);
  const vsCap = payroll - f.cap;
  const vsTax = payroll - f.tax;
  const label = `${money(payroll)} payroll: ${vsCap >= 0 ? `${money(vsCap)} over` : `${money(-vsCap)} under`} the cap, ${vsTax >= 0 ? `${money(vsTax)} over` : `${money(-vsTax)} under`} the tax`;
  return <span role="img" aria-label={label} title={label} className={`relative inline-block h-2 shrink-0 rounded-full bg-raised ${className}`}>
    <span className={`absolute inset-y-0 left-0 rounded-full ${TONE[tone].fill}`} style={{ width: `${scale.pct(payroll)}%` }} />
    <Tick at={scale.pct(f.cap)} />
    <Tick at={scale.pct(f.tax)} />
  </span>;
}

function Tick({ at }: { at: number }) {
  return <span className="absolute -top-0.5 h-3 w-px bg-soft" style={{ left: `${at}%` }} />;
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return <div className="flex items-center justify-between gap-3 px-4 py-3">
    <h2 className="font-display text-lg font-semibold uppercase tracking-[0.04em] text-fg">{children}</h2>{aside}
  </div>;
}

export const toneText = (tone: Tone) => TONE[tone].text;
