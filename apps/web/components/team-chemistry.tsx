import { displayText } from '../lib/format';
import Link from 'next/link';
import type { TeamChemistryDto } from '@nba/server/api';
import { PlayerPhoto } from './media';
import { Panel } from './ui';

const label=(value:string)=>value.toLowerCase().split('_').map(w=>w[0]!.toUpperCase()+w.slice(1)).join(' ');
const signed=(value:number)=>`${value>0?'+':''}${value.toFixed(1)}`;
const tone=(v:number)=>v>0?'text-sage':v<0?'text-brick':'text-muted';

export function TeamChemistryPanel({data}:{data:TeamChemistryDto|null}){
  const state=data?.state,names=new Map(state?.graph.nodes.map(p=>[p.id,p.name])??[]);
  const known=state?.graph.nodes.filter(p=>p.personalityKnown||p.archetype)??[];
  const unknown=state?.graph.nodes.filter(p=>!(p.personalityKnown||p.archetype))??[];
  const node=(p:NonNullable<typeof state>['graph']['nodes'][number])=><li key={p.id} className="flex items-center gap-2.5 rounded-[var(--radius-control)] border border-white/[.06] bg-white/[.02] px-2.5 py-2">
    <PlayerPhoto id={p.id} name={p.name} size={28} />
    <span className="min-w-0 flex-1"><Link className="block truncate text-sm font-medium" href={`/players/${encodeURIComponent(p.id)}`}>{p.name}</Link>
      <span className="block truncate text-[11px] text-muted">{p.archetype?label(p.archetype):p.personalityKnown?'No dominant pattern':'Personality unavailable'} · {p.highUsage===null?'usage unavailable':p.highUsage?'high usage':'standard usage'}</span></span>
    {p.highUsage&&<span className="flex-none rounded-full bg-ochre/15 px-2 text-[10px] font-semibold uppercase leading-5 tracking-wider text-ochre">Usage</span>}
  </li>;
  return <Panel title="Locker-room chemistry" note={state?`Weekly snapshot · ${state.date}`:'Weekly evidence unavailable'}>
    <div className="px-5 pb-5">
    {!state?<p className="panel-note">Chemistry unavailable until a weekly regular-season boundary records a baseline. Opening this page does not create evidence.</p>:<>
      <div className="grid items-center gap-x-8 gap-y-4 md:grid-cols-[auto_minmax(0,1fr)]">
        <div><p className="font-display text-5xl leading-none tabular-nums text-fg">{state.score.toFixed(1)}<span className="ml-1 font-sans text-sm text-muted">/ 100</span></p>
          <p className="mt-2 text-xs text-muted">{state.score>=80?'Connected':state.score<=30?'Fractured':'Building chemistry'} · this week <span className={tone(state.delta.total)}>{signed(state.delta.total)}</span></p></div>
        <div className="min-w-0">
          <div role="meter" aria-label="Recorded team chemistry" aria-valuemin={0} aria-valuemax={100} aria-valuenow={state.score} className="relative h-2.5 rounded-full" style={{background:'linear-gradient(90deg, rgba(190,124,112,.45) 0 30%, rgba(255,255,255,.08) 30% 80%, rgba(143,169,143,.45) 80% 100%)'}}>
            <span aria-hidden="true" className="absolute top-1/2 h-4 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fg shadow-[0_0_0_3px_rgba(0,0,0,.4)]" style={{left:`${Math.min(100,Math.max(0,state.score))}%`}} />
          </div>
          <div className="mt-1.5 flex justify-between text-[10px] uppercase tracking-wider text-faint"><span>Fractured ≤30</span><span>No game effect between 31 and 79</span><span>Connected ≥80</span></div>
          <p className="mt-2 text-xs text-soft">{state.score>=80?'Game effect: sharper passing and help defense':state.score<=30?'Game effect: clutch shooting and switches suffer':'Neutral zone: chemistry has no effect on games right now.'}</p>
        </div>
      </div>
      <dl className="mt-5 flex flex-wrap gap-2 text-xs">{[['Starter continuity',state.delta.continuity],['Starter trades',state.delta.departures],['Results streak',state.delta.streak],['Usage clique feud',state.delta.feud]].map(([name,value])=><div key={name as string} className="flex items-center gap-2 rounded-full border border-white/[.06] bg-white/[.03] px-3 py-1"><dt className="text-muted">{name}</dt><dd className={`m-0 font-mono text-xs font-semibold leading-5 tabular-nums ${tone(value as number)}`}>{signed(value as number)}</dd></div>)}</dl>
      <p className="mt-3 text-xs text-muted">Streak: {state.streak?`${state.streak.length} ${state.streak.kind==='WIN'?(state.streak.length===1?'win':'wins'):(state.streak.length===1?'loss':'losses')}`:'Unavailable'} · Starters: {state.starters?state.starters.map(id=>names.get(id)??id).join(', '):'Unavailable'}.</p>
      {state.tradedStarterIds.length>0&&<p className="mt-2 text-xs text-muted">Proven starter departures this week: {state.tradedStarterIds.map(id=>names.get(id)??id).join(', ')}.</p>}
      {state.graph.feudPlayerIds.length>=2&&<p className="mt-3 rounded-[var(--radius-control)] border border-ochre/30 bg-ochre/10 p-3 text-sm">Usage Clique Feud · {state.graph.feudPlayerIds.map(id=>names.get(id)??id).join(', ')} · −1.5 per observed week</p>}
      <div className="mt-6 flex flex-wrap items-baseline justify-between gap-2"><h3 className="m-0 text-xs font-semibold uppercase tracking-[0.14em] text-muted">Personality cliques</h3><span className="text-xs text-muted">{state.graph.edges.length} compatibility {state.graph.edges.length===1?'link':'links'}</span></div>
      {known.length>0&&<ul aria-label="Clique players" className="mt-3 grid list-none gap-2 p-0" style={{gridTemplateColumns:'repeat(auto-fill, minmax(min(100%, 14rem), 1fr))'}}>{known.map(node)}</ul>}
      {state.graph.edges.length>0&&<ul className="mt-3 flex list-none flex-wrap gap-2 p-0 text-xs">{state.graph.edges.map(e=><li key={`${e.a}:${e.b}`} className="rounded-full border border-white/[.08] px-3 py-1 text-soft">{names.get(e.a)} ↔ {names.get(e.b)} · {label(e.kind)}</li>)}</ul>}
      {unknown.length>0&&<details className="mt-3 text-xs"><summary className="cursor-pointer text-muted">{known.length?`${unknown.length} more players without personality data`:`Personality data isn’t available for this roster yet (${unknown.length} players)`}</summary>
        <ul aria-label={known.length?'Players without personality data':'Clique players'} className="mt-3 grid list-none gap-2 p-0" style={{gridTemplateColumns:'repeat(auto-fill, minmax(min(100%, 14rem), 1fr))'}}>{unknown.map(node)}</ul></details>}
      {state.notes.length>0&&<ul aria-label="Missing chemistry evidence" className="mt-3 space-y-1 text-xs text-muted">{state.notes.map(note=><li key={note}>{note}</li>)}</ul>}
    </>}
    {data&&<details className="mt-4 text-xs text-muted"><summary className="cursor-pointer">How chemistry is measured</summary><div className="mt-2 space-y-2">{data.notes.map(note=><p key={note}>{displayText(note)}</p>)}<p className="text-faint">Method: {displayText(data.method)}</p></div></details>}
    </div>
  </Panel>;
}
