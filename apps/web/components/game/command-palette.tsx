'use client';

import { navigationVisible } from '../../lib/navigation-visibility';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PaletteEntry } from '../../app/palette-index/route';
import { PlayerPhoto, TeamLogo } from '../media';
import { useDialogFocus } from './use-dialog-focus';

type Screen = { kind: 'screen'; id: string; label: string; sub: string; href: string };
type Entry = PaletteEntry | Screen;

const SCREENS: Screen[] = [
  { kind: 'screen', id: 'media', label: 'Insider Feed', sub: 'League events and simulated media personas', href: '/media' },
  { kind: 'screen', id: 'history', label: 'League History', sub: 'Season archives, awards and leaders', href: '/history' },
  { kind: 'screen', id: 'gm-profile', label: 'GM Profile', sub: 'Career and franchise ledger', href: '/gm-profile' },
  { kind: 'screen', id: 'league', label: 'League overview', sub: 'War Room', href: '/' },
  { kind: 'screen', id: 'inbox', label: 'Inbox', sub: 'Messages, trade offers and decisions', href: '/inbox' },
  { kind: 'screen', id: 'standings', label: 'Standings', sub: 'Conference and division standings', href: '/standings' },
  { kind: 'screen', id: 'stats', label: 'Player stats', sub: 'Per-game averages, totals and advanced stats', href: '/stats' },
  { kind: 'screen', id: 'awards', label: 'Awards race', sub: 'Award contenders and voting', href: '/awards' },
  { kind: 'screen', id: 'playoffs', label: 'Playoffs', sub: 'Play-In and championship bracket', href: '/playoffs' },
  { kind: 'screen', id: 'draft-lottery', label: 'Draft lottery', sub: 'Lottery odds, results and first-round order', href: '/draft-lottery' },
  { kind: 'screen', id: 'draft-board', label: 'Draft board', sub: 'Prospects, scouting and draft projections', href: '/draft' },
  { kind: 'screen', id: 'draft-room', label: 'Draft room', sub: 'On the clock, selections and draft order', href: '/draft/room' },
  { kind: 'screen', id: 'offseason', label: 'Offseason', sub: 'Readiness checklist and team options', href: '/offseason' },
  { kind: 'screen', id: 'finance', label: 'League payrolls', sub: 'Cap & Financials', href: '/?view=finance' },
  { kind: 'screen', id: 'draft', label: 'League draft capital', sub: 'League Draft View', href: '/?view=draft' },
  { kind: 'screen', id: 'settings', label: 'Settings', sub: 'Gameplay, display, audio and saves', href: '/settings' },
  { kind: 'screen', id: 'load', label: 'Load franchise', sub: 'Saves', href: '/menu/load' },
  { kind: 'screen', id: 'menu', label: 'Main menu', sub: 'Title screen', href: '/menu' },
];

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** Prefix-of-word matches rank above substring matches; screens first on ties. */
function score(e: Entry, q: string) {
  const l = fold(e.label);
  if (l.startsWith(q)) return 3;
  if (l.split(/\s+/).some((w) => w.startsWith(q))) return 2;
  if (l.includes(q) || fold(e.sub).includes(q)) return 1;
  return 0;
}

/**
 * Ctrl/Cmd+K palette. Used many times a session, so per Emil's rule it opens and closes with no
 * animation at all. Arrow keys move, Enter opens, Esc closes.
 */
export function CommandPalette({ phase }: { phase?: string | undefined }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [index, setIndex] = useState<PaletteEntry[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(open, panel);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); }
    };
    const openPalette = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('nba:open-palette', openPalette);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('nba:open-palette', openPalette); };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.palette = open ? 'open' : 'closed';
    if (!open) return;
    setQ(''); setActive(0);
    input.current?.focus();
    return () => { delete document.documentElement.dataset.palette; };
  }, [open]);

  useEffect(() => {
    if (!open || index) return;
    const controller = new AbortController();
    void fetch('/palette-index', { signal: controller.signal }).then((r) => {
      if (!r.ok) throw new Error('Search unavailable');
      return r.json() as Promise<PaletteEntry[]>;
    }).then((entries) => setIndex(Array.isArray(entries) ? entries : [])).catch(() => { if (!controller.signal.aborted) setIndex([]); });
    return () => controller.abort();
  }, [open, index]);

  const results = useMemo<Entry[]>(() => {
    const query = fold(q.trim());
    const screens = SCREENS.filter(screen => navigationVisible(screen.href, phase));
    const all: Entry[] = [...screens, ...(index ?? [])];
    if (!query) return screens;
    return all.map((e) => [e, score(e, query)] as const).filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1] || (a[0].kind === 'player' && b[0].kind === 'player' ? (b[0].ovr ?? 0) - (a[0].ovr ?? 0) : 0))
      .slice(0, 12).map(([e]) => e);
  }, [q, index, phase]);

  useEffect(() => { list.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' }); }, [active]);

  if (!open) return null;
  const choose = (e: Entry | undefined) => { if (!e) return; setOpen(false); router.push(e.href); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(results.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(results[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  };

  return <div className="fixed inset-0 z-50 flex items-start justify-center scrim enter-fade pt-[14vh]" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-label="Go to" className="w-[560px] max-w-[calc(100vw-32px)] overflow-hidden glass-overlay enter-pop rounded-[.875rem]">
      <div className="flex items-center gap-3 border-b border-line px-4">
        <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 text-muted"><circle cx="9" cy="9" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="m14 14 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        <input ref={input} value={q} onChange={(e) => { setQ(e.target.value); setActive(0); }} onKeyDown={onKey}
          aria-label="Search players, teams and screens" role="combobox" aria-expanded="true" aria-controls="palette-results" aria-activedescendant={results[active] ? `palette-${active}` : undefined}
          placeholder="Search players, teams and screens…" className="h-12 flex-1 bg-transparent text-[15px] text-fg outline-none placeholder:text-muted" />
        <kbd className="rounded border border-line-strong px-1.5 text-[10px] text-muted">Esc</kbd>
      </div>
      <ul ref={list} id="palette-results" role="listbox" className="max-h-[360px] overflow-y-auto p-1.5">
        {results.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted">{index ? 'No matches' : 'Loading league…'}</li>}
        {results.map((e, i) => <li key={`${e.kind}-${e.id}`} id={`palette-${i}`} data-i={i} role="option" aria-selected={i === active}
          onMouseMove={() => setActive(i)} onClick={() => choose(e)}
          className={`flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 ${i === active ? 'bg-white/[0.07]' : ''}`}>
          {e.kind === 'player' ? <PlayerPhoto id={e.id} name={e.label} teamId={e.teamId} size={32} />
            : e.kind === 'team' ? <TeamLogo id={e.id} size={24} className="mx-0.5" />
            : <span aria-hidden="true" className="grid h-7 w-7 place-items-center rounded-md bg-raised text-xs text-muted"></span>}
          <span className="min-w-0 flex-1"><span className="block truncate text-sm text-fg">{e.label}</span><span className="block truncate text-xs text-muted">{e.sub}</span></span>
          {e.kind === 'player' && e.ovr !== null && <span className="font-mono text-xs tabular-nums text-soft">{e.ovr}</span>}
        </li>)}
      </ul>
      <p className="flex gap-4 border-t border-line px-4 py-2 text-[11px] text-muted"><span>↑↓ move</span><span>↵ open</span><span>Ctrl K toggle</span></p>
    </div>
  </div>;
}
