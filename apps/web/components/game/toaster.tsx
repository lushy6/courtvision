'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Minimal toast stack. `toast()` can be called from any client component. Toasts enter from the
 * bottom with a strong ease-out (CSS transitions, so rapid toasts retarget instead of restarting),
 * pause while the window is hidden, and leave faster than they arrive.
 */
type Tone = 'neutral' | 'good' | 'bad';
type Item = { id: number; text: string; detail?: string; tone: Tone; leaving?: boolean };

const EVENT = 'nba:toast';
export function toast(text: string, opts: { detail?: string; tone?: Tone } = {}) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { text, detail: opts.detail, tone: opts.tone ?? 'neutral' } }));
}

const LIFETIME = 3600;

export function Toaster() {
  const [items, setItems] = useState<Item[]>([]);
  const seq = useRef(0);
  useEffect(() => {
    const timers = new Map<number, { left: number; started: number; handle?: number }>();
    const leave = (id: number) => {
      setItems((xs) => xs.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
      window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 180);
      timers.delete(id);
    };
    const arm = (id: number) => {
      const t = timers.get(id); if (!t) return;
      t.started = Date.now(); t.handle = window.setTimeout(() => leave(id), t.left);
    };
    const onToast = (e: Event) => {
      const d = (e as CustomEvent<Omit<Item, 'id'>>).detail;
      const id = ++seq.current;
      setItems((xs) => [...xs.slice(-3), { ...d, id }]);
      timers.set(id, { left: LIFETIME, started: Date.now() });
      if (!document.hidden) arm(id);
    };
    // Handle edge cases invisibly: don't let toasts expire while the player is alt-tabbed.
    const onVisibility = () => {
      for (const [id, t] of timers) {
        if (document.hidden) { window.clearTimeout(t.handle); t.left -= Date.now() - t.started; }
        else arm(id);
      }
    };
    window.addEventListener(EVENT, onToast);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { window.removeEventListener(EVENT, onToast); document.removeEventListener('visibilitychange', onVisibility); for (const t of timers.values()) window.clearTimeout(t.handle); };
  }, []);

  return <ol aria-live="polite" className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 flex-col items-stretch gap-2">
    {items.map((t) => <li key={t.id}
      className={`pointer-events-auto rounded-lg border border-line-strong bg-raised px-4 py-3 shadow-[0_12px_32px_rgb(0_0_0/0.5)] transition-[opacity,transform] ease-out motion-reduce:transition-opacity ${t.leaving ? 'translate-y-1 opacity-0 duration-150' : 'duration-200 starting:translate-y-2 starting:opacity-0'}`}>
      <p className="flex items-center gap-2 text-sm font-medium text-fg">
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${t.tone === 'good' ? 'bg-sage' : t.tone === 'bad' ? 'bg-brick' : 'bg-soft'}`} />{t.text}
      </p>
      {t.detail && <p className="mt-0.5 pl-3.5 text-xs text-muted">{t.detail}</p>}
    </li>)}
  </ol>;
}
