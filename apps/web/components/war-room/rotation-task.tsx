'use client';

import type { RotationReviewTask } from '@nba/server/api';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { confirmRotationReviewAction } from '../../lib/front-office-actions';

const ROLE: Record<RotationReviewTask['affected'][number]['role'], string> = {
  STARTER: 'Starter', ROTATION: 'Rotation', LOCKED_STARTER: 'Locked starter', MINUTES_FLOOR: 'Minutes floor',
};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Live injury → rotation review for the next game: inline disclosure, Game Plan shortcut, server-checked confirmation. */
export function RotationTaskRow({ task }: { task: RotationReviewTask }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  const n = task.affected.length;
  const confirm = () => start(async () => {
    setError('');
    const r = await confirmRotationReviewAction(task.game.id, task.eventKey);
    if ('error' in r) setError(r.stale ? `${r.error} The task list has been refreshed.` : r.error);
  });
  return <li>
    <details className="group/task rounded-[var(--radius-control)]">
      <summary className="press flex cursor-pointer list-none items-start gap-2.5 rounded-[var(--radius-control)] px-2 py-1.5 text-[13px] hover:bg-white/[.05] [&::-webkit-details-marker]:hidden"
        aria-label={`Review rotation for the next game ${task.game.home ? 'vs' : 'at'} ${task.game.opponentName}: ${n} unavailable player${n === 1 ? '' : 's'}`}>
        <span aria-hidden="true" className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-ochre" />
        <span className="flex-1 leading-snug text-soft group-hover/task:text-fg">
          Review rotation: {n === 1 ? task.affected[0]!.name : `${n} players`} out {task.game.home ? 'vs' : 'at'} {task.game.opponentId}
        </span>
        <svg aria-hidden="true" viewBox="0 0 12 12" className="mt-1 h-3 w-3 text-muted transition-transform group-open/task:rotate-180 motion-reduce:transition-none"><path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      </summary>
      <div className="space-y-2 px-2 pb-2 pt-1 text-xs text-soft">
        <p className="text-muted">Optional · Due before <time dateTime={task.game.date}>{day(task.game.date)}</time> {task.game.home ? 'vs' : 'at'} {task.game.opponentName}</p>
        <ul className="space-y-1">{task.affected.map((a) => <li key={a.eventId} className="flex flex-wrap justify-between gap-x-2">
          <span className="text-fg">{a.name} <span className="text-muted">· {ROLE[a.role]}</span></span>
          <span className="text-muted">{a.status}{a.expectedReturn ? ` · back ~${day(a.expectedReturn)}` : ''}</span>
        </li>)}</ul>
        <div className="flex flex-wrap gap-2 pt-1">
          <Link href={task.href} className="primary-button !min-h-0 px-2.5 py-1 text-xs">{task.mode === 'MANUAL' ? 'Edit rotation' : 'Open Coach’s Board'}</Link>
          {task.confirm.allowed
            ? <button type="button" className="px-2.5 py-1 text-xs" disabled={pending} onClick={confirm}>{pending ? 'Confirming…' : 'Confirm current rotation'}</button>
            : <span className="text-[11px] text-muted">{task.confirm.reason}</span>}
        </div>
        <p className="text-[11px] text-muted">Continue advances using the current plan. The staff covers unavailable players on game night.</p>
        <p aria-live="polite" className="text-[11px] text-ochre">{error}</p>
      </div>
    </details>
  </li>;
}
