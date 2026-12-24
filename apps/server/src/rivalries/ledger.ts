import { savedMetaRow } from '../save/settingsMemo.js';
import { and, asc, eq, inArray, lte } from 'drizzle-orm';
import { game, playoffSeries, rivalryLedger, saveMeta, season, team, type SaveHandle } from '@nba/schema';
export const HISTORIC_RIVALRIES=[['BOS','LAL'],['NYK','MIA'],['GSW','LAL'],['BOS','PHI'],['DAL','PHX'],['DEN','MIN']] as const;
type Kind='HISTORIC_SEED'|'PLAYOFF_MEETING'|'SEVEN_GAME_SERIES'|'ANNUAL_DECAY';
type Receipt=typeof rivalryLedger.$inferSelect;
const pair=(a:string,b:string)=>[a,b].sort() as [string,string];
const key=(a:string,b:string)=>pair(a,b).join(':');
const capYear=(date:string)=>Number(date.slice(0,4))-(date.slice(5,7)<'07'?1:0);
const priority:Record<string,number>={HISTORIC_SEED:0,PLAYOFF_MEETING:1,SEVEN_GAME_SERIES:2,ANNUAL_DECAY:3};
export interface RivalriesDto {asOf:string;pairs:{teamA:{id:string;name:string};teamB:{id:string;name:string};intensity:number;level:'HISTORIC_HEAT'|'HEATED'|'DEVELOPING';receipts:{id:string;season:number;date:string;kind:string;sourceId:string;delta:number}[]}[];notes:string[]}
export function rivalriesView(save:SaveHandle):RivalriesDto{
  const meta=savedMetaRow(save),teams=new Map(save.db.select().from(team).all().map(t=>[t.id,`${t.city} ${t.name}`]));
  const rows=save.db.select().from(rivalryLedger).where(lte(rivalryLedger.date,meta.currentDate)).all().sort((a,b)=>a.date.localeCompare(b.date)||(priority[a.kind]??9)-(priority[b.kind]??9)||a.id.localeCompare(b.id));
  const grouped=new Map<string,Receipt[]>();for(const r of rows){const k=key(r.teamAId,r.teamBId);grouped.set(k,[...(grouped.get(k)??[]),r]);}
  return {asOf:meta.currentDate,pairs:[...grouped.values()].map(receipts=>{const first=receipts[0]!,intensity=receipts.reduce((score,r)=>Math.max(0,Math.min(100,score+r.delta)),0);
    return {teamA:{id:first.teamAId,name:teams.get(first.teamAId)??first.teamAId},teamB:{id:first.teamBId,name:teams.get(first.teamBId)??first.teamBId},intensity,level:intensity>=70?'HISTORIC_HEAT' as const:intensity>=40?'HEATED' as const:'DEVELOPING' as const,receipts:receipts.map(({id,season,date,kind,sourceId,delta})=>({id,season,date,kind,sourceId,delta}))};}).sort((a,b)=>b.intensity-a.intensity||a.teamA.id.localeCompare(b.teamA.id)||a.teamB.id.localeCompare(b.teamB.id)),
    notes:['Intensity is clamped 0–100 after each dated receipt. At 70+ games are grudge matches (P14-3): low-composure road shooters lose 3% on clutch free throws and the top-usage star on each side drains 10% less stamina in the 4th quarter. The technical-foul multiplier is unavailable (the engine has no ordinary technicals).',
      'Historic pairs start at a GAME baseline of 40, dated to the first recorded save season. Completed League playoff series add 20; a seven-game series adds another 35. Each elapsed season subtracts 8.',
      'Refresh explicitly materializes existing evidence. Reading this page never writes or advances the league. Cup, play-in, unfinished or unreconciled series do not qualify.',
      'Flagrant/trash-talk escalation is unavailable in this version: no inferred incidents or manufactured historical meetings. Missing history remains absent.']};
}
/** Explicit consumer refresh only. The schema migration itself never populates this ledger. */
export function refreshRivalries(save:SaveHandle):{inserted:number;view:RivalriesDto}{
  return save.sqlite.transaction(()=>{
    const meta=savedMetaRow(save),now=capYear(meta.currentDate),teams=new Set(save.db.select({id:team.id}).from(team).all().map(t=>t.id));
    const seasons=save.db.select().from(season).orderBy(asc(season.season)).all().filter(s=>s.season<=now),baseline=seasons[0]?.season??now;
    let inserted=0;
    function add(a:string,b:string,s:number,date:string,kind:Kind,sourceId:string,delta:number){
      if(a===b||!teams.has(a)||!teams.has(b)||date>meta.currentDate)return;
      const [teamAId,teamBId]=pair(a,b);inserted+=save.db.insert(rivalryLedger).values({id:`rivalry:${kind}:${sourceId}`,teamAId,teamBId,season:s,date,kind,sourceId,delta}).onConflictDoNothing().run().changes;
    }
    for(const [a,b]of HISTORIC_RIVALRIES)add(a,b,baseline,`${baseline}-07-01`,'HISTORIC_SEED',key(a,b),40);
    const series=save.db.select().from(playoffSeries).where(inArray(playoffSeries.round,['R1','R2','CONF_FINALS','FINALS'])).all();
    const games=save.db.select().from(game).where(and(eq(game.status,'FINAL'),lte(game.date,meta.currentDate))).all();
    for(const seriesRow of series){
      const r=seriesRow;if(r.bestOf!==7||!r.winnerTeamId||r.winnerTeamId!==(r.highWins===4?r.highSeedTeamId:r.lowSeedTeamId)||Math.max(r.highWins,r.lowWins)!==4||Math.min(r.highWins,r.lowWins)>3)continue;
      const played=games.filter(g=>g.seriesId===r.id&&g.season===r.season&&g.seasonType==='PLAYOFFS'&&[r.highSeedTeamId,r.lowSeedTeamId].includes(g.homeTeamId)&&[r.highSeedTeamId,r.lowSeedTeamId].includes(g.awayTeamId));
      if(played.length!==r.highWins+r.lowWins||played.some(g=>g.homeScore===null||g.awayScore===null||g.homeScore===g.awayScore))continue;
      const highWins=played.filter(g=>(g.homeTeamId===r.highSeedTeamId)===(g.homeScore!>g.awayScore!)).length;if(highWins!==r.highWins)continue;
      const date=played.map(g=>g.date).sort().at(-1)!;
      add(r.highSeedTeamId,r.lowSeedTeamId,r.season,date,'PLAYOFF_MEETING',r.id,20);
      if(played.length===7)add(r.highSeedTeamId,r.lowSeedTeamId,r.season,date,'SEVEN_GAME_SERIES',r.id,35);
    }
    const receipts=save.db.select().from(rivalryLedger).where(lte(rivalryLedger.date,meta.currentDate)).all(),first=new Map<string,Receipt>();
    for(const r of receipts){const k=key(r.teamAId,r.teamBId),prev=first.get(k);if(r.kind!=='ANNUAL_DECAY'&&(!prev||r.season<prev.season))first.set(k,r);}
    for(const [k,r]of first)for(let s=r.season+1;s<=now;s++)add(r.teamAId,r.teamBId,s,`${s}-07-01`,'ANNUAL_DECAY',`${k}:${s}`,-8);
    return {inserted,view:rivalriesView(save)};
  })();
}
