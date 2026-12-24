'use client';
import Link from 'next/link';
import { useState } from 'react';
import type { WarRoomDto } from '@nba/server/api';
import { advanceWarRoom } from '../../app/trades/market-action';

const assetKey = (a: { kind: string; assetId: string }) => `${a.kind}:${a.assetId}`;

export function WarRoom({ initial, labels }: { initial: WarRoomDto; labels: Record<string, string> }) {
  const [room, setRoom] = useState(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function tick() {
    setPending(true); setError('');
    try {
      const result = await advanceWarRoom();
      if ('data' in result) setRoom(result.data); else setError(result.error);
    } catch { setError('Could not advance the clock. Try again.'); }
    finally { setPending(false); }
  }
  const byAsset = new Map<string, WarRoomDto['bids']>();
  for (const b of room.bids) byAsset.set(assetKey(b.asset), [...(byAsset.get(assetKey(b.asset)) ?? []), b]);
  return <section aria-label="Trade deadline war room" className="mb-4 rounded-lg border border-white/10 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <p className="eyebrow">Deadline day · {room.deadline}</p>
        <h2 className="text-lg font-semibold">War room <span className="ml-2 tabular-nums">{room.clock}</span></h2>
      </div>
      <button type="button" className="rounded bg-white/10 px-4 py-2 text-sm" disabled={pending || room.closed} onClick={() => void tick()}>
        {room.closed ? 'Deadline passed' : pending ? 'Working the phones…' : 'Advance 15 minutes'}
      </button>
    </div>
    <p className="mt-2 text-xs text-muted">{room.note}</p>
    <p className="mt-2 text-sm">Contenders: {room.contenders.length ? room.contenders.join(', ') : 'none at .550 or better'}</p>
    {!room.block.length && <p className="mt-2 text-sm text-muted">Mark players or picks On the Block below to draw bids.</p>}
    <ul className="mt-3 grid min-w-0 gap-3 lg:grid-cols-2">
      {room.block.map((a) => {
        const bids = byAsset.get(assetKey(a)) ?? [];
        const assetLabel=labels[a.assetId] ?? a.assetId;
        return <li key={assetKey(a)} className="min-w-0 rounded-[var(--radius-control)] border border-white/10">
          <div className="flex min-w-0 items-start justify-between gap-3 border-b border-white/[.06] px-3 py-2.5"><p className="min-w-0 break-words text-sm font-semibold">{assetLabel}</p><span className="shrink-0 rounded-full bg-white/[.06] px-2 py-0.5 text-[11px] tabular-nums text-muted">{bids.length} bid{bids.length === 1 ? '' : 's'}</span></div>
          {!bids.length&&<p className="px-3 py-3 text-xs text-muted">Waiting for contender bids.</p>}
          <ul className="divide-y divide-white/[.06]" aria-label={`Bids for ${assetLabel}`}>
            {bids.map((b) => {
              const incoming=b.proposal.assets.filter(x=>x.from===b.teamId);
              const summary=incoming.map(x=>(x.kind==='PLAYER'||x.kind==='DRAFT_RIGHTS')?labels[x.playerId]??x.playerId:x.kind==='PICK'?labels[x.pickId]??x.pickId:`$${x.amount.toLocaleString('en-US')} cash`).join(', ');
              return <li key={`${b.teamId}:${b.tick}`} className="grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)] items-center gap-x-2.5 gap-y-1 px-3 py-2.5 sm:grid-cols-[2.75rem_minmax(0,1fr)_auto]">
                <span className="self-start rounded border border-white/10 bg-white/[.04] px-1.5 py-1 text-center font-mono text-xs font-semibold">{b.teamId}</span>
                <div className="min-w-0"><p className="break-words text-xs leading-relaxed text-soft">{summary||'No outgoing assets listed'}</p><p className="mt-0.5 text-[10px] text-muted">{incoming.length} asset{incoming.length===1?'':'s'}{b.sweetened&&<span className="ml-2 rounded bg-sage/10 px-1.5 py-0.5 text-sage">+ 2nd-round sweetener</span>}</p></div>
                <Link className="col-start-2 justify-self-start rounded px-1 py-1 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-soft sm:col-auto sm:justify-self-end" aria-label={`Review ${b.teamId} bid for ${assetLabel} on trade board`} href={`/trades?teams=${b.proposal.teams.join(',')}&proposal=${encodeURIComponent(JSON.stringify(b.proposal))}`}>Review</Link>
              </li>;
            })}
          </ul>
        </li>;
      })}
    </ul>
    {error && <p role="alert" className="mt-2 text-sm text-brick">{error}</p>}
  </section>;
}
