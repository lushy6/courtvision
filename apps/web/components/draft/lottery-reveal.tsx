'use client';
import { useEffect, useState } from 'react';
import type { DraftLotteryDto } from '@nba/server/api';
import { TeamLogo } from '../media';

export function LotteryReveal({ seeds }: { seeds: DraftLotteryDto['seeds'] }) {
  const order = [...seeds].sort((a, b) => b.pickNumber - a.pickNumber);
  const [revealed, setRevealed] = useState(0), [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setRevealed(order.length); setPlaying(false); return; }
    const timer = setInterval(() => setRevealed(count => Math.min(order.length, count + 1)), 1000);
    return () => clearInterval(timer);
  }, [playing, order.length]);
  useEffect(() => { if (revealed === order.length) setPlaying(false); }, [revealed, order.length]);
  const current = revealed ? order[revealed - 1] : null;
  return <section className="panel" aria-label="Saved lottery reveal">
    <header className="panel-heading"><h2>Lottery reveal</h2><p>Replay the saved draw</p></header>
    <div className="lottery-reveal-stage" aria-live="polite" aria-atomic="true">
      {current ? <div key={current.pickNumber} className="lottery-reveal-card"><span className="lottery-reveal-number">No. {current.pickNumber}</span><TeamLogo id={current.teamId} size={72} /><strong>{current.name}</strong><span className="text-sm text-muted">Original team · {current.wins}–{current.losses}</span></div> : <p className="text-muted">From the final lottery position to No. 1.</p>}
    </div>
    <div className="flex flex-wrap items-center gap-3 px-5 pb-5"><button type="button" disabled={playing || !order.length} onClick={() => { setRevealed(0); setPlaying(true); }}>{revealed ? 'Replay reveal' : 'Watch reveal'}</button><button type="button" disabled={!playing} onClick={() => { setRevealed(order.length); setPlaying(false); }}>Show final result</button><span className="text-xs text-muted">Presentation only · the result stays unchanged</span></div>
  </section>;
}
