'use client';
import { useRef, useState } from 'react';
import Link from 'next/link';
import type { ExecutiveProfileDto } from '@nba/server/api';
import { armAchievementAudio, playAchievementChime } from '../../lib/achievement-sound';
import { useDialogFocus } from '../game/use-dialog-focus';
import { executiveAction } from '../../app/menu/executive/actions';
import { AchievementBadge, TIER_COLOR, tierColor } from './achievement-badge';

const METRIC_GROUPS: [string,string[]][]=[
  ['Results',['championships','finalsAppearances','executiveOfYear','playoffSeriesWins','gameSevenWins','sixtyWinSeasons']],
  ['Transactions',['trades','threeTeamTrades','fourTeamTrades','signings','supermaxSignings','draftPicks','secondRoundAllStars']],
  ['Team-building',['luxuryTaxPaid','seasonsAboveSecondApron','programsCompleted','badgesUnlocked','gLeagueGraduates','atoWinners']],
];
const HERO_KEYS=new Set(['championships','finalsAppearances']);
const LABEL: Record<string,string>=Object.fromEntries([['championships','Championships'],['finalsAppearances','Finals appearances'],['executiveOfYear','Executive of the Year'],['regularWins','Regular-season wins'],['regularLosses','Regular-season losses'],['playoffWins','Playoff wins'],['playoffLosses','Playoff losses'],['playoffSeriesWins','Playoff series wins'],['gameSevenWins','Game 7 wins'],['sixtyWinSeasons','60-win seasons'],['trades','Trades executed'],['threeTeamTrades','Three-team trades'],['fourTeamTrades','Four-team trades'],['draftPicks','Draft picks made'],['secondRoundAllStars','Second-round All-Stars drafted'],['signings','Free agents signed'],['supermaxSignings','Supermaxes signed'],['luxuryTaxPaid','Luxury tax paid ($)'],['seasonsAboveSecondApron','Seasons above second apron'],['programsCompleted','Skill programs completed'],['badgesUnlocked','Badges unlocked'],['gLeagueGraduates','Development League graduates'],['atoWinners','Clutch ATO winners']]);
export function ExecutiveProfile({ initial }: { initial: ExecutiveProfileDto }) {
  const [profile,setProfile]=useState(initial),[pending,setPending]=useState(false),[error,setError]=useState(''),[selected,setSelected]=useState<string|null>(null),[toast,setToast]=useState<string|null>(null);
  const dialog=useRef<HTMLDivElement>(null);useDialogFocus(selected!==null,dialog);
  const achievement=profile.achievements.find(a=>a.id===selected);
  async function action(kind:'sync'|'claim'|'reset',id?:string) {
    armAchievementAudio();setPending(true);setError('');
    try {
      const result=await executiveAction(kind,id);
      if('error'in result){setError(result.error);return;}
      setProfile(result.profile);
      const changed=kind==='claim'&&result.claimed?[id!]:result.unlocked??[];
      const first=result.profile.achievements.find(a=>a.id===changed[0]);
      if(first){setToast(`${kind==='claim'?'Claimed':'Unlocked'}: ${first.name}${changed.length>1?` +${changed.length-1} more`:''}`);playAchievementChime(['first_banner','back_to_back','three_peat','seventy_three','cinderella','fo_fo','apron_survivor','fiscal_restraint','homegrown_five','process','close_shave'].includes(first.id)?'Platinum':first.tier);}
      if(kind==='reset'){setSelected(null);setToast(null);}
    } catch {setError('Executive profile is unavailable. Earned history has not been reset.');}
    finally{setPending(false);}
  }
  async function exportProfile(){
    const response=await fetch('/menu/executive/export');if(!response.ok){setError('Export unavailable.');return;}
    const blob=await response.blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='courtvision-executive.json';a.click();URL.revokeObjectURL(url);
  }
  const metric=(key:string)=>{const v=profile.metrics[key];return v===null||v===undefined?null:v;};
  const fmt=(key:string,v:number)=>key==='luxuryTaxPaid'?`$${(v/1e6).toFixed(1)}M`:v.toLocaleString();
  const record=(w:string,l:string)=>metric(w)!==null&&metric(l)!==null?`${metric(w)}–${metric(l)}`:null;
  const hero=[['Championships',metric('championships')?.toLocaleString()??null],['Finals',metric('finalsAppearances')?.toLocaleString()??null],['Regular season',record('regularWins','regularLosses')],['Playoffs',record('playoffWins','playoffLosses')]].filter((h):h is [string,string]=>h[1]!==null);
  const unlocked=profile.achievements.filter(a=>a.earnedAt).length;
  const back=()=>{if(window.history.length>1)window.history.back();else window.location.assign('/menu');};
  return <main id="main" className="mx-auto max-w-6xl px-5 py-10">
    <button type="button" onClick={back} className="press mb-6 inline-flex items-center gap-1.5 rounded-full btn-glass px-3 py-1.5 text-sm text-soft hover:text-fg">Back</button>
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div><p className="eyebrow">CourtVision · Lifetime front office</p><h1 className="mt-2 font-display text-5xl uppercase">Executive Profile</h1>
        <p className="mt-2 text-xs text-muted">{profile.lineages} credited franchise {profile.lineages===1?'lineage':'lineages'} · shared across all your saves</p></div>
      <div className="flex flex-wrap items-center gap-2 text-sm"><Link href="/gm" className="px-2 text-soft">In-save GM ledger</Link><button onClick={()=>void exportProfile()} className="press rounded-full btn-glass px-4 py-2">Export profile</button><button disabled={pending} onClick={()=>void action('sync')} className="press rounded-full bg-fg px-4 py-2 font-medium text-bg disabled:opacity-40">{pending?'Working…':'Sync loaded franchise'}</button></div>
    </div>
    {profile.profileId==='unavailable'&&<p role="alert" className="mt-3 text-sm text-brick">Lifetime profile unavailable. The original file has not been reset. Export recovery is available below when the service is connected.</p>}
    {error&&<p role="alert" className="mt-3 text-sm text-brick">{error}</p>}
    {hero.length>0&&<section aria-label="Career summary" className="ui-glass mt-6 grid grid-cols-2 divide-white/10 rounded-2xl border border-white/10 bg-white/[.03] md:grid-cols-4 md:divide-x">{hero.map(([label,value])=><div key={label} className="px-6 py-5"><p className="text-xs uppercase tracking-[0.14em] text-muted">{label}</p><p className="mt-1 font-display text-4xl tabular-nums text-fg">{value}</p></div>)}</section>}
    <section aria-label="Lifetime executive statistics" className="mt-4 grid gap-4 md:grid-cols-3">{METRIC_GROUPS.map(([title,keys])=>{const rows=keys.map(k=>[k,metric(k)] as const).filter((r):r is readonly [string,number]=>r[1]!==null&&!HERO_KEYS.has(r[0]));return rows.length===0?null:<div key={title} className="ui-glass rounded-xl border border-white/10 bg-white/[.02] p-5"><h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">{title}</h2><dl className="mt-3 space-y-2">{rows.map(([k,v])=><div key={k} className="flex items-baseline justify-between gap-4 text-sm"><dt className="text-soft">{LABEL[k]}</dt><dd className="m-0 font-mono text-sm font-medium tabular-nums text-fg">{fmt(k,v)}</dd></div>)}</dl></div>;})}</section>
    <div className="mt-10 flex flex-wrap items-end justify-between gap-3"><div><h2 className="font-display text-3xl uppercase">Trophy room</h2><p className="mt-1 text-sm text-muted">{profile.profileId==='unavailable'?'Trophy history unavailable.':`${unlocked} of ${profile.achievements.length} unlocked`} · Claiming is cosmetic.</p></div>
      <ul className="flex gap-3 text-xs text-muted">{Object.entries(TIER_COLOR).map(([t,c])=><li key={t} className="flex items-center gap-1.5"><span className="h-2 w-2 rounded-full" style={{background:c}} />{t}</li>)}</ul></div>
    <section aria-label="Achievements" className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{profile.achievements.map(a=>{const c=tierColor(a.tier),earned=!!a.earnedAt;return <button key={a.id} onClick={()=>setSelected(a.id)} className={`press ui-glass flex items-start gap-4 rounded-xl border p-4 text-left transition-colors duration-150 hover:bg-white/[.05] ${earned?'':'opacity-75'}`} style={{borderColor:earned?`${c}66`:'rgba(255,255,255,.08)',background:earned?`linear-gradient(135deg, ${c}14, transparent 60%)`:undefined}}>
      <AchievementBadge tier={a.tier} category={a.category} earned={earned} />
      <span className="min-w-0 flex-1"><span className="block text-[11px] font-semibold uppercase tracking-[0.12em]" style={{color:c}}>{a.tier} <span className="text-muted">· {a.category}</span></span><span className="mt-0.5 block font-semibold text-fg">{a.name}</span>
        <span className="mt-1 block text-xs text-muted">{a.claimedAt?'Claimed':earned?'Unlocked · Ready to claim':a.progress===null||a.progress===0?'Locked':`${a.progress.toLocaleString()} / ${a.target.toLocaleString()}`}</span>
        {a.progress!==null&&!earned&&<progress className="achievement-progress mt-2 h-1 w-full" style={{['--tier' as string]:c}} value={a.progress} max={a.target} aria-label={`${a.name} progress`} />}</span>
    </button>;})}</section>
    <details className="mt-8 text-sm text-muted"><summary>Profile storage and reset</summary><p className="mt-2">Lifetime history is kept outside franchise saves and survives save deletion. Export before resetting. Restore replaces the trophy room with an executive export and preserves the previous file as a recovery copy. Franchise saves are never changed.</p>
      <label className="mt-3 block">Restore executive export <input type="file" accept="application/json,.json" disabled={pending} onChange={async e=>{
        const file=e.target.files?.[0];e.target.value='';if(!file)return;
        if(file.size>16*1024*1024){setError('Export exceeds 16 MB.');return;}
        if(window.prompt('Type RESTORE EXECUTIVE PROFILE to replace lifetime history')!=='RESTORE EXECUTIVE PROFILE')return;
        setPending(true);setError('');try{const response=await fetch('/menu/executive/restore',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({confirmation:'RESTORE EXECUTIVE PROFILE',profile:JSON.parse(await file.text())})});const result=await response.json();if(!response.ok)setError(result.message??'Restore unavailable.');else{setProfile(result as ExecutiveProfileDto);setSelected(null);setToast(null);}}catch{setError('Restore unavailable.');}finally{setPending(false);}
      }}/></label>
      <button disabled={pending} className="mt-3 text-brick" onClick={()=>{if(window.prompt('Type RESET EXECUTIVE PROFILE to erase lifetime history')==='RESET EXECUTIVE PROFILE')void action('reset');}}>Reset lifetime profile</button></details>
    {achievement&&<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={()=>setSelected(null)}><div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="achievement-title" tabIndex={-1} onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape')setSelected(null);}} className="ui-glass max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-white/20 bg-[#17171b] p-6 shadow-2xl">
      <div className="flex items-center gap-4"><AchievementBadge tier={achievement.tier} category={achievement.category} earned={!!achievement.earnedAt} size={64} /><div><p className="text-xs font-semibold uppercase tracking-[0.12em]" style={{color:tierColor(achievement.tier)}}>{achievement.tier} · {achievement.category}</p><h2 id="achievement-title" className="mt-1 text-2xl font-semibold">{achievement.name}</h2></div></div>
      <p className="mt-4 text-sm">{achievement.description}</p>
      {achievement.progress!==null&&<p className="mt-3 text-sm text-soft">Progress {achievement.progress} / {achievement.target}</p>}
      <div className="mt-5 flex gap-3"><button disabled={pending||!achievement.earnedAt||!!achievement.claimedAt} onClick={()=>void action('claim',achievement.id)} className="rounded bg-white/10 px-4 py-2">{achievement.claimedAt?'Claimed':'Claim achievement'}</button><button onClick={()=>setSelected(null)}>Close</button></div>
    </div></div>}
    {toast&&<div role="status" aria-live="polite" className="ui-glass executive-toast fixed bottom-6 right-6 z-[60] max-w-sm rounded-xl border border-ochre/40 bg-[#19191eeF] p-4 shadow-2xl"><p>{toast}</p><button className="mt-2 text-xs text-muted" onClick={()=>setToast(null)}>Dismiss</button></div>}
  </main>;
}
