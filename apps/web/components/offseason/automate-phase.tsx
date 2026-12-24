'use client';

import Link from 'next/link';
import { useRef, useState, useTransition } from 'react';
import type { OffseasonCalendarDto } from '@nba/server/api';
import { advanceOffseasonAction } from '../../lib/offseason-actions';

const phaseActions: Record<string, string> = {
  POST_FINALS_PRE_DRAFT: 'Advance to draft night and handle any team options due along the way.',
  DRAFT: 'Make the remaining picks, including yours, and sign or retain eligible first-round rookies.',
  PRE_FREE_AGENCY: 'Decide team options and qualifying offers when they’re due, then open free agency.',
  MORATORIUM: 'Make free-agent offers within your roster limits and budget.',
  FREE_AGENCY_OPEN: 'Make free-agent offers within your roster limits and budget as signings begin.',
  OFFSEASON_LATE: 'Make free-agent offers to fill roster needs and stop before training camp.',
};

export function AutomatePhase({ phase }: { phase: OffseasonCalendarDto['automation'] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pending, start] = useTransition();
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(null);
  if (!phase && !result) return null;

  const automate = () => {
    if (!phase) return;
    dialog.current?.close();
    setResult(null);
    start(async () => {
      try {
        const response = await advanceOffseasonAction('phase', phase.phase);
        if ('error' in response) { setResult({ text: response.error, error: true }); return; }
        const receipt = response.result as { stopDetail: string | null; draftPicksMade?: number };
        const picks = receipt.draftPicksMade ? ` ${receipt.draftPicksMade} ${receipt.draftPicksMade === 1 ? 'pick' : 'picks'} made.` : '';
        setResult({ text: `${receipt.stopDetail ?? 'Phase automation complete.'}${picks}`, error: false });
      } catch {
        setResult({ text: 'Could not confirm the result. Check the calendar and inbox for saved decisions.', error: true });
      }
    });
  };

  return <div className="grid gap-2">
    {phase && <button type="button" className="primary-button offseason-header-action" disabled={pending} onClick={() => dialog.current?.showModal()}>
      {pending ? 'Automating…' : `Automate ${phase.label.toLowerCase()}`}
    </button>}
    {result && <p role={result.error ? 'alert' : 'status'} className={`m-0 text-xs [contain:inline-size] ${result.error ? 'text-brick' : 'text-muted'}`}>
      {result.text} {phase?.phase === 'DRAFT' && <Link href="/draft/room">View Draft Room</Link>}
    </p>}
    <dialog ref={dialog} aria-labelledby="automate-phase-title" aria-describedby="automate-phase-details"
      className="m-auto w-[min(29rem,calc(100%_-_2rem))] rounded-xl border border-line bg-raised p-5 text-fg shadow-2xl backdrop:bg-black/65">
      <h2 id="automate-phase-title" className="mb-2 text-lg font-semibold">Automate {phase?.label.toLowerCase()}?</h2>
      <p id="automate-phase-details" className="text-sm leading-relaxed text-soft">{phase && phaseActions[phase.phase]} Decisions are saved as they happen. Automation pauses for trade offers on the clock, offer-sheet matches, and contract reminders.</p>
      {phase && <p className="mt-2 text-xs text-muted">Target <time dateTime={phase.target}>{phase.target}</time></p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" className="primary-button" disabled={pending || !phase} onClick={automate}>Automate this phase</button>
      </div>
    </dialog>
  </div>;
}
