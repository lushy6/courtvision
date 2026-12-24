'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { GLOSSARY, SHORTCUTS, isTypingTarget } from '../../lib/academy';
import { useDialogFocus } from '../game/use-dialog-focus';

/** Global help sheet: `?` (outside text fields) or the `nba:open-help` event opens it. */
export function HelpSheet() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(open, panel);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(document.activeElement)) return;
      if (document.documentElement.dataset.palette === 'open') return;
      e.preventDefault(); setOpen((o) => !o);
    };
    const show = () => setOpen(true);
    window.addEventListener('keydown', onKey); window.addEventListener('nba:open-help', show);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('nba:open-help', show); };
  }, []);
  useEffect(() => { if (open) setQ(''); }, [open]);

  const terms = useMemo(() => {
    const n = q.trim().toLowerCase();
    return Object.entries(GLOSSARY).filter(([, g]) => !n || g.term.toLowerCase().includes(n) || g.definition.toLowerCase().includes(n));
  }, [q]);
  if (!open) return null;

  return <div className="fixed inset-0 z-[70] bg-black/60" onClick={() => setOpen(false)}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="help-title" tabIndex={-1} onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } }}
      className="slide-over glass-strong absolute right-0 top-0 flex h-full w-full max-w-md flex-col border-l border-white/10 p-6">
      <div className="flex items-start justify-between gap-4">
        <div><p className="eyebrow">Help</p><h2 id="help-title" className="font-display text-3xl uppercase">Glossary & shortcuts</h2></div>
        <button type="button" onClick={() => setOpen(false)} className="press rounded-full btn-glass px-3 py-1 text-sm">Close</button>
      </div>
      <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {SHORTCUTS.map(([k, v]) => <div key={k} className="contents"><dt><kbd className="rounded border border-white/15 bg-white/[.05] px-1.5 py-0.5 text-xs">{k}</kbd></dt><dd className="m-0 text-soft">{v}</dd></div>)}
      </dl>
      <div role="search" className="mt-6"><label className="block text-xs uppercase tracking-wider text-muted">Search terms
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-white/[.04] px-3 py-2 text-sm text-fg outline-none focus-visible:border-white/30" /></label></div>
      <dl className="mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {terms.map(([id, g]) => <div key={id}><dt className="text-sm font-semibold text-fg">{g.term}</dt><dd className="m-0 mt-0.5 text-sm text-muted">{g.definition}</dd></div>)}
        {terms.length === 0 && <p className="text-sm text-muted">No terms match.</p>}
      </dl>
      <Link href="/menu/academy" onClick={() => setOpen(false)} className="press mt-4 rounded-full bg-fg px-4 py-2 text-center font-medium text-bg">Open GM Academy</Link>
    </div>
  </div>;
}

/** Inline `?` tooltip for a glossary term. Hover/focus shows the definition. */
export function Term({ id, children }: { id: string; children?: React.ReactNode }) {
  const g = GLOSSARY[id];
  if (!g) return <>{children}</>;
  return <span className="group relative inline-flex items-baseline gap-1">
    {children ?? g.term}
    <button type="button" aria-label={`What is ${g.term}?`} className="term-help inline-grid h-4 w-4 min-h-0 place-items-center rounded-full border border-white/20 p-0 text-[10px] leading-none text-muted hover:text-fg focus-visible:text-fg">?</button>
    <span role="tooltip" className="pointer-events-none absolute left-0 top-full z-50 mt-1 w-64 rounded-lg border border-white/10 bg-[#1c1c1f] p-3 text-xs font-normal normal-case tracking-normal text-soft opacity-0 shadow-xl transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
      <strong className="block text-fg">{g.term}</strong>{g.definition}</span>
  </span>;
}
