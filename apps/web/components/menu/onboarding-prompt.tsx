'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { onboardingSeenAction } from '../../app/menu/executive/actions';
import { useDialogFocus } from '../game/use-dialog-focus';

/** First-run prompt, shown once (flag lives in the executive store). Every choice, including Skip, dismisses it for good. */
export function OnboardingPrompt({ show, quickStart }: { show: boolean; quickStart: boolean }) {
  const [open, setOpen] = useState(show);
  const panel = useRef<HTMLDivElement>(null);
  const router = useRouter();
  useDialogFocus(open, panel);
  if (!open) return null;
  const done = (then?: () => void) => { setOpen(false); void onboardingSeenAction(); then?.(); };
  const btn = 'press w-full rounded-xl px-4 py-3 text-left';
  return <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="onboarding-title" tabIndex={-1} onKeyDown={(e) => { if (e.key === 'Escape') done(); }}
      className="enter-rise glass-strong w-full max-w-md rounded-[var(--radius-panel)] p-6">
      <p className="eyebrow">Welcome to CourtVision</p>
      <h2 id="onboarding-title" className="mt-1 font-display text-3xl uppercase">New to the front office?</h2>
      <p className="mt-2 text-sm text-muted">Try a sandbox franchise first, or learn the cap, trades and draft in the GM Academy.</p>
      <div className="mt-5 space-y-2">
        {quickStart && <button type="button" onClick={() => done(() => window.dispatchEvent(new Event('nba:quick-start')))} className={`${btn} bg-fg text-bg`}>
          <span className="block font-semibold">Quick Start sandbox</span><span className="block text-xs opacity-70">Jump in instantly — nothing counts or is saved</span></button>}
        <button type="button" onClick={() => done(() => router.push('/menu/academy'))} className={`${btn} btn-glass`}>
          <span className="block font-semibold">GM Academy</span><span className="block text-xs text-muted">Ten short lessons, a little XP each</span></button>
      </div>
      <button type="button" onClick={() => done()} className="press mt-4 w-full rounded-full px-4 py-2 text-sm text-muted hover:text-fg">Skip</button>
    </div>
  </div>;
}
