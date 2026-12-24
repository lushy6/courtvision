import { savedMetaColumns } from '../save/settingsMemo.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { createHash } from 'node:crypto';
import { buildLeagueCalendar } from '@nba/cba';
import { and, desc, eq, like, lte, or } from 'drizzle-orm';
import { inboxMessage, moraleEventLog, person, transactionLedger, type SaveHandle } from '@nba/schema';

export const MEDIA_LIMIT = 240;
export const MEDIA_PERSONAS = ['NATIONAL_INSIDER','ANALYTICAL_INSIDER','LOCAL_BEAT_WRITER','PLAYER_SOCIAL'] as const;
export type MediaPersona = typeof MEDIA_PERSONAS[number];
export interface MediaPost { id:string; date:string; persona:MediaPersona; author:string; teamId:string|null; playerId:string|null; text:string;
  source:{kind:'TRANSACTION'|'INBOX'|'WORLD_EVENT';id:string}; method:'RECORDED_EVENT_TEMPLATES_V1'; topic?:'DRAFT_RUMOR'; draftYear?:number }
export interface MediaFeedDto { version:1; through:string|null; posts:MediaPost[]; limit:number }
export interface MediaFact { date:string; source:MediaPost['source']; kind:string; teamId:string|null; playerId:string|null; playerName:string;
  players:number; picks:number; salaryDelta:number|null; subject:string|null; morale:number|null; stage?:string;preferredDestinations?:string[];fineAmount?:number }
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const short=(s:string)=>s.slice(0,700);
const privateTradeInbox=(source:MediaPost['source'])=>source.kind==='INBOX'&&/^world-inbox:trade_request:stage:.+:(?:PRIVATE_GRUMBLING|PRIVATE_REQUEST):\d{4}-\d{2}-\d{2}$/.test(source.id);
/** No simulation RNG, current roster inference, or invented evaluation is used by a template. */
export function mediaTemplates(f:MediaFact):MediaPost[]{
  const posts:MediaPost[]=[];
  const make=(persona:MediaPersona,author:string,text:string)=>posts.push({id:`media:${digest(`v1:${f.source.kind}:${f.source.id}:${persona}`)}`,date:f.date,persona,author,teamId:f.teamId,playerId:f.playerId,text:short(text),source:f.source,method:'RECORDED_EVENT_TEMPLATES_V1'});
  const team=f.teamId??'League';
  if(['TRADE','EXTEND','SIGN','RE_SIGN'].includes(f.kind)){
    const label=f.kind==='TRADE'?'trade':f.kind==='EXTEND'?'extension':'signing';
    make('NATIONAL_INSIDER','League Desk',`${team}: a ${label} is on the official transaction ledger. ${f.players} player${f.players===1?'':'s'} and ${f.picks} pick${f.picks===1?'':'s'} listed.`);
    make('ANALYTICAL_INSIDER','The Film Room',`${team} ${label} notebook: ${f.players} player entries, ${f.picks} pick entries${f.salaryDelta===null?'':`, recorded salary-book delta ${f.salaryDelta<0?'−':'+'}$${Math.abs(f.salaryDelta).toLocaleString('en-US')}`}. This is receipt accounting; scheme-fit, badge synergy and retrospective value are not established by this record.`);
  }else if(['G_LEAGUE_ASSIGN','CONVERT_TWO_WAY','DRAFT_PICK'].includes(f.kind)){
    make('LOCAL_BEAT_WRITER',`${team} Beat`,`${team} development desk: ${f.kind.replaceAll('_',' ').toLowerCase()} recorded${f.playerId?` for ${f.playerName}`:''}. The ledger confirms the move; playing-time and development outcomes are still to come.`);
  }else if(f.kind==='MORALE_BAND_CHANGED'&&f.morale!==null){
    make('LOCAL_BEAT_WRITER',`${team} Beat`,`${f.playerName}'s recorded morale has moved to ${f.morale.toFixed(1)}. A locker-room temperature check, not a new trade demand.`);
    if(f.morale<45){
      const variants=['The work continues. Looking for a rhythm.','Minutes on the floor. Plenty on the mind.','Keeping the routine. Waiting for the next chance.'];
      make('PLAYER_SOCIAL',`${f.playerName} · simulated social`,variants[parseInt(digest(f.source.id).slice(0,8),16)%variants.length]!);
    }
  }else if(f.kind==='STAR_PUBLIC_DEMAND_FINE'&&f.fineAmount!==undefined){
    make('NATIONAL_INSIDER','League Desk',`${f.playerName}: a $${f.fineAmount.toLocaleString('en-US')} player-paid fine has been assessed for a recorded public trade demand. This is a player assessment, not a team cash or cap charge.`);
  }else if(f.kind==='STAR_TRADE_DEMAND'&&f.preferredDestinations?.length){
    make('NATIONAL_INSIDER','League Desk',`${f.playerName}'s ${['PUBLIC_DEMAND','HOLDOUT'].includes(f.stage??'')?'public trade demand has recorded preferences':'representation has leaked a trade request'}. Preferred destinations: ${f.preferredDestinations.join(', ')}. Preferences were frozen from inspected legal packages; acceptance is not guaranteed. ${['PUBLIC_DEMAND','HOLDOUT'].includes(f.stage??'')?'Public-demand consequences are recorded separately.':'An agent leak carries no public-demand fine.'}`);
  }else if(f.kind==='TRADE_REQUEST_STAGE_CHANGED'&&['LEAKED','PUBLIC_DEMAND','HOLDOUT'].includes(f.stage??'')){
    make('NATIONAL_INSIDER','League Desk',`${f.playerName}: the recorded trade-request stage is ${f.stage!.replaceAll('_',' ').toLowerCase()}. No preferred destination, fine or new demand is inferred.`);
  }else if(f.kind==='INJURY'){
    make('NATIONAL_INSIDER','League Desk',`Recorded injury update: ${f.subject??'Details unavailable'}. Return timing and diagnosis are limited to the source message.`);
  }else if(['STAFF','OWNER','BOARD'].includes(f.kind)){
    make('LOCAL_BEAT_WRITER',`${team} Beat`,`From the recorded front-office inbox: ${f.subject??'Staff update'}. No additional coaching-seat or locker-room claim is inferred.`);
  }
  return posts;
}
function storedFeed(raw:unknown):MediaFeedDto{
  const empty:MediaFeedDto={version:1,through:null,posts:[],limit:MEDIA_LIMIT};
  if(!raw||typeof raw!=='object')return empty;
  const v=raw as MediaFeedDto;
  if(v.version!==1||!Array.isArray(v.posts)||v.posts.length>MEDIA_LIMIT||!(v.through===null||typeof v.through==='string'))return empty;
  if(v.posts.some(p=>!p||typeof p.id!=='string'||p.id.length>100||typeof p.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(p.date)||!MEDIA_PERSONAS.includes(p.persona)||typeof p.author!=='string'||p.author.length>250||typeof p.text!=='string'||p.text.length>700||!p.source||!['TRANSACTION','INBOX','WORLD_EVENT'].includes(p.source.kind)||typeof p.source.id!=='string'||p.source.id.length>300||p.method!=='RECORDED_EVENT_TEMPLATES_V1'))return empty;
  return {version:1,through:v.through,posts:v.posts,limit:MEDIA_LIMIT};
}
export function mediaFeedView(save:SaveHandle):MediaFeedDto{
  const meta=savedMetaColumns(save);
  const v=storedFeed(readNamespace(save,'mediaFeed'));
  return {...v,through:v.through&&v.through>meta.currentDate?meta.currentDate:v.through,posts:v.posts.filter(p=>p.date<=meta.currentDate)};
}

