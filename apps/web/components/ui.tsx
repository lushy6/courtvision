import type { ReactNode } from 'react';
import { capStatus, dollars, money } from '../lib/format';
import { attrTier, ovrTier } from '../lib/labels';

export function Status({ value }: { value: string }) {
  const status = capStatus(value);
  return <span className={`badge ${status.tone}`}>{status.text}</span>;
}

export function Money({ value }: { value: number }) {
  return <span className="money" title={dollars(value)}>{money(value)}</span>;
}

/** Overall 0–99 badge with an optional potential or season change annotation. */
export function Ovr({ value, potential, change }: { value: number | null; potential?: number | null; change?: number | null | undefined }) {
  if (value === null) return <span className="ovr tier-none">—</span>;
  const pot = potential != null && potential > value ? potential : null;
  const improved = (change ?? 0) > 0;
  const delta = change ? `${improved ? '+' : '−'}${Math.abs(change)}` : null;
  return <span className="ovr-wrap" title={delta ? `Overall ${value} (${delta} since season start)` : pot ? `Overall ${value} · potential ${pot}` : `Overall ${value}`}>
    <span className={`ovr ${ovrTier(value)}`}>{value}</span>{pot && <span className="ovr-pot">{pot}</span>}
    {delta && <sup className={`ovr-change ${improved ? 'positive' : 'danger'}`}><span aria-hidden="true">{delta}</span><span className="sr-only">{delta} since season start</span></sup>}
  </span>;
}

/** Attribute chip on the 1–20 display scale. */
export function Attr({ value }: { value: number }) {
  return <span className={`attr ${attrTier(value)}`}>{value}</span>;
}

export function Panel({ title, children, note }: { title: string; children: ReactNode; note?: string }) {
  return <section className="panel"><div className="panel-heading"><h2>{title}</h2>{note && <p>{note}</p>}</div>{children}</section>;
}

export function TableScroll({ children, ref }: { children: ReactNode; ref?: import('react').Ref<HTMLDivElement> }) {
  return <div ref={ref} className="table-scroll" role="region" aria-label="Scrollable data table" tabIndex={0}>{children}</div>;
}
