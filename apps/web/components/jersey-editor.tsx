'use client';
import { useEffect, useState, useTransition } from 'react';
import type { JerseyOptionsDto } from '@nba/server/api';
import { changeJerseyAction } from '../lib/jersey-actions';
export function JerseyEditor({ options }: { options: JerseyOptionsDto }) {
  const [number, setNumber] = useState(options.current ?? '');
  const [message, setMessage] = useState('');
  const [pending, start] = useTransition();
  useEffect(() => { setNumber(options.current ?? ''); }, [options.current]);
  const choice = options.choices.find(c => c.number === number);
  return <section aria-label="Jersey number" className="mb-5 rounded-xl border border-white/10 p-4">
    <div className="flex flex-wrap items-end gap-3"><label className="text-xs text-muted">Jersey number<select className="mt-1 block w-auto min-w-44" value={number} disabled={pending} onChange={e => { setNumber(e.target.value); setMessage(''); }}><option value="" disabled>Choose a number</option>{options.choices.map(c => <option key={c.number} value={c.number} disabled={!c.available && c.number !== options.current}>#{c.number}{c.number === options.current ? ' - Current' : !c.available ? ` - ${c.reason}` : ''}</option>)}</select></label>
      <button disabled={pending || !choice?.available || number === options.current} onClick={() => start(async () => { const result = await changeJerseyAction(options.playerId, number); setMessage(result.error ?? 'Jersey number updated.'); })}>{pending ? 'Saving…' : 'Save number'}</button></div>
    <p className="mt-2 text-xs text-muted">Retired numbers and numbers worn by teammates cannot be selected.</p><p role="status" className="mt-2 text-sm text-soft">{message}</p>
  </section>;
}
