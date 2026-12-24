'use client';

import { useEffect, useState } from 'react';

/**
 * Desktop-only window buttons. The page has no Node access, so it asks the Electron shell through a
 * reserved same-origin URL that the shell intercepts (and cancels) before it reaches the web server.
 */
export function desktopWindow(action: 'minimize' | 'fullscreen') {
  void fetch(`/_desktop/${action}`, { cache: 'no-store' }).catch(() => { /* intercepted and cancelled by the shell */ });
}

export function useIsDesktop() {
  const [desktop, setDesktop] = useState(false);
  useEffect(() => { setDesktop(navigator.userAgent.includes('Electron')); }, []);
  return desktop;
}

export function WindowControls() {
  const desktop = useIsDesktop();
  if (!desktop) return null;
  const button = 'grid h-8 w-8 min-h-0 place-items-center rounded-[var(--radius-control)] border-0 bg-transparent p-0 text-muted shadow-none hover:bg-white/[.08] hover:text-fg';
  return <div className="flex items-center gap-0.5 border-l border-line pl-3">
    <button type="button" className={button} onClick={() => desktopWindow('minimize')} aria-label="Minimize" title="Minimize">
      <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3"><path d="M2 6.5h8" stroke="currentColor" strokeWidth="1.5" /></svg>
    </button>
    <button type="button" className={button} onClick={() => desktopWindow('fullscreen')} aria-label="Toggle full screen" title="Full screen on/off (F11)">
      <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M1.5 4.5v-3h3M7.5 1.5h3v3M10.5 7.5v3h-3M4.5 10.5h-3v-3" /></svg>
    </button>
  </div>;
}
