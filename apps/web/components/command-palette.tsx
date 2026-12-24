'use client';

import { playerIndexAction, type PalettePlayer } from '../lib/palette-actions';

let cache: Promise<PalettePlayer[]> | null = null;
/** Lazy league-wide player index used by hover cards. */
export const loadPlayerIndex = () => (cache ??= playerIndexAction().catch(() => { cache = null; return []; }));

/** Top-bar Search button: opens the app's Ctrl/⌘+K palette (components/game/command-palette). */
export function SearchButton() {
  return <button type="button" onClick={() => window.dispatchEvent(new Event('nba:open-palette'))} aria-keyshortcuts="Control+K" title="Search (Ctrl+K)"
    className="press inline-flex min-h-0 items-center gap-2 rounded-full border border-white/[.08] bg-white/[.04] px-3 py-1.5 text-[13px] font-medium text-muted hover:bg-white/[.08] hover:text-soft">
    <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    <span className="hidden 2xl:inline">Search</span><kbd className="hidden rounded bg-white/[.08] px-1.5 font-sans text-[10px] text-muted 2xl:inline">Ctrl K</kbd>
  </button>;
}
