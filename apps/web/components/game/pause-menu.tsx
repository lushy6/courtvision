'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { saveRestorePointAction } from '../../lib/franchise-actions';
import { toast } from './toaster';
import { useDialogFocus } from './use-dialog-focus';
import { desktopWindow } from './window-controls';
import { play, useOpenCloseSound } from '../../lib/sound';

const typing = (el: Element | null) => !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable);

/**
 * Esc pause menu. Opened from the keyboard, so it appears without a scale animation (only a quick
 * fade); arrow keys move between items, Esc or "Resume" closes and returns focus where it was.
 */
export function PauseMenu() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(open, panel);
  useOpenCloseSound(open);
  const returnFocus = useRef<HTMLElement | null>(null);
  const isDesktop = typeof navigator !== 'undefined' && navigator.userAgent.includes('Electron');

  const close = useCallback(() => { setOpen(false); returnFocus.current?.focus?.(); }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.documentElement.dataset.palette === 'open' || typing(document.activeElement)) return;
      if (document.querySelector('[role="menu"]')) return; // let open dropdowns (Continue span) close first
      e.preventDefault();
      setOpen((o) => {
        if (!o) returnFocus.current = document.activeElement as HTMLElement | null;
        else returnFocus.current?.focus?.();
        return !o;
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>('button')?.focus();
  }, [open]);

  const go = (href: string) => { setOpen(false); router.push(href); };
  const save = async () => {
    setSaving(true);
    const r = await saveRestorePointAction();
    setSaving(false);
    if (r.ok) { play('save'); toast('Game saved', { detail: `Restore point · ${r.data.currentDate}${r.data.record ? ` · ${r.data.record}` : ''}`, tone: 'good' }); close(); }
    else { play('error'); toast('Could not save', { detail: r.error, tone: 'bad' }); }
  };

  const onPanelKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };

  if (!open) return null;
  const item = 'press flex w-full items-center justify-between rounded-md px-4 py-3 text-left font-display text-xl font-semibold uppercase tracking-[0.06em] text-soft outline-none hover:bg-white/[0.06] hover:text-fg focus-visible:bg-white/[0.08] focus-visible:text-fg disabled:opacity-50';
  return <div className="fixed inset-0 z-40 grid place-items-center scrim enter-fade" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-label="Paused" onKeyDown={onPanelKey} className="w-[340px] glass-overlay enter-pop rounded-[.875rem] p-3">
      <p className="px-4 pt-2 pb-3 text-[11px] font-semibold uppercase tracking-[0.2em] text-muted">Paused</p>
      <button type="button" className={item} onClick={close}>Resume <kbd className="font-sans text-[11px] text-muted">Esc</kbd></button>
      <button type="button" className={item} onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save game'}</button>
      <button type="button" className={item} onClick={() => go('/settings')}>Settings</button>
      <button type="button" className={item} onClick={() => go('/menu/load')}>Load franchise</button>
      <div className="my-2 border-t border-line" />
      <button type="button" className={item} onClick={() => go('/menu')}>Main menu</button>
      {isDesktop && <button type="button" className={item} onClick={() => { close(); desktopWindow('fullscreen'); }}>Full screen on/off <kbd className="font-sans text-[11px] text-muted">F11</kbd></button>}
      {isDesktop && <button type="button" className={item} onClick={() => { close(); desktopWindow('minimize'); }}>Minimize</button>}
      {isDesktop && <button type="button" className={item} onClick={() => window.close()}>Quit to desktop</button>}
    </div>
  </div>;
}
