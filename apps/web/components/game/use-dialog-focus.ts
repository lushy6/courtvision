'use client';

import { useEffect, type RefObject } from 'react';

/** Keep keyboard focus inside the topmost modal and restore it to the opener on close. */
export function useDialogFocus(open: boolean, panel: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const root = panel.current;
    const elements = () => [...(root?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])];
    elements()[0]?.focus();
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || [...document.querySelectorAll('[aria-modal="true"]')].at(-1) !== root) return;
      const items = elements();
      const first = items[0]; const last = items.at(-1);
      if (e.shiftKey && (document.activeElement === first || !root?.contains(document.activeElement))) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !root?.contains(document.activeElement))) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', trap);
    return () => { document.removeEventListener('keydown', trap); if (previous?.isConnected) previous.focus(); };
  }, [open, panel]);
}
