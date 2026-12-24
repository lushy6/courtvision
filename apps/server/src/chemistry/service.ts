import { savedMetaRow } from '../save/settingsMemo.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { buildLeagueCalendar } from '@nba/cba';
import type { IsoDate } from '@nba/core';
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import { game, person, player, playerGameLog, playerPersonality, playerTendencies, rosterSlot, team, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { chemistryWeek, type Archetype, type TeamChemistry, type ChemistryInput } from './reducer.js';

const archetypes:Archetype[]=['ALPHA_COMPETITOR','GYM_RAT','LOCKER_ROOM_VET','ME_FIRST_SCORER','LAID_BACK'];
const object=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const strings=(v:unknown):v is string[]=>Array.isArray(v)&&v.every(x=>typeof x==='string');
const finite=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v);
/** Persisted snapshots are evidence, not a license to trust arbitrary imported JSON. */
function isState(raw:unknown,id:string):raw is TeamChemistry{
  const v=object(raw),graph=object(v.graph),delta=object(v.delta),streak=object(v.streak);
  if(v.teamId!==id||!Number.isInteger(v.season)||typeof v.date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v.date)||!Number.isFinite(Date.parse(v.date))||!finite(v.score)||v.score<0||v.score>100)return false;
  if(v.starters!==null&&(!strings(v.starters)||v.starters.length!==5||new Set(v.starters).size!==5))return false;
  if(v.lastGameId!==null&&typeof v.lastGameId!=='string')return false;
  if(v.streak!==null&&(!['WIN','LOSS'].includes(String(streak.kind))||!finite(streak.length)||!Number.isInteger(streak.length)||streak.length<1))return false;
  if(!strings(v.notes)||!strings(v.tradedStarterIds)||!['continuity','departures','streak','feud','total'].every(k=>finite(delta[k])))return false;
  if(!Array.isArray(graph.nodes)||!Array.isArray(graph.edges)||!strings(graph.feudPlayerIds))return false;
  if(!graph.nodes.every(n=>{const p=object(n);return typeof p.id==='string'&&typeof p.name==='string'&&typeof p.personalityKnown==='boolean'&&(p.highUsage===null||typeof p.highUsage==='boolean')&&(p.archetype===null||archetypes.includes(p.archetype as Archetype));}))return false;
  const ids=new Set(graph.nodes.map(n=>object(n).id));
  return ids.size===graph.nodes.length&&graph.feudPlayerIds.every(id=>ids.has(id))&&graph.edges.every(e=>{const edge=object(e);return ids.has(edge.a)&&ids.has(edge.b)&&['SUPPORT','TENSION','USAGE_FEUD'].includes(String(edge.kind));});
}
function states(doc:unknown):Record<string,TeamChemistry>{
  const raw=object(doc);if(raw.version!==1)return {};
  return Object.fromEntries(Object.entries(object(raw.teams)).filter(([id,v])=>isState(v,id))) as Record<string,TeamChemistry>;
}
/** V1 rule precedence is intentional. These derived labels are not imported archetype facts. */
export function personalityArchetype(p:typeof playerPersonality.$inferSelect|undefined,yos:number|undefined):Archetype|null{
  if(!p)return null;
  if((yos??0)>=8&&p.leadership>=70&&p.ego<=65)return 'LOCKER_ROOM_VET';
  if(p.ego>=75&&p.professionalism<60)return 'ME_FIRST_SCORER';
  if(p.competitiveness>=75&&p.ego>=65)return 'ALPHA_COMPETITOR';
  if(p.professionalism>=75&&p.durabilityMindset>=70)return 'GYM_RAT';
  if(p.ego<50&&p.competitiveness<50)return 'LAID_BACK';
  return null;
}
/** Called only at the approved weekly boundary after CPU trades. Reads evidence; writes this namespace only. */
export function runTeamChemistryWeek(save:SaveHandle,s:number,date:IsoDate):void{
  const cal=buildLeagueCalendar(s).keyDates;
  if(date<cal.regularSeasonStart||date>cal.regularSeasonEnd)return;
  save.sqlite.transaction(()=>{
    const old=states(readNamespace(save,'teamChemistry'));
    const teams=save.db.select({id:team.id}).from(team).all().sort((a,b)=>a.id.localeCompare(b.id));
    if(teams.every(t=>old[t.id]&&(date<=old[t.id]!.date||old[t.id]!.season===s&&date<addWeek(old[t.id]!.date))))return;
    const rosters=save.db.select({playerId:rosterSlot.playerId,teamId:rosterSlot.teamId}).from(rosterSlot).all();
    // GATE-8: only rostered players feed the reducer; read their rows, not the whole league history.
    const ids=[...new Set(rosters.map(r=>r.playerId))];
    const personalities=new Map(save.db.select().from(playerPersonality).where(inArray(playerPersonality.playerId,ids)).all().map(p=>[p.playerId,p]));
    const usage=new Map(save.db.select({playerId:playerTendencies.playerId,usage:playerTendencies.usage}).from(playerTendencies).where(inArray(playerTendencies.playerId,ids)).all().map(p=>[p.playerId,p.usage]));
    const years=new Map(save.db.select({personId:player.personId,yos:player.yos}).from(player).where(inArray(player.personId,ids)).all().map(p=>[p.personId,p.yos]));
    const names=new Map(save.db.select({id:person.id,firstName:person.firstName,lastName:person.lastName}).from(person).where(inArray(person.id,ids)).all().map(p=>[p.id,`${p.firstName} ${p.lastName}`.trim()]));
    const games=save.db.select({id:game.id,homeTeamId:game.homeTeamId,awayTeamId:game.awayTeamId,homeScore:game.homeScore,awayScore:game.awayScore}).from(game).where(and(eq(game.season,s),eq(game.seasonType,'REGULAR_SEASON'),eq(game.status,'FINAL'),lte(game.date,date))).orderBy(desc(game.date),desc(game.id)).all();
    const latest=new Map(teams.map(t=>[t.id,games.find(g=>g.homeTeamId===t.id||g.awayTeamId===t.id)]));
    const gameIds=[...new Set([...latest.values()].flatMap(g=>g?[g.id]:[]))];
    const starts=gameIds.length?save.db.select({gameId:playerGameLog.gameId,playerId:playerGameLog.playerId,teamId:playerGameLog.teamId}).from(playerGameLog).where(and(inArray(playerGameLog.gameId,gameIds),eq(playerGameLog.started,true))).all():[];
    const trades=save.db.select({asset:{fromTeamId:tradeAsset.fromTeamId,refId:tradeAsset.refId},date:trade.date}).from(tradeAsset).innerJoin(trade,eq(tradeAsset.tradeId,trade.id))
      .where(and(eq(trade.season,s),eq(trade.status,'EXECUTED'),eq(tradeAsset.assetType,'PLAYER'),lte(trade.date,date))).all();
    const next:Record<string,TeamChemistry>={};
    for(const t of teams){
      const prev=old[t.id]??null,roster=rosters.filter(r=>r.teamId===t.id).map(r=>r.playerId),rosterSet=new Set(roster),last=latest.get(t.id);
      const starters=last?starts.filter(r=>r.gameId===last.id&&r.teamId===t.id&&rosterSet.has(r.playerId)).map(r=>r.playerId):null;
      const recent=games.filter(g=>(g.homeTeamId===t.id||g.awayTeamId===t.id)&&g.homeScore!==null&&g.awayScore!==null);
      let streakKind:'WIN'|'LOSS'|null=null,streakLength=0;
      for(const g of recent){const win=g.homeTeamId===t.id?g.homeScore!>g.awayScore!:g.awayScore!>g.homeScore!,kind=win?'WIN':'LOSS';if(streakKind&&streakKind!==kind)break;streakKind=kind;streakLength++;}
      const streak:ChemistryInput['streak']=streakKind?{kind:streakKind,length:streakLength}:null;
      const tradedStarterIds=prev?trades.filter(r=>r.date>=prev.date&&r.date>=cal.regularSeasonStart&&r.asset.fromTeamId===t.id&&r.asset.refId&&!rosterSet.has(r.asset.refId)).map(r=>r.asset.refId!):[];
      next[t.id]=chemistryWeek(prev,{teamId:t.id,season:s,date,starters,streak,lastGameId:recent[0]?.id??null,tradedStarterIds,
        players:roster.map(id=>({id,name:names.get(id)??id,archetype:personalityArchetype(personalities.get(id),years.get(id)),personalityKnown:personalities.has(id),highUsage:usage.has(id)?usage.get(id)!>=70:null}))});
    }
    writeNamespace(save,'teamChemistry',{version:1,teams:next});
  })();
}
// UTC date arithmetic only; never consults wall-clock time.
function addWeek(date:string){const d=new Date(`${date}T12:00:00Z`);d.setUTCDate(d.getUTCDate()+7);return d.toISOString().slice(0,10);}
export interface TeamChemistryDto {teamId:string;asOf:string;state:TeamChemistry|null;method:string;notes:string[]}
export function teamChemistryView(save:SaveHandle,teamId:string):TeamChemistryDto|null{
  if(!save.db.select({id:team.id}).from(team).where(eq(team.id,teamId)).get())return null;
  const meta=savedMetaRow(save),raw=states(readNamespace(save,'teamChemistry'))[teamId];
  const state=raw&&raw.date<=meta.currentDate?raw:null;
  return {teamId,asOf:meta.currentDate,state,method:'WEEKLY_CHEMISTRY_V1',notes:[
    'Weekly saved snapshot, not a live roster evaluation. Default 60; range 0–100. Game effects (P14-2) at 80+: +3.5% assists, -4% turnovers, faster help rotations; at 30 or below: -5% clutch FG% and switch breakdowns.',
    'Unchanged five recorded starters: +0.4/week. Proven midseason starter trade departures: −4 each. Injury, waiver or rotation changes alone receive no trade penalty.',
    'With new regular-season games: 3–4 consecutive wins/losses ±0.5; 5+ ±1. Two high-usage Me First Scorers: −1.5/week (usage tendency ≥70). Other graph edges are descriptive only.',
    'Derived labels, in priority order: Locker Room Vet (8+ years, leadership ≥70, ego ≤65); Me First Scorer (ego ≥75, professionalism <60); Alpha Competitor (competitiveness ≥75, ego ≥65); Gym Rat (professionalism ≥75, durability mindset ≥70); Laid Back (ego <50, competitiveness <50). Others have no dominant label.',
    'Support: any known label paired with Locker Room Vet, or two Gym Rats. Tension: Alpha Competitor with Laid Back or Me First Scorer. A high-usage feud overrides those edge labels.',
    ...(!state?['Unavailable until a weekly regular-season boundary records evidence. Refreshing this page never initializes or updates chemistry.']:[])]};
}
const scoreCache=new WeakMap<object,Record<string,{score:number;date:string}>>();
/** P14-2 engine input: validated weekly chemistry scores (memoized per immutable namespace document). */
export function chemistryScores(save:SaveHandle):Record<string,{score:number;date:string}>{
  const doc=readNamespace(save,'teamChemistry');
  if(doc===null||typeof doc!=='object')return {};
  let out=scoreCache.get(doc);
  if(!out){out=Object.fromEntries(Object.entries(states(doc)).map(([id,v])=>[id,{score:v.score,date:v.date}]));scoreCache.set(doc,out);}
  return out;
}
