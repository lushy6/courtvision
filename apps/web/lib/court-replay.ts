import type { CourtEvent, CourtReplayDto, PlayByPlayDto } from '@nba/server/api';
export type CourtZone='RIM'|'PAINT'|'MID'|'MID-RANGE'|'THREE'|'CORNER_3'|'ABOVE_BREAK_3'|'FREE_THROW';
export type ReplaySpeed=1|2|4|8|16|'instant';
export const REPLAY_SPEEDS:ReplaySpeed[]=[1,2,4,8,16,'instant'];
export interface ReplayFilter {mode:'scoring'|'all';team:string;player:string;period:number|null}
export const periodLength=(period:number)=>period<=4?7200:3000;
export const elapsedDs=(period:number,clockDs:number)=>Math.min(period-1,4)*7200+Math.max(0,period-5)*3000+periodLength(period)-clockDs;
export function verifiedCourtReplay(data:PlayByPlayDto):CourtReplayDto{
  return {...data,source:'VERIFIED_REPLAY',events:data.events.map(e=>({seq:e.index,period:e.period,clockDs:e.clockDs,shotClockDs:Number.isFinite(e.shotClockDs)?e.shotClockDs:null,type:e.type,teamId:e.teamId,playerId:e.playerId??null,points:e.points,homeScore:e.homeScore,awayScore:e.awayScore,zone:e.type==='FREE_THROW'?'FREE_THROW':e.zone??null,made:e.made??(e.type==='FREE_THROW'?e.points>0:null),description:e.description}))};
}
/** Persisted sequence is authoritative, including same-clock events. Never mutate the received array. */
export const orderedEvents=(events:CourtEvent[])=>events.map((event,order)=>({event,order})).sort((a,b)=>a.event.seq-b.event.seq||a.order-b.order).map(r=>r.event);
export function qualifies(event:CourtEvent,filter:ReplayFilter){
  return (filter.period===null||event.period===filter.period)&&(!filter.team||event.teamId===filter.team)&&(!filter.player||event.playerId===filter.player)&&
    (filter.mode==='scoring'?event.points>0:['SHOT','FREE_THROW','TURNOVER'].includes(event.type));
}
export function nextCursor(events:CourtEvent[],cursor:number,direction:1|-1,filter:ReplayFilter):number|null{
  for(let i=cursor+direction;i>=0&&i<events.length;i+=direction)if(qualifies(events[i]!,filter))return i;
  return null;
}
export const periodStart=(events:CourtEvent[],period:number)=>{const next=events.findIndex(e=>e.period>=period);return next<0?events.length-1:next-1;};
export function cursorState(events:CourtEvent[],cursor:number,period=1){
  const active=events[cursor];if(active)return {home:active.homeScore,away:active.awayScore,period:Math.max(period,active.period),clockDs:active.period<period?periodLength(period):active.clockDs,shotClockDs:active.period<period?null:active.shotClockDs};
  return {home:0,away:0,period,clockDs:periodLength(period),shotClockDs:null};
}
export function playbackDelay(from:CourtEvent|undefined,to:CourtEvent,speed:ReplaySpeed,startPeriod=1){
  if(speed==='instant')return 0;
  const fromTime=from?elapsedDs(from.period,from.clockDs):elapsedDs(startPeriod,periodLength(startPeriod));
  return Math.max(0,elapsedDs(to.period,to.clockDs)-fromTime)*100/speed;
}
/** Cleanup is shared by pause, speed/filter changes, hidden tabs and unmount. */
export function replayTimer(delay:number,advance:()=>void){const timer=setTimeout(advance,delay);return ()=>clearTimeout(timer);}
function fraction(seed:string,salt:number){let n=(2166136261^salt)>>>0;for(let i=0;i<seed.length;i++)n=Math.imul(n^seed.charCodeAt(i),16777619)>>>0;return n/4294967296;}
/** Fixed ends: Home attacks right, Away attacks left through all regulation/OT periods. Coordinates are illustrative feet. */
export function courtPoint(gameId:string,event:CourtEvent,homeTeamId:string):{x:number;y:number;zone:string}|null{
  if(!event.teamId)return null;
  if(event.type==='TURNOVER')return {x:47+(fraction(`${gameId}:${event.seq}`,1)-.5)*20,y:7+fraction(`${gameId}:${event.seq}`,2)*36,zone:'Turnover location unavailable · marker at illustrative midcourt'};
  if(!event.zone)return null;
  const seed=`${gameId}:${event.seq}:${event.period}:${event.teamId}:${event.playerId}`,a=fraction(seed,1),b=fraction(seed,2),side=a<.5?-1:1;
  let x:number,y:number,zone=event.zone;
  // Work in left-basket coordinates (basket at 5.25,25); mirror both axes for the right basket.
  if(zone==='RIM'){const angle=a*2*Math.PI,r=.5+b*2.2;x=5.25+Math.cos(angle)*r;y=25+Math.sin(angle)*r;}
  else if(zone==='PAINT'){x=10+a*8;y=20+b*10;}
  else if(zone==='MID'||zone==='MID-RANGE'){x=12+a*7;y=25+side*(9+b*6);}
  else if(zone==='FREE_THROW'){x=19;y=24.4+b*1.2;}
  else if(zone==='CORNER_3'||zone==='THREE'&&a<.25){x=2+b*8;y=a<.125||zone==='CORNER_3'&&a<.5?1.5:48.5;zone=event.zone==='THREE'?'THREE (illustrative corner placement)':'CORNER_3';}
  else if(zone==='ABOVE_BREAK_3'||zone==='THREE'){const angle=(a-.5)*2.0,r=24.2+b*2;x=5.25+Math.cos(angle)*r;y=25+Math.sin(angle)*r;zone=event.zone==='THREE'?'THREE (illustrative above-break placement)':'ABOVE_BREAK_3';}
  else return null;
  return event.teamId===homeTeamId?{x:94-x,y:50-y,zone}:{x,y,zone};
}
