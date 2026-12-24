import { savedMetaColumns } from '../save/settingsMemo.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { buildLeagueCalendar, phaseAt, phaseInfo, type Trade } from '@nba/cba';
import { diffDays, type IsoDate } from '@nba/core';
import { and, desc, eq, inArray, lt, lte } from 'drizzle-orm';
import { contract, contractYear, game, inboxMessage, market, moraleEventLog, moraleState, person, promise, rosterSlot, tradeRequest, team, type SaveHandle } from '@nba/schema';
import { SaveReader } from '../save/readModel.js';
import { buildInspectBase, inspect, TradeError, type InspectBase } from '../transactions/tradeService.js';
import { processPublicDemandFines } from './consequences.js';

/** GATE-8 (user ruling 2026-11-15): bounded shopping per daily tick, top destinations only, staggered 3-week retries. */
export const DEMAND_INSPECTION_LIMIT=12;
/**
 * GATE-8: overall ratings move only on the weekly development tick (opening night + 7k, applied before this
 * hook on that date), so star eligibility is read once per development week per save, not every day.
 */
const overallMemo=new WeakMap<SaveHandle,{week:string;overall:Map<string,{overall:number;potential:number}|undefined>}>();
function weeklyOveralls(save:SaveHandle,cal:ReturnType<typeof buildLeagueCalendar>,date:string,ids:readonly string[]):Map<string,{overall:number;potential:number}>{
  const week=`${cal.keyDates.regularSeasonStart}:${Math.floor(diffDays(cal.keyDates.regularSeasonStart,date)/7)}`;
  let m=overallMemo.get(save);if(!m||m.week!==week){m={week,overall:new Map()};overallMemo.set(save,m);}
  const missing=ids.filter(id=>!m!.overall.has(id));
  if(missing.length){const r=new SaveReader(save).ratings(missing);for(const id of missing)m.overall.set(id,r.get(id));}
  const out=new Map<string,{overall:number;potential:number}>();for(const id of ids){const v=m.overall.get(id);if(v)out.set(id,v);}return out;
}
export const DEMAND_DESTINATION_POOL=8;
export const DEMAND_RETRY_DAYS=21;
/** Seeded-free stable stagger (0-6 extra days) so unhappy stars never all re-shop on the same day. */
export function demandRetryDays(playerId:string):number{let h=0x811c9dc5;for(let i=0;i<playerId.length;i++){h^=playerId.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}return DEMAND_RETRY_DAYS+h%7;}
interface Attempt {date:string;season:number;teamId:string}
function attempts(raw:unknown):Record<string,Attempt>{
  const root=raw as {version?:unknown;attempts?:unknown}|null;
  if(!root||root.version!==1||!root.attempts||typeof root.attempts!=='object'||Array.isArray(root.attempts))return {};
  return Object.fromEntries(Object.entries(root.attempts).filter(([,r])=>{const a=r as Attempt;return a&&typeof a.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(a.date)&&Number.isInteger(a.season)&&typeof a.teamId==='string';}));
}
/** GATE-8: legality inspections per weekly demand tick; a longer search pauses at its cursor and resumes next week. */
export const DEMAND_WEEKLY_INSPECTIONS=4;
interface Search {playerId:string;teamId:string;season:number;started:string;next:number;attempted:number;preferred:string[]}
function pendingSearch(raw:unknown):Search|undefined{
  const v=(raw as {version?:unknown;search?:unknown}|null)?.version===1?(raw as {search?:unknown}).search as Search|undefined:undefined;
  if(!v||typeof v!=='object'||typeof v.playerId!=='string'||typeof v.teamId!=='string'||!Number.isInteger(v.season)||typeof v.started!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.started)
    ||!Number.isInteger(v.next)||v.next<0||!Number.isInteger(v.attempted)||v.attempted<0||!Array.isArray(v.preferred)||!v.preferred.every(t=>typeof t==='string'))return undefined;
  return {...v,preferred:[...v.preferred]};
}
export interface Destination {teamId:string;name:string;contender:boolean|null;marketSize:string|null;winPct:number|null;score:number}
/** GAME preference rule: contender +60, market 0/8/16/24, win percentage ×10. Unknown evidence adds no credit. */
export function rankDestinations(rows:Omit<Destination,'score'>[]):Destination[]{
  const sizes:Record<string,number>={SMALL:0,MEDIUM:8,LARGE:16,MEGA:24};
  return rows.map(r=>({...r,score:(r.contender===true?60:0)+(sizes[r.marketSize??'']??0)+(r.winPct??0)*10})).sort((a,b)=>b.score-a.score||a.teamId.localeCompare(b.teamId));
}
/** Daily cheap eligibility scan; expensive read-only legality inspections run no more than weekly per candidate. */
export function evaluateStarTradeDemands(save:SaveHandle,s:number,date:IsoDate):{created:number;inspected:number}{
  return save.sqlite.transaction(()=>{
    processPublicDemandFines(save,date);
    // No recorded discontent means no roster, settings, rating or trade-context work is needed.
    // Keep this database-backed so writes, rollback and a reopened save are immediately visible.
    if(!save.sqlite.prepare(`SELECT 1 FROM morale_state WHERE morale<25 AND date<=?
      UNION ALL SELECT 1 FROM promise WHERE status='BROKEN' AND made_date<=? AND resolved_date<=? LIMIT 1`).get(date,date,date))return {created:0,inspected:0};
    const meta=savedMetaColumns(save),cal=buildLeagueCalendar(s),phase=phaseAt(cal,date),stored=readNamespace(save,'starTradeDemands'),cache=attempts(stored);
    // GATE-8: owner lookups only for the (few) discontented players; the league's slots load only once a star is eligible.
    const ownerOf=save.sqlite.prepare('SELECT team_id AS teamId FROM roster_slot WHERE player_id=? LIMIT 1');const ownerCache=new Map<string,string|undefined>();
    const owners={get:(id:string)=>{if(!ownerCache.has(id))ownerCache.set(id,(ownerOf.get(id) as {teamId:string}|undefined)?.teamId);return ownerCache.get(id);},has:(id:string)=>owners.get(id)!==undefined};
    const existing=save.db.select({id:tradeRequest.id,playerId:tradeRequest.playerId,teamId:tradeRequest.teamId,stage:tradeRequest.stage,stageEnteredDate:tradeRequest.stageEnteredDate,leakedDate:tradeRequest.leakedDate,preferredDestinations:tradeRequest.preferredDestinations}).from(tradeRequest).where(eq(tradeRequest.resolved,false)).orderBy(desc(tradeRequest.stageEnteredDate),desc(tradeRequest.id)).all();
    const low=save.db.select({id:moraleState.playerId}).from(moraleState).where(and(lt(moraleState.morale,25),lte(moraleState.date,date))).all();
    const broken=save.db.select({playerId:promise.playerId,teamId:promise.teamId,resolvedDate:promise.resolvedDate}).from(promise).where(and(eq(promise.status,'BROKEN'),lte(promise.madeDate,date),lte(promise.resolvedDate,date))).all().filter(p=>p.teamId===owners.get(p.playerId)&&p.resolvedDate!==null&&p.resolvedDate>=cal.keyDates.regularSeasonStart);
    const brokenIds=new Set(broken.map(p=>p.playerId));
    const candidates=[...new Set([...low.map(p=>p.id),...brokenIds])].filter(id=>{
      const owner=owners.get(id);if(!owner)return false;
      if(existing.some(r=>r.playerId===id&&r.teamId===owner&&r.preferredDestinations.length>0))return false;
      const a=cache[id];return !a||a.teamId!==owner||a.season!==s||date>a.date&&diffDays(a.date,date)>=demandRetryDays(id);
    }).sort();
    if(!candidates.length)return {created:0,inspected:0};
    const ratings=weeklyOveralls(save,cal,date,candidates),eligible=candidates.filter(id=>(ratings.get(id)?.overall??0)>=82);
    let changed=false,search=pendingSearch(stored);
    const persist=()=>writeNamespace(save,'starTradeDemands',{version:1,attempts:Object.fromEntries(Object.entries(cache).filter(([id])=>owners.has(id))),...(search?{search}:{})});
    if(!eligible.length)return {created:0,inspected:0};
    const slots=save.db.select({playerId:rosterSlot.playerId,teamId:rosterSlot.teamId,slotType:rosterSlot.slotType}).from(rosterSlot).all();
    const teams=save.db.select().from(team).all(),markets=new Map(save.db.select().from(market).all().map(m=>[m.teamId,m.marketSize]));
    // GATE-8: per-team record as one aggregate, not every final of the season.
    const records=new Map((save.sqlite.prepare(`SELECT t AS teamId,COUNT(*) AS gp,SUM(w) AS wins FROM (SELECT home_team_id AS t,home_score>away_score AS w FROM game WHERE season=? AND season_type='REGULAR_SEASON' AND status='FINAL' AND date<=? UNION ALL SELECT away_team_id,away_score>home_score FROM game WHERE season=? AND season_type='REGULAR_SEASON' AND status='FINAL' AND date<=?) GROUP BY t`).all(s,date,s,date) as {teamId:string;gp:number;wins:number}[]).map(r=>[r.teamId,r]));
    const ranked=rankDestinations(teams.map(t=>{const rec=records.get(t.id),gp=rec?.gp??0,pct=gp?rec!.wins/gp:null;return {teamId:t.id,name:`${t.city} ${t.name}`,contender:gp>=10?pct!>=.6:null,marketSize:markets.get(t.id)??null,winPct:pct};}));
    const capYear=date>=`${s+1}-07-01`?s+1:s;
    // GATE-8: one indexed query (first live contract per player/team in table order, its cap-year hit).
    const salaries=new Map<string,number|null>();
    for(const c of save.sqlite.prepare('SELECT c.player_id AS playerId,c.team_id AS teamId,(SELECT y.cap_hit FROM contract_year y WHERE y.contract_id=c.id AND y.season=?) AS capHit FROM contract c WHERE c.terminated_date IS NULL ORDER BY c.rowid').all(capYear) as {playerId:string;teamId:string;capHit:number|null}[]){const key=`${c.playerId}:${c.teamId}`;if(!salaries.has(key))salaries.set(key,c.capHit??null);}
    const salary=(id:string,owner:string)=>salaries.get(`${id}:${owner}`)??null;
    const names=new Map(save.db.select({id:person.id,firstName:person.firstName,lastName:person.lastName}).from(person).where(inArray(person.id,eligible)).all().map(p=>[p.id,`${p.firstName} ${p.lastName}`.trim()]));
    const tradeWindowOpen=phaseInfo(phase).allowsTrades;
    let inspected=0,created=0,budget=DEMAND_WEEKLY_INSPECTIONS,paused=false;
    // GATE-8: trade inputs are not written during this search, so one proposal-independent base serves every inspection.
    const clock={date,dayIndex:meta.dayIndex+diffDays(meta.currentDate,date),phase};let base:InspectBase|undefined;
    // GATE-8: an unfinished search resumes first (same owner/season, still eligible, at most 4 weeks old); otherwise it is dropped.
    if(search&&!(search.season===s&&eligible.includes(search.playerId)&&owners.get(search.playerId)===search.teamId&&date>=search.started&&diffDays(search.started,date)<=28)){search=undefined;changed=true;}
    const order=search?[search.playerId,...eligible.filter(id=>id!==search!.playerId)]:eligible;
    for(const id of order){
      const owner=owners.get(id)!,pay=salary(id,owner),resume=search?.playerId===id?search:undefined;
      if(pay===null){if(resume){search=undefined;changed=true;}continue;}
      // The same bounded search as before (top destinations, closest-salary 1-2 player packages, 12 attempts, 3 destinations),
      // flattened so a weekly inspection budget can pause it at an exact cursor and resume next week.
      const plan:{destination:Destination;pkg:typeof slots}[]=[];
      for(const destination of ranked.filter(t=>t.teamId!==owner).slice(0,DEMAND_DESTINATION_POOL)){
        const pool=slots.filter(r=>r.teamId===destination.teamId&&r.slotType==='STANDARD'&&salary(r.playerId,r.teamId)!==null).sort((a,b)=>Math.abs(salary(a.playerId,a.teamId)!-pay)-Math.abs(salary(b.playerId,b.teamId)!-pay)||a.playerId.localeCompare(b.playerId)).slice(0,3);
        const packages=pool.map(p=>[p]);for(let i=0;i<pool.length;i++)for(let j=i+1;j<pool.length;j++)packages.push([pool[i]!,pool[j]!]);
        for(const pkg of packages)plan.push({destination,pkg});
      }
      const preferredIds=[...(resume?.preferred??[])];let next=resume?.next??0,attempted=resume?.attempted??0;
      for(;next<plan.length&&attempted<DEMAND_INSPECTION_LIMIT&&preferredIds.length<3;next++){
        const {destination,pkg}=plan[next]!;
        if(preferredIds.includes(destination.teamId))continue; // one legal package per destination is enough
        // Every package is blocked by the shared calendar while trading is closed. Retain the
        // same bounded search/retry order without gathering a full trade book for each rejection.
        if(!tradeWindowOpen){attempted++;continue;}
        if(budget===0){paused=true;break;}
        attempted++;budget--;inspected++;
        const proposal:Trade={teams:[owner,destination.teamId],assets:[{kind:'PLAYER',playerId:id,from:owner,to:destination.teamId},...pkg.map(p=>({kind:'PLAYER' as const,playerId:p.playerId,from:destination.teamId,to:owner}))]};
        try{
          base??=buildInspectBase(save,clock);
          const preview=inspect(save,proposal,{version:false,demandPreferencesOnly:true,clock,base,...(!proposal.teams.includes(meta.userTeamId??'')?{cpuProposerTeamId:owner}:{})}).preview;
          // Counterparty willingness is deliberately not claimed. All authority/asset/CBA blockers remain binding.
          if(preview.validation.legal&&preview.blockers.every(b=>['COUNTERPARTY_REJECTED','COUNTERPARTY_ACCEPTANCE_UNAVAILABLE'].includes(b.code)))preferredIds.push(destination.teamId);
        }catch(error){if(!(error instanceof TradeError))throw error;}
      }
      if(paused){search={playerId:id,teamId:owner,season:s,started:resume?.started??date,next,attempted,preferred:preferredIds};changed=true;break;}
      if(resume){search=undefined;}
      const preferred=preferredIds.map(t=>ranked.find(r=>r.teamId===t)!);
      cache[id]={date,season:s,teamId:owner};changed=true;
      if(!preferred.length)continue; // No invented destination when the bounded search has no legal evidence.
      const current=existing.find(r=>r.playerId===id&&r.teamId===owner),requestId=current?.id??`star-demand:${s}:${owner}:${id}:${date}`;
      const alreadyPublic=current&&['PUBLIC_DEMAND','HOLDOUT'].includes(current.stage),stage=alreadyPublic?current.stage:'LEAKED';
      const reasons=[brokenIds.has(id)?'Broken current-team promise recorded.':'Recorded morale below 25.',`Star overall ${ratings.get(id)!.overall}; preferred destinations frozen from inspected legal packages. CPU acceptance is not guaranteed.`];
      if(current)save.db.update(tradeRequest).set({stage,stageEnteredDate:alreadyPublic?current.stageEnteredDate:date,leakedDate:current.leakedDate??date,preferredDestinations:preferred.map(t=>t.teamId),reasons}).where(eq(tradeRequest.id,current.id)).run();
      else save.db.insert(tradeRequest).values({id:requestId,playerId:id,teamId:owner,stage:'LEAKED',stageEnteredDate:date,leakedDate:date,preferredDestinations:preferred.map(t=>t.teamId),reasons,resolved:false}).run();
      const eventId=`star-demand-destinations:${requestId}`;
      save.db.insert(moraleEventLog).values({id:eventId,eventId,eventKind:'STAR_TRADE_DEMAND',date,playerId:id,teamId:owner,payload:{stage,preferredDestinations:preferred.map(t=>t.name),destinationEvidence:preferred,method:'LEGAL_DESTINATION_PREFERENCES_V1'},consumedAt:`${date}T00:00:00.000Z`}).onConflictDoNothing().run();
      if(owner===meta.userTeamId)save.db.insert(inboxMessage).values({id:eventId,date,category:'MEDIA',from:'Player representation',fromPersonId:id,subject:`${alreadyPublic?'Preferred destinations':'Agent leak'}: ${names.get(id)??id} seeks a trade`,body:`Preferred destinations: ${preferred.map(t=>t.name).join(', ')}. ${reasons.join(' ')} ${alreadyPublic?'Existing public-demand consequences apply separately.':'A private agent leak carries no public-demand fine.'}`,actions:[],read:false,resolved:false}).onConflictDoNothing().run();
      created++;
    }
    if(changed)persist();
    return {created,inspected};
  })();
}
