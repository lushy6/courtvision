'use client';

import { useState, type ReactNode } from 'react';

/** Offers and history live under the board as two quiet tabs instead of stacked panels. */
export function BelowBoardTabs({ tabs }: { tabs: { id: string; label: string; count?: number; content: ReactNode }[] }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const move = (step: number) => {
    const i = tabs.findIndex((t) => t.id === active);
    setActive(tabs[(i + step + tabs.length) % tabs.length]!.id);
  };
  return <section className="space-y-3">
    <div role="tablist" aria-label="Offers and history" className="flex gap-1 border-b border-line"
      onKeyDown={(e) => { if (e.key === 'ArrowRight') move(1); else if (e.key === 'ArrowLeft') move(-1); }}>
      {tabs.map((t) => <button key={t.id} type="button" role="tab" id={`tab-${t.id}`} aria-controls={`panel-${t.id}`} aria-selected={active === t.id} tabIndex={active === t.id ? 0 : -1}
        onClick={() => setActive(t.id)}
        className={`-mb-px min-h-0 rounded-none border-0 border-b-2 bg-transparent px-3 py-2 text-sm font-semibold shadow-none ${active === t.id ? 'border-fg text-fg' : 'border-transparent text-muted hover:text-soft'}`}>
        {t.label}{t.count !== undefined && <span className="ml-1.5 rounded-full bg-white/[.07] px-1.5 font-mono text-[11px] tabular-nums text-soft">{t.count}</span>}
      </button>)}
    </div>
    {tabs.map((t) => <div key={t.id} role="tabpanel" id={`panel-${t.id}`} aria-labelledby={`tab-${t.id}`} hidden={active !== t.id}>{t.content}</div>)}
  </section>;
}
