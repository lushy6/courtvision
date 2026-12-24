import { diffDays } from '@nba/core';

export type Archetype='ALPHA_COMPETITOR'|'GYM_RAT'|'LOCKER_ROOM_VET'|'ME_FIRST_SCORER'|'LAID_BACK';
export interface CliquePlayer {id:string;name:string;archetype:Archetype|null;personalityKnown:boolean;highUsage:boolean|null}
export interface CliqueGraph {nodes:CliquePlayer[];edges:{a:string;b:string;kind:'SUPPORT'|'TENSION'|'USAGE_FEUD'}[];feudPlayerIds:string[]}
export interface ChemistryInput {
  teamId:string;season:number;date:string;starters:string[]|null;players:CliquePlayer[];
  /** Executed departures since the previous snapshot, supplied by the evidence adapter. */
  tradedStarterIds:string[];streak:{kind:'WIN'|'LOSS';length:number}|null;lastGameId:string|null;
}
export interface TeamChemistry {
  teamId:string;season:number;date:string;score:number;starters:string[]|null;lastGameId:string|null;
  streak:ChemistryInput['streak'];graph:CliqueGraph;
  delta:{continuity:number;departures:number;streak:number;feud:number;total:number};
  tradedStarterIds:string[];notes:string[];
}
export function cliqueGraph(players:CliquePlayer[]):CliqueGraph{
  const nodes=[...players].sort((a,b)=>a.id.localeCompare(b.id));
  const feudPlayerIds=nodes.filter(p=>p.archetype==='ME_FIRST_SCORER'&&p.highUsage===true).map(p=>p.id);
  const feud=new Set(feudPlayerIds.length>=2?feudPlayerIds:[]),edges:CliqueGraph['edges']=[];
  for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){
    const a=nodes[i]!,b=nodes[j]!;if(!a.archetype||!b.archetype)continue;
    let kind:CliqueGraph['edges'][number]['kind']|null=null;
    if(feud.has(a.id)&&feud.has(b.id))kind='USAGE_FEUD';
    else if(a.archetype==='LOCKER_ROOM_VET'||b.archetype==='LOCKER_ROOM_VET'||a.archetype==='GYM_RAT'&&b.archetype==='GYM_RAT')kind='SUPPORT';
    else if(a.archetype==='ALPHA_COMPETITOR'&&['LAID_BACK','ME_FIRST_SCORER'].includes(b.archetype)||b.archetype==='ALPHA_COMPETITOR'&&['LAID_BACK','ME_FIRST_SCORER'].includes(a.archetype))kind='TENSION';
    if(kind)edges.push({a:a.id,b:b.id,kind});
  }
  return {nodes,edges,feudPlayerIds:[...feud]};
}
const validFive=(ids:string[]|null)=>ids!==null&&ids.length===5&&new Set(ids).size===5;
const round=(n:number)=>Math.round(n*10)/10;
/** Pure, deterministic weekly reducer. No engine, database, clock or RNG access. */
export function chemistryWeek(previous:TeamChemistry|null,input:ChemistryInput):TeamChemistry{
  if(previous&&(input.date<=previous.date||input.season===previous.season&&diffDays(previous.date,input.date)<7))return previous;
  const prior=previous?.season===input.season?previous:null,graph=cliqueGraph(input.players);
  const starters=validFive(input.starters)?[...input.starters!].sort():null;
  const tradedStarterIds=prior?[...new Set(input.tradedStarterIds)].filter(id=>prior.starters?.includes(id)).sort():[];
  const unchanged=starters!==null&&validFive(prior?.starters??null)&&starters.every(id=>prior!.starters!.includes(id));
  const continuity=prior&&unchanged&&!tradedStarterIds.length?0.4:0;
  const departures=-4*tradedStarterIds.length;
  const newGame=prior&&input.lastGameId!==null&&input.lastGameId!==prior.lastGameId;
  const streak=newGame&&input.streak&&input.streak.length>=3?(input.streak.kind==='WIN'?1:-1)*(input.streak.length>=5?1:0.5):0;
  const feud=prior&&graph.feudPlayerIds.length>=2?-1.5:0;
  const score=round(Math.max(0,Math.min(100,(prior?.score??60)+continuity+departures+streak+feud)));
  return {teamId:input.teamId,season:input.season,date:input.date,score,starters,lastGameId:input.lastGameId,streak:input.streak,graph,
    delta:{continuity,departures,streak,feud,total:round(score-(prior?.score??60))},tradedStarterIds,
    notes:[...(!prior?['Baseline initialized at 60; no retrospective weekly credit.']:[]),
      ...(!starters?['Current five-starter evidence unavailable; no continuity bonus.']:[]),
      ...(graph.nodes.some(p=>!p.personalityKnown)?['Some personality evidence is unavailable; unknown players create no clique edges.']:[]),
      ...(graph.nodes.some(p=>p.highUsage===null)?['Some usage evidence is unavailable; those players cannot trigger a usage feud.']:[])]};
}
