'use client';

import { useState, useTransition } from 'react';
import { simAllStarGameAction } from '../lib/actions';

/** Plays the seeded All-Star Game now; the calendar would play the same game on game day. */
export function AllStarGameSim() {
  const [pending, start] = useTransition();
  const [note, setNote] = useState('');
  return <div className="flex flex-wrap items-center gap-3">
    <button type="button" className="primary-button" disabled={pending} onClick={() => start(async () => {
      setNote('');
      const r = await simAllStarGameAction();
      if ('error' in r) setNote(r.error);
    })}>{pending ? 'Simulating…' : 'Sim All-Star Game'}</button>
    <span className="text-sm text-muted">Same result as letting the calendar play it on game day.</span>
    {note && <p role="status" className="m-0 w-full text-sm">{note}</p>}
  </div>;
}
