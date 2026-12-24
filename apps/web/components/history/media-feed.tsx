'use client';
import { useEffect, useRef, useState } from 'react';
import type { MediaFeedDto, MediaPersona } from '@nba/server/api';
import { refreshMedia } from '../../app/media/actions';
const LABELS:Record<MediaPersona,string>={NATIONAL_INSIDER:'National insider',ANALYTICAL_INSIDER:'Analytical insider',LOCAL_BEAT_WRITER:'Local beat',PLAYER_SOCIAL:'Player social'};
const MORALE_BANDS: Record<string, string> = {
  ECSTATIC: 'Ecstatic', HAPPY: 'Happy', CONTENT: 'Content', UNSETTLED: 'Unsettled', UNHAPPY: 'Unhappy', FURIOUS: 'Furious',
};

function sourceLabel({ kind, id }: MediaFeedDto['posts'][number]['source']): string {
  if (kind === 'TRANSACTION') return 'League transaction log';
  if (kind === 'INBOX') return 'Franchise inbox';
  const morale = /^morale:band:[^:]+:([A-Z_]+):\d{4}-\d{2}-\d{2}$/.exec(id);
  if (morale) {
    const band = MORALE_BANDS[morale[1]!];
    return band ? `Player morale update · ${band}` : 'Player morale update';
  }
  if (id.startsWith('trade_request:stage:')) return 'Trade request update';
  if (id.startsWith('star-public-fine:')) return 'League fine record';
  return 'Franchise event log';
}
export function MediaFeed({initial}:{initial:MediaFeedDto}){
  const[feed,setFeed]=useState(initial),[filter,setFilter]=useState<MediaPersona|'ALL'>('ALL'),[auto,setAuto]=useState(true),[pending,setPending]=useState(false),[error,setError]=useState('');
  const busy=useRef(false);
  async function update(){
    if(busy.current)return;busy.current=true;setPending(true);
    try{const result=await refreshMedia();if('feed'in result){setFeed(result.feed);setError('');}else setError(result.error);}catch{setError('Media feed unavailable.');}finally{busy.current=false;setPending(false);}
  }
  useEffect(()=>{
    if(!auto)return;
    void update();
    const timer=setInterval(()=>{if(document.visibilityState==='visible')void update();},15000);
    return()=>clearInterval(timer);
  },[auto]);
  const posts=feed.posts.filter(p=>filter==='ALL'||p.persona===filter);
  return <>
    <div className="feed-toolbar"><label className="toolbar-field">Show <select value={filter} onChange={e=>setFilter(e.target.value as typeof filter)} className="feed-persona-select"><option value="ALL">All personas</option>{Object.entries(LABELS).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
      <label className="toolbar-toggle"><input type="checkbox" role="switch" checked={auto} onChange={e=>setAuto(e.target.checked)}/>Auto-refresh (15s)</label><button disabled={pending} onClick={()=>void update()} className="rounded bg-white/10 px-3 py-2">{pending?'Refreshing…':'Refresh feed'}</button>
    </div>
    <p className="mt-3 text-xs text-muted">Coverage generated from events in your franchise.</p>
    {error&&<p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
    <section aria-label="Insider feed" className="mt-5 grid gap-4 lg:grid-cols-2">
      {posts.map(p=><article key={p.id} className="rounded-xl border border-white/10 bg-white/[.03] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">{p.author}</h2><time dateTime={p.date} className="text-xs tabular-nums text-muted">{p.date}</time></div>
        <p className="mt-1 text-xs text-ochre">{LABELS[p.persona]}{p.teamId?` · ${p.teamId}`:''}</p><p className="mt-3 text-sm leading-relaxed">{p.text}</p>
        <p className="mt-3 border-t border-line pt-2 text-xs text-muted">Source · {sourceLabel(p.source)}</p>
      </article>)}
    </section>
    {!posts.length&&<p className="mt-5 rounded border border-white/10 p-5 text-sm text-muted">No supported posts for this filter yet. Refresh after recorded league activity.</p>}
  </>;
}
