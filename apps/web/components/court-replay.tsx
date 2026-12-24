'use client';
import { useEffect, useId, useMemo, useState } from 'react';
import type { CourtEvent, CourtReplayDto } from '@nba/server/api';
import { courtPoint, cursorState, elapsedDs, nextCursor, orderedEvents, periodStart, playbackDelay, qualifies, replayTimer, REPLAY_SPEEDS, type ReplayFilter, type ReplaySpeed } from '../lib/court-replay';
import { formatClock } from './court-viewer';
import { floorPlacement, type CourtFloor } from '../lib/court-floors';

export interface CourtReplayProps {data:CourtReplayDto|null;home:{id:string;name:string};away:{id:string;name:string};players:{id:string;name:string}[];message?:string|undefined;active?:boolean;sourceLabel?:string;floor?:CourtFloor|undefined}
const periodName=(p:number)=>p<=4?`Q${p}`:`OT${p-4}`;
const emptyFilter:ReplayFilter={mode:'scoring',team:'',player:'',period:null};
export function CourtReplay({data,home,away,players,message,active=true,sourceLabel,floor}:CourtReplayProps){
  const uid=useId(),events=useMemo(()=>orderedEvents(data?.events??[]),[data]);
  const [cursor,setCursor]=useState(-1),[filter,setFilter]=useState<ReplayFilter>(emptyFilter),[speed,setSpeed]=useState<ReplaySpeed>(1),[playing,setPlaying]=useState(false),[ended,setEnded]=useState(false);
  const names=new Map(players.map(p=>[p.id,p.name]));
  const periods=Math.max(4,data?.periods??4),start=filter.period===null?-1:periodStart(events,filter.period),end=filter.period===null?events.length-1:periodStart(events,filter.period+1);
  const frame=cursorState(events,cursor,filter.period??1),current=events[cursor];
  const terminalPeriod=filter.period??periods;
  if(ended||speed==='instant'){frame.period=terminalPeriod;frame.clockDs=0;frame.shotClockDs=null;}
  useEffect(()=>{setCursor(-1);setFilter(emptyFilter);setPlaying(false);setEnded(false);},[data?.gameId]);
  useEffect(()=>{if(!active)setPlaying(false);},[active]);
  useEffect(()=>{
    if(!playing||!active||speed==='instant'||!data||document.visibilityState==='hidden')return;
    const next=nextCursor(events,cursor,1,filter);
    const finish=()=>{setCursor(end);setEnded(true);setPlaying(false);};
    const delay=next===null?Math.max(0,elapsedDs(terminalPeriod,0)-elapsedDs(frame.period,frame.clockDs))*100/speed:playbackDelay(current&&current.period>=(filter.period??1)?current:undefined,events[next]!,speed,filter.period??1);
    const cancel=replayTimer(delay,()=>{if(next===null)finish();else{setCursor(next);setEnded(false);}});
    const hide=()=>{if(document.visibilityState==='hidden'){cancel();setPlaying(false);}};
    document.addEventListener('visibilitychange',hide);
    return ()=>{cancel();document.removeEventListener('visibilitychange',hide);};
  },[playing,active,speed,data,events,cursor,filter,end,terminalPeriod,frame.period,frame.clockDs]);
  function seek(value:number){setPlaying(false);setEnded(false);setCursor(Math.min(end,Math.max(start,value)));}
  function jump(period:number|null){setPlaying(false);setEnded(false);setFilter(f=>({...f,period}));setCursor(speed==='instant'?(period===null?events.length-1:periodStart(events,period+1)):(period===null?-1:periodStart(events,period)));}
  function changeFilter(next:Partial<ReplayFilter>){setPlaying(false);setFilter(f=>({...f,...next}));}
  function step(direction:1|-1){const next=nextCursor(events,cursor,direction,filter);if(next!==null)seek(next);else if(direction===-1)seek(start);else{seek(end);setEnded(true);}}
  const markers=events.flatMap((event,index)=>{
    if(index>cursor||!qualifies(event,filter))return [];
    const point=data?courtPoint(data.gameId,event,home.id):null;return point?[{event,index,point}]:[];
  });
  const visibleCurrent=current&&qualifies(current,filter)?current:null;
  const description=(event:CourtEvent)=>`${event.type==='TURNOVER'?'TURNOVER':event.points>0?`MADE (${event.points} PTS)`:event.type==='SHOT'||event.type==='FREE_THROW'?'MISSED':`SCORE (${event.points} PTS)`} · ${names.get(event.playerId??'')??event.playerId??'Player unavailable'} · ${event.zone??'location unavailable'}`;
  return <section className="court-replay" aria-label="Full-court recorded replay">
    <div className="court-replay-score" aria-label="Replay scoreboard"><div><span className="court-away-dot"/> {away.id} · {away.name}<strong>{data?frame.away:'—'}</strong></div><div className="court-replay-clock"><strong>{data?`${periodName(frame.period)} · ${formatClock(frame.clockDs)}`:'Clock unavailable'}</strong><small>Shot clock: {frame.shotClockDs===null?'Unavailable':(frame.shotClockDs/10).toFixed(1)}</small></div><div><span className="court-home-dot"/> {home.id} · {home.name}<strong>{data?frame.home:'—'}</strong></div></div>
    <p className="court-replay-note">94 × 50 ft · Away attacks left · Home attacks right to · fixed ends through every quarter and overtime</p>
    <svg className="court-replay-svg" viewBox="0 0 94 50" role="img" aria-label="Horizontal 94 by 50 foot basketball court; shot and turnover locations are illustrative">
      {floor?<image href={floor.src} {...floorPlacement(floor)} preserveAspectRatio="none"/>:<>
      <rect x="0.3" y="0.3" width="93.4" height="49.4" rx=".4" fill="#11161e" stroke="#8190a5" strokeWidth=".25"/><path d="M47 .3V49.7" stroke="#596679" strokeWidth=".2"/><circle cx="47" cy="25" r="6" fill="none" stroke="#596679" strokeWidth=".2"/>
      {[false,true].map(right=><g key={String(right)} transform={right?'translate(94 50) rotate(180)':undefined} fill="none" stroke="#8190a5" strokeWidth=".2"><rect x=".3" y="17" width="18.7" height="16"/><circle cx="19" cy="25" r="6"/><path d="M.3 3H14.2 A23.75 23.75 0 0 1 14.2 47 H.3"/><path d="M5.25 21 A4 4 0 0 1 5.25 29"/><path d="M4 22V28" stroke="#e1e7f0" strokeWidth=".35"/><circle cx="5.25" cy="25" r=".75" stroke="#d7a36c" strokeWidth=".3"/></g>)}</>}
      <text x="24" y="47" textAnchor="middle" fill="#9ebce8" fontSize="1.6">{away.id}</text><text x="70" y="3.5" textAnchor="middle" fill="#f4b57e" fontSize="1.6">{home.id}</text>
      {markers.map(({event,index,point})=><g key={`${event.seq}:${index}`} transform={`translate(${point.x} ${point.y})`} className={index===cursor&&speed!=='instant'?'court-replay-active':''} opacity={index===cursor?1:.38} color={event.teamId===home.id?'#f4b57e':'#9ebce8'}><title>{periodName(event.period)} {formatClock(event.clockDs)} · {description(event)} · {point.zone} · illustrative location</title>{event.type==='TURNOVER'?<path d="M0 -.85 .85 0 0 .85 -.85 0Z" fill="none" stroke="currentColor" strokeWidth=".3"/>:event.made||event.points>0?<circle r=".58" fill="currentColor"/>:<path d="M-.6 -.6 .6 .6 M-.6 .6 .6 -.6" stroke="currentColor" strokeWidth=".3"/>}{index===cursor&&speed!=='instant'&&<circle className="court-replay-ring" r="1.25" fill="none" stroke="currentColor" strokeWidth=".2"/>}</g>)}
    </svg>
    {!data?<p role="status" className="panel-note">{message??'Court replay unavailable: no complete stored events or verified replay evidence.'}</p>:<>
      <div className="court-replay-controls">
        <button type="button" disabled={speed==='instant'} onClick={()=>step(-1)} aria-label="Previous qualifying play">Previous play</button>
        <button type="button" disabled={speed==='instant'||!events.length} aria-pressed={playing} onClick={()=>{if(ended||cursor>=end){setCursor(start);setEnded(false);}setPlaying(p=>!p);}}>{playing?'Pause':'Play'}</button>
        <button type="button" disabled={speed==='instant'} onClick={()=>step(1)} aria-label="Next qualifying play">Step</button>
        <label htmlFor={`${uid}-mode`}>Plays</label><select id={`${uid}-mode`} value={filter.mode} onChange={e=>changeFilter({mode:e.target.value as ReplayFilter['mode']})}><option value="scoring">Scoring Plays Only</option><option value="all">All Shots / Turnovers</option></select>
        <label htmlFor={`${uid}-speed`}>Speed</label><select id={`${uid}-speed`} value={speed} onChange={e=>{const value=e.target.value==='instant'?'instant':Number(e.target.value) as ReplaySpeed;setSpeed(value);setPlaying(false);setEnded(value==='instant');if(value==='instant')setCursor(end);}}>{REPLAY_SPEEDS.map(s=><option key={s} value={s}>{s==='instant'?'Instant / Full Game Shot Chart':`${s}x`}</option>)}</select>
      </div>
      <div className="court-replay-controls" role="group" aria-label="Quarter jumps"><button type="button" aria-pressed={filter.period===null} onClick={()=>jump(null)}>All</button>{Array.from({length:periods},(_,i)=>i+1).map(p=><button key={p} type="button" aria-pressed={filter.period===p} onClick={()=>jump(p)}>{periodName(p)}</button>)}</div>
      <div className="court-replay-controls"><label htmlFor={`${uid}-team`}>Team</label><select id={`${uid}-team`} value={filter.team} onChange={e=>changeFilter({team:e.target.value})}><option value="">Both teams</option><option value={away.id}>{away.id} · {away.name}</option><option value={home.id}>{home.id} · {home.name}</option></select><label htmlFor={`${uid}-player`}>Player</label><select id={`${uid}-player`} value={filter.player} onChange={e=>changeFilter({player:e.target.value})}><option value="">All players</option>{[...new Map([...players,...events.flatMap(e=>e.playerId?[{id:e.playerId,name:names.get(e.playerId)??e.playerId}]:[])].map(p=>[p.id,p])).values()].sort((a,b)=>a.name.localeCompare(b.name)).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
      <div className="court-replay-banner" aria-live={playing?'off':'polite'}>{visibleCurrent?description(visibleCurrent):ended?'End of selected period/game':current?'Current event hidden by filters · scoreboard includes every event':'Opening tip · 12:00 Q1'}</div>
    </>}

    {data&&<><label className="court-replay-note" htmlFor={`${uid}-timeline`}>Timeline · {cursor<0?'Opening tip':`${cursor+1} / ${events.length} recorded events`} · {markers.length} visible markers</label><input id={`${uid}-timeline`} className="court-replay-timeline" type="range" min={start} max={Math.max(start,end)} step={1} value={cursor} disabled={speed==='instant'||start===end} aria-label="Replay timeline" aria-valuetext={`${periodName(frame.period)} ${formatClock(frame.clockDs)}, ${away.id} ${frame.away}, ${home.id} ${frame.home}`} onChange={e=>seek(Number(e.target.value))}/></>}
    <p className="court-replay-note">Illustrative placements from recorded zones, never tracking coordinates. A coarse THREE zone uses a deterministic corner/above-break illustration, not inferred shot-location evidence. Turnover markers use illustrative midcourt positions. Unknown zones have no marker. ● make · × miss · ◇ turnover. Filters never remove scoring from the scoreboard.</p>
    {data&&<p className="court-replay-note">Source: {sourceLabel??(data.source==='STORED_EVENTS'?'complete stored event history':'verified deterministic replay from saved GameSimInput')}. Seeking and playback use only this loaded history; no franchise advancement.</p>}
  </section>;
}
