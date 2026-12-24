import { and, asc, eq, like } from 'drizzle-orm';
import { game, person, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { cupGroups } from '../season/cup.js';

export interface CupDto {
  season:number|null; seasons:number[]; asOf:string;
  groups:{id:string;conference:string;completeRegulationEvidence:boolean;rows:{teamId:string;name:string;rank:number;wins:number;losses:number;pointDiff:number|null;points:number|null}[]}[];
  bracket:{id:string;round:'CUP_QF'|'CUP_SF'|'CUP_FINAL';conference:string|null;high:{teamId:string;name:string;seed:number|null;wins:number};low:{teamId:string;name:string;seed:number|null;wins:number};winnerTeamId:string|null;
    games:{id:string;date:string;status:string;homeScore:number|null;awayScore:number|null}[]}[];
  champion:{teamId:string;name:string;source:'HISTORY'|'BRACKET'}|null;
  mvp:{playerId:string;name:string}|null;prizePerPlayer:number|null;notes:string[];
}
export function cupView(save:SaveHandle,requested?:number):CupDto{
  const meta=save.db.select().from(saveMeta).get()!;
  const raw=meta.settings.cupHistory;
  const history=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw as Record<string,unknown>:{};
  const series=save.db.select().from(playoffSeries).where(like(playoffSeries.round,'CUP_%')).all();
  const seasons=[...new Set([...save.db.select().from(season).all().map(s=>s.season),...series.map(s=>s.season),...Object.keys(history).filter(s=>/^\d{4}$/.test(s)).map(Number)])].sort((a,b)=>b-a);
  const selected=requested??seasons[0]??null;
  if(requested!==undefined&&!seasons.includes(requested))throw new RangeError('Cup season unavailable');
  const teams=new Map(save.db.select().from(team).all().map(t=>[t.id,`${t.city} ${t.name}`]));
  const name=(id:string)=>teams.get(id)??id;
  const games=selected===null?[]:save.db.select().from(game).where(and(eq(game.season,selected),eq(game.isCupGame,true))).all();
  const hasRegulation=(g:typeof games[number])=>[g.lineScore?.home,g.lineScore?.away].every(scores=>Array.isArray(scores)&&scores.length>=4&&scores.slice(0,4).every(n=>Number.isFinite(n)));
  const groups=(selected===null?[]:cupGroups(save,selected)).map(g=>{
    const missing=new Set(games.filter(x=>x.status==='FINAL'&&!x.seriesId&&x.seasonType==='REGULAR_SEASON'&&!hasRegulation(x)).flatMap(x=>[x.homeTeamId,x.awayTeamId]));
    return {id:g.id,conference:g.conference,completeRegulationEvidence:g.rows.every(r=>!missing.has(r.teamId)),rows:g.rows.map(r=>({...r,name:name(r.teamId),pointDiff:missing.has(r.teamId)?null:r.pointDiff,points:missing.has(r.teamId)?null:r.points}))};
  });
  const rounds=['CUP_QF','CUP_SF','CUP_FINAL'] as const;
  const bracket=series.filter(s=>s.season===selected&&rounds.includes(s.round as typeof rounds[number])).sort((a,b)=>rounds.indexOf(a.round as typeof rounds[number])-rounds.indexOf(b.round as typeof rounds[number])||a.id.localeCompare(b.id))
    .map(s=>({id:s.id,round:s.round as typeof rounds[number],conference:s.conference,high:{teamId:s.highSeedTeamId,name:name(s.highSeedTeamId),seed:s.highSeed,wins:s.highWins},low:{teamId:s.lowSeedTeamId,name:name(s.lowSeedTeamId),seed:s.lowSeed,wins:s.lowWins},winnerTeamId:s.winnerTeamId,
      games:save.db.select().from(game).where(eq(game.seriesId,s.id)).orderBy(asc(game.date),asc(game.id)).all().map(g=>({id:g.id,date:g.date,status:g.status,homeScore:g.homeScore,awayScore:g.awayScore}))}));
  const saved=selected===null?null:history[selected];
  const h=saved&&typeof saved==='object'?saved as Record<string,unknown>:{};
  const historyWinner=typeof h.winnerTeamId==='string'?h.winnerTeamId:null,bracketWinner=bracket.find(s=>s.round==='CUP_FINAL')?.winnerTeamId??null;
  const conflict=historyWinner!==null&&bracketWinner!==null&&historyWinner!==bracketWinner;
  const winner=conflict?null:historyWinner??bracketWinner;
  const mvpId=typeof h.mvpPlayerId==='string'?h.mvpPlayerId:null;
  const mvp=mvpId?save.db.select().from(person).where(eq(person.id,mvpId)).get():null;
  return {season:selected,seasons,asOf:meta.currentDate,groups,bracket,champion:winner?{teamId:winner,name:name(winner),source:historyWinner?'HISTORY':'BRACKET'}:null,
    mvp:!conflict&&mvpId?{playerId:mvpId,name:mvp?`${mvp.firstName} ${mvp.lastName}`.trim():mvpId}:null,
    prizePerPlayer:typeof h.prizePerPlayer==='number'&&Number.isFinite(h.prizePerPlayer)&&h.prizePerPlayer>=0?h.prizePerPlayer:null,
    notes:['Group order uses cupGroups: record, head-to-head among tied teams, regulation point differential, regulation points, prior-season record, then a seeded draw. Overtime decides W–L but is excluded from scoring tiebreakers.',
      'Quarterfinals and semifinals count in regular-season standings. The neutral-site Cup Championship does not. Missing brackets, MVP or history remain unavailable; this page never advances the Cup.',
      ...(groups.some(g=>!g.completeRegulationEvidence)?['Some recorded games lack four-quarter line scores. Regulation totals are unavailable for affected teams; group ranks retain the source helper’s order and may be provisional.']:[]),
      ...(conflict?['Cup history and the stored final disagree. Champion/MVP are unavailable pending source reconciliation.']:[])]};
}
