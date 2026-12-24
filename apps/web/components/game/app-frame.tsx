'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { CommandPalette } from './command-palette';
import { DisplayPrefs } from './display-prefs';
import { PauseMenu } from './pause-menu';
import { HelpSheet } from '../help/help-sheet';
import { Toaster } from './toaster';
import { SoundEffects } from './sound-effects';
import { play } from '../../lib/sound';

/** Keep fragment jumps inside the content pane, without scrolling the app's outer frame. */
function navigateSection(event: MouseEvent<HTMLElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
  if (!link || link.target || link.hasAttribute('download')) return;
  const url = new URL(link.href);
  if (!url.hash || url.origin !== location.origin || url.pathname !== location.pathname || url.search !== location.search) return;
  let target: HTMLElement | null;
  try { target = document.getElementById(decodeURIComponent(url.hash.slice(1))); } catch { return; }
  if (!target || !event.currentTarget.contains(target)) return;
  event.preventDefault();
  const pane = event.currentTarget;
  pane.scrollTo({ top: pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 16 });
  history.replaceState(history.state, '', url);
}

/**
 * Chooses the frame by route: the title screen and its sub-screens (/menu…) own the whole window;
 * in-game screens get the top bar, Task Hub, pause menu (Esc) and command palette (Ctrl+K).
 */
export function AppFrame({ top, side, drawer, inGame, children, phase }: { top: ReactNode; side: ReactNode; drawer?: ReactNode; inGame: boolean; phase?: string | undefined; children: ReactNode }) {
  const pathname = usePathname();
  // /settings also leaves the game chrome: it is a system screen, not part of the franchise.
  const preserveLayout = pathname === '/standings' || pathname === '/draft' || pathname === '/offseason/cap-plan' || /^\/teams\/[^/]+\/cap-sheet$/.test(pathname);
  const menu = pathname === '/menu' || pathname.startsWith('/menu/') || pathname === '/settings';
  // The Task Hub rail can be hidden for more table room; the choice is remembered per device. Ctrl+B toggles it.
  const [rail, setRail] = useState(true);
  // Animate only user toggles: restoring a hidden rail on load must not play the slide.
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    try { if (localStorage.getItem('nba:rail') === 'hidden') setRail(false); } catch { /* storage unavailable */ }
    const id = requestAnimationFrame(() => setAnimate(true));
    return () => cancelAnimationFrame(id);
  }, []);
  const motion = animate ? 'duration-[260ms] ease-[cubic-bezier(.23,1,.32,1)] motion-reduce:duration-0' : 'duration-0';
  // Only the panel moves (a GPU transform); the page column snaps once, so tables never re-lay out mid-animation.
  // Opening: column snaps open, then the panel slides in. Closing: panel slides out, then the column snaps shut.
  const columnSnap = animate && !rail ? 'delay-[260ms] motion-reduce:delay-0' : 'delay-0';
  const toggleRail = () => { play('toggle'); setRail((open) => {
    try { localStorage.setItem('nba:rail', open ? 'hidden' : 'shown'); } catch { /* storage unavailable */ }
    return !open;
  }); };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleRail(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <>
    <DisplayPrefs />
    <SoundEffects />
    <Toaster />
    <HelpSheet />
    {menu
      ? <main id="main" className="m-0 min-h-dvh max-w-none bg-transparent p-0 text-fg">{children}</main>
      : <div style={{ '--rail': rail ? '260px' : '0px' } as CSSProperties}
          data-game-frame="" className={`relative grid h-dvh grid-cols-1 grid-rows-[auto_minmax(0,1fr)] bg-transparent text-fg transition-[grid-template-columns] duration-0 lg:grid-cols-[var(--rail)_minmax(0,1fr)] ${columnSnap}`}>
          {top}
          {/* The rail column slides between 260px and 0; the panel keeps its width and fades, so text never reflows mid-slide. */}
          <div inert={!rail} aria-hidden={!rail || undefined} className="hidden min-h-0 min-w-0 overflow-hidden lg:block">
            <div className={`h-full w-[260px] transition-[opacity,translate] will-change-[translate] [&>aside]:h-full ${motion} ${rail ? 'translate-x-0 opacity-100' : '-translate-x-full opacity-0'}`}>{side}</div>
          </div>
          <button type="button" onClick={toggleRail} aria-expanded={rail} aria-label={rail ? 'Hide Task Hub' : 'Show Task Hub'} title={`${rail ? 'Hide' : 'Show'} Task Hub (Ctrl+B)`}
            className={`fixed top-1/2 z-40 hidden h-12 w-4 min-h-0 -translate-y-1/2 place-items-center rounded-none rounded-r-md p-0 shadow-none border border-l-0 border-[var(--glass-edge)] bg-[#1c1c1f] text-muted transition-[left,color] hover:text-fg lg:grid ${motion} ${rail ? 'left-[260px]' : 'left-0'}`}>
            <svg aria-hidden="true" viewBox="0 0 8 12" className={`h-3 w-2 transition-transform ${motion} ${rail ? '' : 'rotate-180'}`}><path d="M6 1L1.5 6 6 11" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
          </button>
          <main id="main" onClick={navigateSection} className={pathname === '/' ? 'm-0 flex min-h-0 min-w-0 max-w-none flex-col overflow-hidden p-0' : `min-h-0 min-w-0 overflow-y-auto${preserveLayout ? '' : ' workspace-page'}`}>{children}</main>
          {inGame && <>{drawer}<PauseMenu /><CommandPalette phase={phase} /></>}
        </div>}
  </>;
}