/** Saved insider reports can arrive in the inbox before the next media refresh. */
function draftRumorInboxPosts(save: SaveHandle, date: string): MediaPost[] {
  return save.db.select().from(inboxMessage).where(and(eq(inboxMessage.category, 'MEDIA'), lte(inboxMessage.date, date),
    or(like(inboxMessage.subject, '%draft rumor%'), like(inboxMessage.subject, '%draft rumour%'), like(inboxMessage.actions, '%"DRAFT_RUMOR"%'))))
    .orderBy(desc(inboxMessage.date), desc(inboxMessage.id)).all().flatMap<MediaPost>(row => {
      const source = { kind: 'INBOX' as const, id: row.id };
      const reference = row.actions.find(action => action.kind === 'DRAFT_RUMOR');
      if (privateTradeInbox(source) || (!reference && !/\bdraft rumou?rs?\b/i.test(row.subject))) return [];
      const payload = reference?.payload as { teamId?: unknown; draftYear?: number } | undefined;
      const draftYear = payload?.draftYear;
      return [{ id: `media:${digest(`v1:INBOX:${row.id}:DRAFT_RUMOR`)}`, date: row.date, persona: 'NATIONAL_INSIDER',
        author: row.from.slice(0, 250), teamId: typeof payload?.teamId === 'string' ? payload.teamId : null,
        playerId: null, text: short([row.subject.trim(), row.body.trim()].filter(Boolean).join(' — ')),
        source, method: 'RECORDED_EVENT_TEMPLATES_V1', topic: 'DRAFT_RUMOR', ...(draftYear === undefined ? {} : { draftYear }) }];
    }).slice(0, MEDIA_LIMIT);
}

