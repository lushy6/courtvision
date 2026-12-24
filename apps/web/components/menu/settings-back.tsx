'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Settings header whose Back (and Esc) returns to the screen you came from, falling back to Home. */
export function SettingsBackHeader() {
  const router = useRouter();
  const back = () => { if (window.history.length > 1) router.back(); else router.push('/'); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !(e.target as Element | null)?.closest?.('[role="dialog"]')) { e.preventDefault(); back(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return <header className="flex items-center justify-between gap-6 px-10 pt-9 pb-6">
    <div className="flex items-center gap-5">
      <button type="button" onClick={back} className="press grid h-10 w-10 min-h-0 place-items-center rounded-full border border-line-strong bg-transparent p-0 text-soft hover:border-soft hover:text-fg" aria-label="Back to game">
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4"><path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <h1 className="font-display text-4xl font-semibold uppercase tracking-[0.04em] text-fg">Settings</h1>
    </div>
    <span className="text-xs text-muted">Esc to return to the game</span>
  </header>;
}
