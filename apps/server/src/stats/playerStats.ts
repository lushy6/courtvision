import { readNamespace } from '../save/namespaceStore.js';
import { and, eq, inArray } from 'drizzle-orm';
import { game, person, player, playerGameLog, playerSeasonStats, saveMeta, teamGameLog, type SaveHandle } from '@nba/schema';
import type { ImportedPlayerSeason } from '../save/publicStats.js';
import { preFranchisePlayerStatistics } from '../history/nbaSeasonStatistics.js';

export const BOX_KEYS=['pts','fgm','fga','fg3m','fg3a','ftm','fta','orb','drb','ast','stl','blk','tov','pf'] as const;
type BoxKey=typeof BOX_KEYS[number];
type Box=Record<BoxKey,number>;
type Totals=Box&{gp:number;gs:number;minutes:number;reb:number};
type Production=Record<BoxKey|'reb',number|null>;
export type PlayerStatsSplit='REGULAR_SEASON'|'PLAYOFFS';
export interface StatMetric {key:string;label:string;value:number|null;unit:'percent'|'ratio'|'rating';definition:string;denominator:number|null;minimum:number;reason:string|null}
export interface PlayerStatLine {
  season:number|'career';teams:string[];totals:Totals;perGame:Production;per36:Production;per100:Production;metrics:StatMetric[];
  coverage:{recordedGames:number;matchedGames:number;onCourtPossessions:number|null;onCourtOpponentPossessions:number|null;teamContextComplete:boolean};notes:string[];
}
export interface PlayerStatsDto {playerId:string;name:string;seasons:number[];selectedSeason:number|'career'|null;split:PlayerStatsSplit;line:PlayerStatLine|null;history:PlayerStatLine[];importedHistory?:ImportedPlayerSeason[];notes:string[]}
const empty=():Box=>Object.fromEntries(BOX_KEYS.map(k=>[k,0])) as Box;
const divide=(box:Totals,den:number,scale=1):Production=>Object.fromEntries([...BOX_KEYS,'reb' as const].map(k=>[k,den>0?box[k]/den*scale:null])) as Production;
type Stint={season:number;teamId:string;gp:number;gs:number;secondsDs:number;box:Box;source:'AGGREGATE'|'GAME_LOGS'};
type Log={l:typeof playerGameLog.$inferSelect;g:typeof game.$inferSelect};
/** All aggregation is read-only. Never refreshes advanced caches or estimates missing career years. */
export function playerStatsView(save:SaveHandle,id:string,requested?:number|'career',split:PlayerStatsSplit='REGULAR_SEASON'):PlayerStatsDto|null{
  if(!save.db.select().from(player).where(eq(player.personId,id)).get())return null;
  const pe=save.db.select().from(person).where(eq(person.id,id)).get()!;
  const meta=save.db.select().from(saveMeta).get();
  const name=`${pe.firstName} ${pe.lastName}`.trim();
  const imported=split==='REGULAR_SEASON'&&meta?preFranchisePlayerStatistics(save,readNamespace(save, 'publicStatsSource'),id,name,meta.currentDate):[];
  const aggregates=save.db.select().from(playerSeasonStats).where(and(eq(playerSeasonStats.playerId,id),inArray(playerSeasonStats.seasonType,['REGULAR_SEASON','PLAYOFFS']))).all();
  const allLogs=save.db.select({l:playerGameLog,g:game}).from(playerGameLog).innerJoin(game,eq(playerGameLog.gameId,game.id))
    .where(and(eq(playerGameLog.playerId,id),eq(game.status,'FINAL'),inArray(game.seasonType,['REGULAR_SEASON','PLAYOFFS']))).all();
  const seasons=[...new Set([...aggregates.map(r=>r.season),...allLogs.map(r=>r.g.season)])].sort((a,b)=>b-a);
  const selected=requested??seasons[0]??null;
  if(typeof requested==='number'&&!seasons.includes(requested))throw new RangeError('Recorded season unavailable');
  const logs=allLogs.filter(r=>r.g.seasonType===split),stints:Stint[]=aggregates.filter(r=>r.seasonType===split).map(r=>({season:r.season,teamId:r.teamId,gp:r.gp,gs:r.gs,secondsDs:r.secondsDs,box:Object.fromEntries(BOX_KEYS.map(k=>[k,r[k]])) as Box,source:'AGGREGATE'}));
  // A missing aggregate may use recorded game logs; an existing aggregate is never added again.
  const keys=new Set(stints.map(r=>`${r.season}:${r.teamId}`)),fallback=new Map<string,Stint>();
  for(const {l,g}of logs){const key=`${g.season}:${l.teamId}`;if(keys.has(key))continue;const r=fallback.get(key)??{season:g.season,teamId:l.teamId,gp:0,gs:0,secondsDs:0,box:empty(),source:'GAME_LOGS' as const};r.gp+=Number(l.secondsPlayedDs>0);r.gs+=Number(l.started);r.secondsDs+=l.secondsPlayedDs;for(const k of BOX_KEYS)r.box[k]+=l[k];fallback.set(key,r);}
  stints.push(...fallback.values());
  const ids=[...new Set(logs.map(r=>r.g.id))];
  const context=ids.length?save.db.select().from(teamGameLog).where(inArray(teamGameLog.gameId,ids)).all():[];
  const teamLogs=new Map(context.map(r=>[`${r.gameId}:${r.teamId}`,r]));
  function line(rows:Stint[],year:number|'career'):PlayerStatLine|null{
    if(!rows.length)return null;
    const totals:Totals={...empty(),gp:0,gs:0,minutes:0,reb:0};let matchedGames=0,complete=true,teamComplete=true;
    let onPoss=0,oppPoss=0,onFor=0,onAgainst=0,usageDen=0,astDenTeam=0,orbDen=0,drbDen=0;
    for(const row of rows){
      totals.gp+=row.gp;totals.gs+=row.gs;totals.minutes+=row.secondsDs/600;for(const k of BOX_KEYS)totals[k]+=row.box[k];
      const mine=logs.filter(r=>r.g.season===row.season&&r.l.teamId===row.teamId),played=mine.filter(r=>r.l.secondsPlayedDs>0);
      const sum=(key:BoxKey|'secondsPlayedDs')=>mine.reduce((n,r)=>n+r.l[key],0);
      const covered=played.length===row.gp&&sum('secondsPlayedDs')===row.secondsDs&&mine.filter(r=>r.l.started).length===row.gs&&BOX_KEYS.every(k=>sum(k)===row.box[k]);
      if(!covered){complete=false;teamComplete=false;continue;}
      matchedGames+=played.length;
      for(const {l,g}of played){
        if(l.onCourtTeamPoss<=0||l.onCourtOppPoss<=0)complete=false;
        onPoss+=l.onCourtTeamPoss;oppPoss+=l.onCourtOppPoss;onFor+=l.onCourtPtsFor;onAgainst+=l.onCourtPtsAgainst;
        const tm=teamLogs.get(`${g.id}:${l.teamId}`),opp=teamLogs.get(`${g.id}:${l.opponentId}`);
        if(!tm||!opp||g.periods===null||g.periods<4){teamComplete=false;continue;}
        // Full-game box denominators weighted by the player's recorded share of game minutes.
        const share=(l.secondsPlayedDs/600)/(48+Math.max(0,g.periods-4)*5);
        usageDen+=share*(tm.fga+0.44*tm.fta+tm.tov);astDenTeam+=share*tm.fgm;
        orbDen+=share*(tm.orb+opp.drb);drbDen+=share*(tm.drb+opp.orb);
      }
    }
    totals.reb=totals.orb+totals.drb;const tsa=totals.fga+0.44*totals.fta,used=tsa+totals.tov;
    const metrics:StatMetric[]=[];
    function metric(key:string,label:string,num:number,den:number|null,min:number,definition:string,unit:StatMetric['unit']='percent',evidence=true){
      const valid=evidence&&den!==null&&Number.isFinite(den)&&den>=min&&den>0;
      metrics.push({key,label,value:valid?num/den*(unit==='ratio'?1:100):null,unit,definition,denominator:evidence?den:null,minimum:min,reason:valid?null:!evidence?'Complete recorded denominator evidence unavailable':`Requires denominator ≥ ${min}; zero denominators are unavailable`});
    }
    metric('fg','FG%',totals.fgm,totals.fga,1,'FGM / FGA.');metric('three','3P%',totals.fg3m,totals.fg3a,1,'3PM / 3PA.');metric('ft','FT%',totals.ftm,totals.fta,1,'FTM / FTA.');
    metric('ts','TS% (estimate)',totals.pts,2*tsa,20,'PTS / [2 × (FGA + 0.44 × FTA)]. Minimum 10 estimated true-shot attempts; 0.44 is an estimate.');
    metric('efg','eFG%',totals.fgm+0.5*totals.fg3m,totals.fga,10,'(FGM + 0.5 × 3PM) / FGA. Minimum 10 FGA.');
    metric('astTo','AST/TO',totals.ast,totals.tov,1,'AST / TOV. No turnovers means an undefined ratio, not infinity.','ratio');
    metric('tov','TOV% (estimate)',totals.tov,used,10,'TOV / (FGA + 0.44 × FTA + TOV). Minimum 10 estimated used possessions.');
    metric('usage','Usage% (estimate)',used,usageDen,100,'(FGA + 0.44 × FTA + TOV) / Σ[MP / game minutes × (team FGA + 0.44 × team FTA + team TOV)]. Uses only games played; minimum 100 estimated team opportunities.','percent',complete&&teamComplete);
    metric('ast','AST% (estimate)',totals.ast,astDenTeam-totals.fgm,10,'AST / {Σ[MP / game minutes × team FGM] − player FGM}. Minimum 10 estimated teammate makes.','percent',complete&&teamComplete);
    metric('orb','ORB% (estimate)',totals.orb,orbDen,20,'ORB / Σ[MP / game minutes × (team ORB + opponent DRB)]. Minimum 20 estimated rebound opportunities.','percent',complete&&teamComplete);
    metric('drb','DRB% (estimate)',totals.drb,drbDen,20,'DRB / Σ[MP / game minutes × (team DRB + opponent ORB)]. Minimum 20 estimated rebound opportunities.','percent',complete&&teamComplete);
    metric('trb','REB% (estimate)',totals.reb,orbDen+drbDen,20,'(ORB + DRB) / the sum of estimated offensive and defensive rebound opportunities. Minimum 20.','percent',complete&&teamComplete);
    metric('ortg','On-court ORtg',onFor,onPoss,100,'100 × recorded on-court team points / recorded on-court offensive possessions. This is a lineup outcome, not an individual player rating.','rating',complete);
    metric('drtg','On-court DRtg',onAgainst,oppPoss,100,'100 × recorded on-court opponent points / recorded on-court defensive possessions.','rating',complete);
    const offense=metrics.find(m=>m.key==='ortg')!.value,defense=metrics.find(m=>m.key==='drtg')!.value;
    metrics.push({key:'net',label:'On-court NetRtg',value:offense!==null&&defense!==null?offense-defense:null,unit:'rating',definition:'On-court ORtg − DRtg; each side requires at least 100 recorded possessions.',denominator:complete?Math.min(onPoss,oppPoss):null,minimum:100,reason:offense===null||defense===null?'Both possession ratings must be available':null});
    return {season:year,teams:[...new Set(rows.map(r=>r.teamId))].sort(),totals,perGame:divide(totals,totals.gp),per36:divide(totals,totals.minutes>=36?totals.minutes:0,36),per100:divide(totals,complete&&onPoss>=100?onPoss:0,100),metrics,
      coverage:{recordedGames:totals.gp,matchedGames,onCourtPossessions:complete?onPoss:null,onCourtOpponentPossessions:complete?oppPoss:null,teamContextComplete:complete&&teamComplete},
      notes:[`Counting source: ${[...new Set(rows.map(r=>r.source==='AGGREGATE'?'stored season totals':'recorded game logs'))].join(' + ')}.`,
        'Per-game minimum: 1 appearance. Per-36 minimum: 36 minutes. Per-100 minimum: 100 recorded on-court offensive possessions; counts divided by that denominator ×100.',
        ...(!complete?['Game logs do not fully reconcile to all recorded totals or lack positive possession evidence. Possession and team-context rates are unavailable for this entire selection.']:[]),
        ...(totals.gp<10?['Small sample: fewer than 10 recorded appearances. Display minimums are not league qualification rules.']:[])]};
  }
  return {playerId:id,name,seasons,selectedSeason:selected,split,
    line:selected===null?null:line(selected==='career'?stints:stints.filter(r=>r.season===selected),selected),
    history:seasons.flatMap(s=>{const r=line(stints.filter(r=>r.season===s),s);return r?[r]:[];}),
    ...(imported.length ? {importedHistory:imported.filter(row=>!stints.some(stint=>stint.season===row.season))} : {}),
    notes:['Observed box-score performance; separate from attribute ratings and potential. Career means all recorded seasons in the selected split, not an inferred complete League career.',
      'Regular season and playoffs are kept separate. Preseason, play-in and Cup final are excluded. Traded-team stints are summed once; percentages are recomputed from totals, never averaged.',
      'Advanced estimates use recorded game minutes (48 + 5 per overtime). Team box totals are weighted per game by player minutes / game minutes; they are not exact on-court opportunity counts. Missing evidence stays unavailable.']};
}