export function draftRumorReports(save: SaveHandle, date: string): MediaPost[] {
  const posts = new Map(mediaFeedView(save).posts.filter(p => p.topic === 'DRAFT_RUMOR' && !privateTradeInbox(p.source)).map(p => [p.id, p]));
  for (const post of draftRumorInboxPosts(save, date)) posts.set(post.id, post);
  return [...posts.values()].filter(post => {
    const year = post.draftYear;
    return year === undefined || (Number.isInteger(year) && year >= 1901 && year <= 9999 && date <= buildLeagueCalendar(year - 1).keyDates.draftNight2);
  }).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)).slice(0, 5);
}

/** Consumer-side materialization only. The source ledgers and simulation state are never written. */
export function refreshMediaFeed(save:SaveHandle):MediaFeedDto{
  return save.sqlite.transaction(()=>{
    const meta=savedMetaColumns(save);
    const names=new Map(save.db.select({id:person.id,first:person.firstName,last:person.lastName}).from(person).all().map(p=>[p.id,`${p.first} ${p.last}`.trim()]));
    const facts:MediaFact[]=[];
    const base=(date:string,source:MediaPost['source'],kind:string,teamId:string|null,playerId:string|null):MediaFact=>({date,source,kind,teamId,playerId,playerName:playerId?names.get(playerId)??playerId:'A player',players:0,picks:0,salaryDelta:null,subject:null,morale:null});
    const receipts=save.db.select().from(transactionLedger).where(lte(transactionLedger.date,meta.currentDate)).orderBy(desc(transactionLedger.date),desc(transactionLedger.transactionId),desc(transactionLedger.id)).limit(MEDIA_LIMIT*3).all();
    // One transaction can have several team/sequence rows. One deterministic event per transaction.
    const unique=new Map<string,typeof receipts[number]>();
    for(const r of receipts){const key=`${r.type}:${r.transactionId}`;if(!unique.has(key)||r.teamId===meta.userTeamId)unique.set(key,r);}
    for(const r of unique.values())facts.push({...base(r.date,{kind:'TRANSACTION',id:`${r.type}:${r.transactionId}`},r.type,r.teamId,r.playerIds[0]??null),players:new Set(r.playerIds).size,picks:new Set(r.pickIds).size,salaryDelta:r.salaryDelta});
    for(const r of save.db.select().from(inboxMessage).where(lte(inboxMessage.date,meta.currentDate)).orderBy(desc(inboxMessage.date),desc(inboxMessage.id)).limit(MEDIA_LIMIT).all()){
      const source={kind:'INBOX' as const,id:r.id};if(privateTradeInbox(source))continue;
      facts.push({...base(r.date,source,r.category,meta.userTeamId,r.fromPersonId),subject:short(r.subject)});
    }
    for(const r of save.db.select().from(moraleEventLog).where(lte(moraleEventLog.date,meta.currentDate)).orderBy(desc(moraleEventLog.date),desc(moraleEventLog.id)).limit(MEDIA_LIMIT).all())facts.push({...base(r.date,{kind:'WORLD_EVENT',id:r.eventId},r.eventKind,r.teamId,r.playerId),morale:typeof r.payload?.morale==='number'&&Number.isFinite(r.payload.morale)&&r.payload.morale>=0&&r.payload.morale<=100?r.payload.morale:null,...(typeof r.payload?.stage==='string'?{stage:r.payload.stage}:{}),...(Array.isArray(r.payload?.preferredDestinations)&&r.payload.preferredDestinations.every(v=>typeof v==='string')?{preferredDestinations:r.payload.preferredDestinations as string[]}:{})});
    for(const f of facts)if(f.kind==='STAR_PUBLIC_DEMAND_FINE'){
      const receipt=save.db.select({payload:moraleEventLog.payload}).from(moraleEventLog).where(eq(moraleEventLog.eventId,f.source.id)).get();
      if(receipt?.payload?.payer==='PLAYER'&&typeof receipt.payload.amount==='number'&&Number.isFinite(receipt.payload.amount))f.fineAmount=receipt.payload.amount;
    }
    const posts=new Map(mediaFeedView(save).posts.filter(p=>!privateTradeInbox(p.source)).map(p=>[p.id,p]));
    for (const post of draftRumorInboxPosts(save, meta.currentDate)) posts.set(post.id, post);
    for(const f of facts)for(const p of mediaTemplates(f))if(!posts.has(p.id))posts.set(p.id,p);
    const next:MediaFeedDto={version:1,through:meta.currentDate,limit:MEDIA_LIMIT,posts:[...posts.values()].sort((a,b)=>b.date.localeCompare(a.date)||a.id.localeCompare(b.id)).slice(0,MEDIA_LIMIT)};
    // GATE-8: the feed lives in its own namespace row, not in the >1 MB settings document.
    if(JSON.stringify(readNamespace(save,'mediaFeed'))!==JSON.stringify(next))writeNamespace(save,'mediaFeed',next);
    return next;
  }).immediate();
}
