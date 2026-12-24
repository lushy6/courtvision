'use client';

import { useRef, useState, useTransition } from 'react';
import { signHardshipAction } from '../lib/hardship-actions';

/** One request id per button: a double click or network retry replays the same signing instead of a second one. */
export function HardshipSignButton({ playerId, name }: { playerId: string; name: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState('');
  const requestId = useRef<string | null>(null);
  return <span className="inline-flex flex-col items-end">
    <button type="button" disabled={pending} className="px-2.5 py-1 text-xs" aria-label={`Sign ${name} to a hardship 10-day contract`}
      onClick={() => start(async () => {
        setError('');
        requestId.current ??= `hardship-${crypto.randomUUID()}`;
        const r = await signHardshipAction(playerId, requestId.current);
        if ('error' in r) { setError(r.error); requestId.current = null; }
      })}>{pending ? 'Signing…' : 'Sign'}</button>
    {error && <span role="alert" className="mt-1 max-w-56 text-right text-[11px] text-brick">{error}</span>}
  </span>;
}
