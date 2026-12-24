import { savedMetaColumns } from '../save/settingsMemo.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import { and, desc, eq, lte, sql } from 'drizzle-orm';
import { game, inboxMessage, moraleEventLog, moraleState, person, team, trade, tradeAsset, tradeRequest, type SaveHandle } from '@nba/schema';
export const PUBLIC_DEMAND_FINE=150000;
type ChemistryState={version?:number;teams?:Record<string,{score:number;date:string;notes:string[]}>};
function chemistryPenalty(root:ChemistryState|undefined,teamId:string,amount:number,date:string,reason:string):ChemistryState|null{
  const state=root?.version===1?root.teams?.[teamId]:undefined;
  if(!state||!Number.isFinite(state.score)||typeof state.date!=='string'||state.date>date||!Array.isArray(state.notes))return null;
  return {...root,teams:{...root!.teams,[teamId]:{...state,score:Math.round(Math.max(0,state.score-amount)*10)/10,notes:[...state.notes,`${date}: ${reason} (−${amount}).`]}}};
}
function chemistryHit(save:SaveHandle,teamId:string,amount:number,date:string,reason:string):boolean{
  const next=chemistryPenalty(readNamespace(save,'teamChemistry') as ChemistryState|undefined,teamId,amount,date,reason);
  if(!next)return false;
  writeNamespace(save,'teamChemistry',next);return true;
}
/** A fine is a player assessment, never a team expense/cap entry. Immutable existing event receipts are the ledger. */
export function processPublicDemandFines(save:SaveHandle,date:IsoDate):number{
  return save.sqlite.transaction(()=>{
    // Only unassessed, reached public demands need decoding or settings. The event ID is the
    // immutable fine receipt, including after reopen/rollback; no process-local negative cache.
    const requests=save.sqlite.prepare(`SELECT r.id,r.player_id AS playerId,r.team_id AS teamId,
      COALESCE(r.public_date,CASE WHEN r.stage='PUBLIC_DEMAND' THEN r.stage_entered_date END) AS publicOn
      FROM trade_request r WHERE r.resolved=0 AND r.stage IN ('PUBLIC_DEMAND','HOLDOUT')
      AND COALESCE(r.public_date,CASE WHEN r.stage='PUBLIC_DEMAND' THEN r.stage_entered_date END)<=?
      AND NOT EXISTS(SELECT 1 FROM morale_event_log e WHERE e.event_id='star-public-fine:'||r.id) ORDER BY r.rowid`).all(date) as {id:string;playerId:string;teamId:string;publicOn:string}[];
    if(!requests.length)return 0;
    let assessed=0;
    let meta:ReturnType<typeof savedMetaColumns>|undefined,chemistry:ChemistryState|undefined,changed=false;
    for(const request of requests){
      const publicOn=request.publicOn;
      const id=`star-public-fine:${request.id}`;
      if(!meta){meta=savedMetaColumns(save);chemistry=readNamespace(save,'teamChemistry') as ChemistryState|undefined;}
      const next=chemistryPenalty(chemistry,request.teamId,15,date,'Public trade demand'),applied=next!==null;
      if(next){chemistry=next;changed=true;}
      save.db.insert(moraleEventLog).values({id,eventId:id,eventKind:'STAR_PUBLIC_DEMAND_FINE',date,playerId:request.playerId,teamId:request.teamId,
        payload:{requestId:request.id,publicOn,amount:PUBLIC_DEMAND_FINE,payer:'PLAYER',status:'ASSESSED',chemistryPenalty:15,chemistryApplied:applied,method:'STAR_DEMAND_CONSEQUENCES_V1'},consumedAt:`${date}T00:00:00.000Z`}).run();
      if(request.teamId===meta.userTeamId){const p=save.db.select().from(person).where(eq(person.id,request.playerId)).get();
        save.db.insert(inboxMessage).values({id,date,category:'MEDIA',from:'League discipline',fromPersonId:request.playerId,subject:`Public trade demand: $150,000 player fine`,body:`${p?`${p.firstName} ${p.lastName}`:request.playerId} has been assessed a $150,000 player-paid fine. Team cash and cap are unaffected. Chemistry: ${applied?'−15 applied':'unavailable; no baseline invented'}.`,actions:[],read:false,resolved:false}).onConflictDoNothing().run();}
      assessed++;
    }
    // All receipts and penalties share this transaction. Persist once, preserving penalty order,
    // GATE-8: the narrow namespace row, not the >1 MB settings document.
    if(changed)writeNamespace(save,'teamChemistry',chemistry);
    return assessed;
  })();
}
/** Approved executeTrade hook, after all native history writes, within the caller's atomic transaction. */
export function applyTradeDemandLanding(save:SaveHandle,tradeId:string,date:IsoDate):number{
  return save.sqlite.transaction(()=>{
    const executed=save.sqlite.prepare("SELECT season,date FROM trade WHERE id=? AND status='EXECUTED'").get(tradeId) as {season:number;date:string}|undefined;if(!executed||executed.date!==date)return 0;
    processPublicDemandFines(save,date);
    if(!save.sqlite.prepare(`SELECT 1 FROM trade_asset a JOIN trade_request r ON r.player_id=a.ref_id AND r.team_id=a.from_team_id
      WHERE a.trade_id=? AND a.asset_type='PLAYER' AND r.resolved=0 AND r.stage_entered_date<=? LIMIT 1`).get(tradeId,date))return 0;
    const assets=save.db.select().from(tradeAsset).where(and(eq(tradeAsset.tradeId,tradeId),eq(tradeAsset.assetType,'PLAYER'))).all();let applied=0;
    for(const asset of assets){
      if(!asset.refId)continue;
      const id=`star-demand-landing:${tradeId}:${asset.refId}`;
      if(save.db.select({id:moraleEventLog.id}).from(moraleEventLog).where(eq(moraleEventLog.eventId,id)).get())continue;
      const request=save.db.select().from(tradeRequest).where(and(eq(tradeRequest.playerId,asset.refId),eq(tradeRequest.teamId,asset.fromTeamId),eq(tradeRequest.resolved,false),lte(tradeRequest.stageEnteredDate,date))).orderBy(desc(tradeRequest.stageEnteredDate),desc(tradeRequest.id)).get();
      if(!request||!['PRIVATE_REQUEST','LEAKED','PUBLIC_DEMAND','HOLDOUT'].includes(request.stage))continue;
      const preferred=request.preferredDestinations.length?request.preferredDestinations.includes(asset.toTeamId):null;
      const morale=preferred===null?null:preferred?78:42;
      if(morale!==null){const old=save.db.select().from(moraleState).where(eq(moraleState.playerId,asset.refId)).get();
        const values={date,morale,band:preferred?'HAPPY' as const:'UNSETTLED' as const,components:old?.components??{},reasons:[`Traded to ${preferred?'a preferred':'a non-preferred'} destination (${asset.toTeamId}).`]};
        if(old)save.db.update(moraleState).set(values).where(eq(moraleState.id,old.id)).run();else save.db.insert(moraleState).values({id:`landing-morale:${asset.refId}`,playerId:asset.refId,...values}).run();}
      const chemistryApplied=preferred===false?chemistryHit(save,asset.toTeamId,6,date,'Non-preferred star trade landing'):false;
      save.db.insert(moraleEventLog).values({id,eventId:id,eventKind:'STAR_DEMAND_LANDING',date,playerId:asset.refId,teamId:asset.toTeamId,
        payload:{tradeId,requestId:request.id,fromTeamId:asset.fromTeamId,season:executed.season,preferred,preferredDestinations:request.preferredDestinations,morale,chemistryApplied,extensionRefusal:preferred===false,method:'STAR_DEMAND_CONSEQUENCES_V1'},consumedAt:`${date}T00:00:00.000Z`}).run();
      save.db.update(tradeRequest).set({resolved:true}).where(eq(tradeRequest.id,request.id)).run();applied++;
    }return applied;
  })();
}
/** Reconstruct the GAME standings convention at break start from completed recorded games only. */
function topFourAtBreak(save:SaveHandle,teamId:string,s:number,date:IsoDate):boolean|null{
  const cut=addDays(buildLeagueCalendar(s).keyDates.allStarGame,-2);if(date<cut)return false;
  const teams=save.db.select().from(team).all(),t=teams.find(t=>t.id===teamId);if(!t)return null;
  const games=save.db.select().from(game).where(and(eq(game.season,s),eq(game.seasonType,'REGULAR_SEASON'),eq(game.status,'FINAL'),lte(game.date,cut))).all();
  if(games.some(g=>g.homeScore===null||g.awayScore===null||g.homeScore===g.awayScore))return null;
  const peers=teams.filter(p=>p.conference===t.conference),peerIds=new Set(peers.map(p=>p.id));
  const records=peers.map(p=>{const mine=games.filter(g=>g.homeTeamId===p.id||g.awayTeamId===p.id),wins=mine.filter(g=>(g.homeTeamId===p.id)===(g.homeScore!>g.awayScore!)).length;
    const conf=mine.filter(g=>peerIds.has(g.homeTeamId===p.id?g.awayTeamId:g.homeTeamId)),cw=conf.filter(g=>(g.homeTeamId===p.id)===(g.homeScore!>g.awayScore!)).length;
    return {id:p.id,gp:mine.length,pct:mine.length?wins/mine.length:0,cp:conf.length?cw/conf.length:0,diff:mine.reduce((v,g)=>v+(g.homeTeamId===p.id?g.homeScore!-g.awayScore!:g.awayScore!-g.homeScore!),0)};});
  if(records.some(r=>r.gp===0))return null;
  records.sort((a,b)=>b.pct-a.pct||b.cp-a.cp||b.diff-a.diff||a.id.localeCompare(b.id));return records.findIndex(r=>r.id===teamId)<4;
}
export function starDemandExtensionBlocker(save:SaveHandle,playerId:string,teamId:string,date:IsoDate):{kind:'UNAVAILABLE';code:string;detail:string}|null{
  const receipts=save.db.select().from(moraleEventLog).where(and(eq(moraleEventLog.playerId,playerId),eq(moraleEventLog.eventKind,'STAR_DEMAND_LANDING'),lte(moraleEventLog.date,date))).orderBy(desc(moraleEventLog.date),desc(sql`morale_event_log.rowid`)).all();
  const latest=receipts[0];if(!latest||latest.teamId!==teamId||latest.payload?.preferred!==false)return null;
  const lastMove=save.db.select({id:trade.id}).from(tradeAsset).innerJoin(trade,eq(tradeAsset.tradeId,trade.id))
    .where(and(eq(tradeAsset.refId,playerId),eq(tradeAsset.assetType,'PLAYER'),eq(trade.status,'EXECUTED'),lte(trade.date,date))).orderBy(desc(trade.date),desc(sql`trade.rowid`)).get();
  if(lastMove?.id!==latest.payload.tradeId)return null;
  const s=latest.payload.season;if(typeof s!=='number'||date<buildLeagueCalendar(s).keyDates.regularSeasonStart||date>=`${s+1}-07-01`)return null;
  const exception=topFourAtBreak(save,teamId,s,date);if(exception===true)return null;
  return {kind:'UNAVAILABLE',code:'STAR_DEMAND_PLAYER_REFUSAL',detail:`Player refuses an in-season extension after a non-preferred trade landing. This is social refusal, not CBA ineligibility. ${exception===null?'All-Star top-four standing evidence is unavailable.':'No recorded top-four conference seed at the All-Star break.'} Other extension rules still apply.`};
}
