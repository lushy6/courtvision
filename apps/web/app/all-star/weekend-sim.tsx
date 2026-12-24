'use client';

import type { AllStarViewDto } from '@nba/server/api';
import { useState, useTransition } from 'react';
import { simAllStarWeekendAction } from '../../lib/actions';

const EVENTS = [
  ['rising-stars', 'Rising Stars'],
  ['three-point-contest', '3-Point Contest'],
  ['dunk-contest', 'Dunk Contest'],
] as const;

export function WeekendSim({ results }: { results: AllStarViewDto['weekend']['results'] }) {
  const [pending, start] = useTransition();
  const [message, setMessage] = useState('');
  const remaining = EVENTS.filter(([id]) => !results[id]);
  if (!remaining.length) return null;
  const options = remaining.length > 1 ? [['weekend', 'Weekend'] as const, ...remaining] : remaining;
  return <div className="flex flex-wrap gap-2">
    {options.map(([id, label]) => <button key={id} type="button" className="primary-button" disabled={pending}
      onClick={() => start(async () => {
        setMessage('');
        const result = await simAllStarWeekendAction(id);
        if ('error' in result) setMessage(result.error);
      })}>Sim {label}</button>)}
    {(pending || message) && <p role="status" className="m-0 w-full text-sm">{pending ? 'Simulating…' : message}</p>}
  </div>;
}
