'use client';
import { useState } from 'react';
import { saveOfferDelivery } from '../../app/trades/market-action';
import { SelectionControl } from './selection-control';

export function OfferDelivery({ enabled: initial }: { enabled: boolean }) {
  const [enabled, setEnabled] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function change(value: boolean) {
    setPending(true); setError('');
    try {
      const result = await saveOfferDelivery(value);
      if ('data' in result) setEnabled(result.data.enabled); else setError(result.error);
    } catch { setError('Could not save offer delivery. Try again.'); }
    finally { setPending(false); }
  }
  return <section aria-label="CPU offer delivery" className="mb-4 rounded-lg border border-white/10 p-4">
    <SelectionControl checked={enabled} disabled={pending} onChange={value=>void change(value)} label="Receive new CPU trade offers" className="-ml-2.5 w-fit max-w-full font-semibold hover:bg-white/[.04]"/>
    <p className="mt-2 text-xs text-muted">When off, new offers stay hidden and expire normally. Turning this on only enables delivery of future offers. CPU-to-CPU trades continue as usual.</p>
    {error && <p role="alert" className="mt-2 text-sm text-brick">{error}</p>}
  </section>;
}
