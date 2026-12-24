'use client';
import { useState } from 'react';
import type { MarketTag, TradeMarketDto } from '@nba/server/api';
import { saveMarketTag } from '../../app/trades/market-action';
import { AssetIdentity, type AssetMeta } from './asset-card';

const STATES = [['UNTOUCHABLE', 'Untouchable'], ['', 'Neutral'], ['ON_THE_BLOCK', 'On the block']] as const;
const TONE: Record<string, string> = { UNTOUCHABLE: 'bg-sage text-bg', '': 'bg-white/15 text-fg', ON_THE_BLOCK: 'bg-ochre text-bg' };

export function TradeMarket({ initial, assets }: { initial: TradeMarketDto; assets: { kind: MarketTag['kind']; id: string; label: string; meta?: AssetMeta | undefined }[] }) {
  const [market, setMarket] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function change(kind: MarketTag['kind'], id: string, value: string) {
    setPending(true); setError('');
    try {
      const result = await saveMarketTag(kind, id, value ? value as MarketTag['status'] : null);
      if ('data' in result) setMarket(result.data); else setError(result.error);
    } catch { setError('Could not save the tag. Try again.'); }
    finally { setPending(false); }
  }
  const status = (a: { kind: MarketTag['kind']; id: string }) => market.tags.find(t => t.kind === a.kind && t.assetId === a.id)?.status ?? '';
  const count = (k: string) => market.tags.filter(t => t.status === k).length;
  return <details className="glass mb-5 rounded-[var(--radius-panel)] p-4">
    <summary className="cursor-pointer font-display text-xl uppercase tracking-wide">Trading block &amp; untouchables <span className="ml-2 align-middle font-sans text-xs normal-case tracking-normal text-muted">{count('ON_THE_BLOCK')} on the block · {count('UNTOUCHABLE')} untouchable</span></summary>
    <p className="mt-2 max-w-3xl text-sm text-muted">CPU teams never ask for <span className="text-sage">untouchables</span> and actively pursue players <span className="text-ochre">on the block</span>. You can still include anyone in a manual proposal. Up to 15 of each.</p>
    {error && <p role="alert" className="mt-2 text-sm text-brick">{error}</p>}
    <ul className="mt-3 divide-y divide-white/[.06]">{assets.map(a => { const cur = status(a); return <li key={`${a.kind}:${a.id}`} className="flex flex-wrap items-center gap-3 py-2">
      <AssetIdentity meta={a.meta} label={a.label} pick={a.kind === 'PICK'} />
      <div role="radiogroup" aria-label={`${a.label} market status`} className="inline-flex flex-none rounded-full border border-line bg-white/[.03] p-0.5">
        {STATES.map(([value, text]) => <button key={value || 'none'} type="button" role="radio" aria-checked={cur === value} disabled={pending}
          onClick={() => { if (cur !== value) void change(a.kind, a.id, value); }}
          className={`min-h-0 rounded-full border-0 px-3 py-1 text-xs font-medium shadow-none transition-colors duration-150 ${cur === value ? TONE[value] : 'bg-transparent text-muted hover:text-fg'}`}>{text}</button>)}
      </div>
    </li>; })}</ul>
    {!assets.length && <p className="mt-3 text-sm text-muted">No owned assets available.</p>}
  </details>;
}
