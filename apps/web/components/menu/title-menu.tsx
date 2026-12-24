'use client';

import type { SaveSummary } from '@nba/server';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { loadFranchiseAction, quickStartAction } from '../../lib/franchise-actions';
import { gameDate, lastPlayed, playtime, recordLabel } from '../../lib/game-format';
import { TeamLogo } from '../media';

/**
 * Title screen. Keyboard-first like a console menu: ↑/↓ move, Enter selects, focus starts on the
 * first available item. Entrance is a short stagger (rarely seen, so a little delight is fine).
 */
export function TitleMenu({ continueSave, loaded, saveCount, offline, otherSaves = [], quickStart = false, sandbox = false }: { continueSave: SaveSummary | null; loaded: string | null; saveCount: number; offline: boolean; otherSaves?: SaveSummary[]; quickStart?: boolean; sandbox?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDesktop, setIsDesktop] = useState(false);
  const nav = useRef<HTMLElement>(null);

  useEffect(() => {
    setIsDesktop(navigator.userAgent.includes('Electron'));
    nav.current?.querySelector<HTMLElement>('[data-item]:not([aria-disabled="true"])')?.focus();
  }, []);

  const open = async (save: SaveSummary | null) => {
    if (!save || busy) return;
    if (loaded === save.name) { router.push('/'); return; }
    setBusy(true); setError(null);
    const r = await loadFranchiseAction(save.name);
    if (r.ok) router.push('/'); else { setBusy(false); setError(r.error); }
  };
  const resume = () => open(continueSave);
  const quick = async () => {
    if (busy || !quickStart) return;
    setBusy(true); setError(null);
    const r = await quickStartAction();
    if (r.ok) router.push('/'); else { setBusy(false); setError(r.error); }
  };
  useEffect(() => { const go = () => void quick(); window.addEventListener('nba:quick-start', go); return () => window.removeEventListener('nba:quick-start', go); });

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(nav.current?.querySelectorAll<HTMLElement>('[data-item]:not([aria-disabled="true"])') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const item = 'group press flex w-full items-baseline gap-4 rounded-lg px-5 py-3 text-left outline-none hover:bg-white/[0.05] focus-visible:bg-white/[0.07] aria-disabled:pointer-events-none aria-disabled:opacity-35';
  const label = 'font-display text-3xl leading-none font-semibold uppercase tracking-[0.04em] text-soft transition-colors duration-150 group-hover:text-fg group-focus-visible:text-fg';
  const hint = 'text-sm text-muted opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100';
  const stagger = (i: number) => ({ transitionDelay: `${60 + i * 45}ms` });

  return <div className="mx-auto grid min-h-dvh max-w-[1400px] grid-cols-1 content-center gap-12 px-10 py-12 lg:grid-cols-[minmax(0,1fr)_420px] lg:items-center">
    <div>
      <div className="enter-rise mb-12">
        <Image src="/brand/logo.svg" alt="CourtVision logo" width={1254} height={1254} priority className="mb-5 h-28 w-28 object-contain lg:h-36 lg:w-36" />
        <p className="text-xs font-semibold uppercase tracking-[0.42em] text-muted">Front office &amp; coaching</p>
        <h1 className="mt-2 font-display text-[clamp(48px,7vw,88px)] leading-[0.85] font-bold uppercase tracking-[0.01em] text-fg">CourtVision</h1>
      </div>

      <nav ref={nav} aria-label="Main menu" onKeyDown={onKey} className="glass-strong max-w-xl space-y-0.5 rounded-[var(--radius-panel)] p-2">
        <button type="button" data-item className={`${item} enter-rise`} style={stagger(0)} onClick={() => void resume()} disabled={!continueSave || !!continueSave.error || busy} aria-disabled={!continueSave || !!continueSave.error || busy || undefined}>
          <span className={label}>{busy ? 'Loading…' : 'Continue'}</span>
          <span className={hint}>{continueSave ? `${continueSave.displayName}` : 'No franchise yet'}</span>
        </button>
        <Link href="/menu/new" data-item className={`${item} enter-rise`} style={stagger(1)} tabIndex={offline ? -1 : 0} onClick={(e) => { if (offline) e.preventDefault(); }} aria-disabled={offline || undefined}>
          <span className={label}>New franchise</span><span className={hint}>Pick any of the 30 teams</span>
        </Link>
        <button type="button" data-item className={`${item} enter-rise`} style={stagger(2)} onClick={() => void quick()} disabled={offline || !quickStart || busy} aria-disabled={offline || !quickStart || busy || undefined}>
          <span className={label}>Quick Start</span><span className={hint}>{quickStart ? (sandbox ? 'Restart the sandbox' : 'Sandbox · try the game, nothing is saved') : 'Not installed in this build'}</span>
        </button>
        <Link href="/menu/load" data-item className={`${item} enter-rise`} style={stagger(2)} tabIndex={offline || saveCount === 0 ? -1 : 0} onClick={(e) => { if (offline || saveCount === 0) e.preventDefault(); }} aria-disabled={offline || saveCount === 0 || undefined}>
          <span className={label}>Load franchise</span><span className={hint}>{saveCount} save{saveCount === 1 ? '' : 's'}</span>
        </Link>
        <Link href="/menu/executive" data-item className={`${item} enter-rise`} style={stagger(3)}><span className={label}>Executive Profile</span><span className={hint}>Lifetime trophy room & achievements</span></Link>
        <Link href="/menu/academy" data-item className={`${item} enter-rise`} style={stagger(3)}><span className={label}>GM Academy</span><span className={hint}>Learn the cap, trades and draft</span></Link>
        <Link href="/menu/settings" data-item className={`${item} enter-rise`} style={stagger(3)}>
          <span className={label}>Settings</span><span className={hint}>Gameplay, display, controls</span>
        </Link>
        {isDesktop && <button type="button" data-item className={`${item} enter-rise`} style={stagger(4)} onClick={() => window.close()}>
          <span className={label}>Quit</span>
        </button>}
      </nav>
      {error && <p role="alert" className="mt-4 max-w-xl px-5 text-sm text-brick">{error}</p>}
      {offline && <p role="alert" className="mt-4 max-w-xl px-5 text-sm text-brick">The game service is unavailable. Restart CourtVision to reconnect.</p>}
    </div>

    {continueSave && !continueSave.error && <aside aria-label="Last franchise" className="enter-rise" style={stagger(2)}>
      <p className="mb-3 text-[11px] font-semibold uppercase tracking-[0.2em] text-muted">{loaded === continueSave.name ? 'In progress' : 'Last played'}</p>
      <div className="glass rounded-[var(--radius-panel)] p-6">
        <div className="flex items-center gap-4">
          {continueSave.userTeamId && <TeamLogo id={continueSave.userTeamId} size={64} />}
          <div className="min-w-0">
            <p className="truncate font-display text-2xl font-semibold uppercase tracking-[0.03em] text-fg">{continueSave.displayName}</p>
            <p className="truncate text-sm text-muted">{continueSave.team ? `${continueSave.team.city} ${continueSave.team.name}` : 'League office'}</p>
          </div>
        </div>
        <dl className="mt-6 grid grid-cols-3 gap-4 border-t border-line pt-5">
          <div><dt className="text-[11px] uppercase tracking-wider text-muted">Record</dt><dd className="m-0 mt-1 font-display text-3xl font-semibold tabular-nums text-fg">{recordLabel(continueSave.record)}</dd></div>
          <div><dt className="text-[11px] uppercase tracking-wider text-muted">Date</dt><dd className="m-0 mt-1.5 whitespace-nowrap text-sm font-medium text-fg">{gameDate(continueSave.currentDate)}</dd></div>
          <div><dt className="text-[11px] uppercase tracking-wider text-muted">Played</dt><dd className="m-0 mt-1.5 text-sm font-medium text-fg">{playtime(continueSave.playtimeMs)}</dd></div>
        </dl>
        <p className="mt-5 text-xs text-muted">{lastPlayed(continueSave.lastPlayedAt)}</p>
      </div>
      {otherSaves.length > 0 && <ul aria-label="Other save slots" className="mt-3 space-y-2">
        {otherSaves.map((s) => <li key={s.name}><button type="button" disabled={busy || offline} onClick={() => void open(s)}
          className="press glass flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left hover:bg-white/[.05] disabled:opacity-40">
          {s.userTeamId && <TeamLogo id={s.userTeamId} size={32} />}
          <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold text-fg">{s.displayName}</span>
            <span className="block truncate text-xs text-muted">{recordLabel(s.record)} · {gameDate(s.currentDate)} · {lastPlayed(s.lastPlayedAt)}</span></span>
          <span className="text-xs text-muted">{loaded === s.name ? 'In progress' : 'Load'}</span>
        </button></li>)}
      </ul>}
    </aside>}

    <footer className="col-span-full flex justify-between text-[11px] text-muted">
      <span>↑ ↓ to move · Enter to select · ? for help{isDesktop ? '' : ' · Esc in game for the pause menu'}</span>
      <span>Personal build</span>
    </footer>
  </div>;
}
