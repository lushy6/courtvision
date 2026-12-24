import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { playerSeasonAdvanced, playerSeasonStats, saveMeta, seasonAwardRun, trade, tradeAsset, transactionLedger, type SaveHandle } from '@nba/schema';
import { readGmTenure } from './gmCareer.js';

export const MOVE_GRADE_METHOD='FOLLOWING_LEDGER_SEASON_WS_V1' as const;
type Receipt=typeof transactionLedger.$inferSelect;
export interface MoveGrade {
  method:typeof MOVE_GRADE_METHOD; gradedOn:string; evaluationSeason:number; letter:'A'|'B'|'C'|'D'|'F'; score:number;
  basis:'PLAYER_WS'|'INCOMING_MINUS_OUTGOING_WS'; contextHash:string;
  context:{transactionId:string;date:string;timestamp:string;phase:string;teamId:string|null;teamIds:string[];type:string;season:number;playerIds:string[];pickIds:string[];contractId:string|null;salaryBookDelta:number;cashDelta:number;notes:string|null;
    legs:{kind:string;from:string;to:string;assetId:string|null;amount:number|null}[]};
  inputs:{playerId:string;side:'IN'|'OUT';winShares:number;stints:{teamId:string;games:number;ws:number;computedAt:string}[]}[];
  completionReceiptId:string;
}
export interface MoveGradeStatus { grade:MoveGrade|null; reason:string|null }
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function productionGrade(score:number,tradeBalance:boolean):MoveGrade['letter']{
  const thresholds=tradeBalance?[5,2,-2,-5]:[8,5,2,0];
  return score>=thresholds[0]!?'A':score>=thresholds[1]!?'B':score>=thresholds[2]!?'C':score>=thresholds[3]!?'D':'F';
}
function context(save:SaveHandle,r:Receipt):MoveGrade['context']{
  const legs=r.tradeId?save.db.select().from(tradeAsset).where(eq(tradeAsset.tradeId,r.tradeId)).all().filter(a=>a.fromTeamId===r.teamId||a.toTeamId===r.teamId)
    .sort((a,b)=>a.id.localeCompare(b.id)).map(a=>({kind:a.assetType,from:a.fromTeamId,to:a.toTeamId,assetId:a.refId,amount:a.amount})):[];
  return {transactionId:r.transactionId,date:r.date,timestamp:r.timestamp,phase:r.phase,teamId:r.teamId,teamIds:[...r.teamIds],type:r.type,season:r.season,playerIds:[...r.playerIds],pickIds:[...r.pickIds],contractId:r.contractId,salaryBookDelta:r.salaryDelta,cashDelta:r.cashDelta,notes:r.notes,legs};
}
function stored(save:SaveHandle):Record<string,MoveGrade>{
  const raw=save.db.select().from(saveMeta).get()!.settings.signatureMoveGrades as {version?:number;grades?:unknown}|undefined;
  return raw?.version===1&&raw.grades&&typeof raw.grades==='object'&&!Array.isArray(raw.grades)?raw.grades as Record<string,MoveGrade>:{};
}
export function savedMoveGrade(save:SaveHandle,r:Receipt):MoveGrade|null{
  const meta=save.db.select().from(saveMeta).get()!,tenure=readGmTenure(meta.settings.gmCareer,meta.userTeamId);
  if(!tenure||r.teamId!==tenure.teamId||r.date<tenure.startDate)return null;
  const g=stored(save)[`${r.type}:${r.transactionId}`],date=meta.currentDate;
  if(!g||g.method!==MOVE_GRADE_METHOD||typeof g.gradedOn!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(g.gradedOn)||g.gradedOn>date||g.gradedOn<r.date||g.evaluationSeason!==r.season+1||!['A','B','C','D','F'].includes(g.letter)||!Number.isFinite(g.score)||!['PLAYER_WS','INCOMING_MINUS_OUTGOING_WS'].includes(g.basis)||!g.context||!Array.isArray(g.inputs)||!g.inputs.length||typeof g.completionReceiptId!=='string'||g.contextHash!==hash(context(save,r))||g.contextHash!==hash(g.context))return null;
  if(g.inputs.some(p=>!p||typeof p.playerId!=='string'||!['IN','OUT'].includes(p.side)||!Number.isFinite(p.winShares)||!Array.isArray(p.stints)||!p.stints.length||p.stints.some(s=>!s||typeof s.teamId!=='string'||!Number.isSafeInteger(s.games)||s.games<=0||!Number.isFinite(s.ws)||typeof s.computedAt!=='string')))return null;
  if(productionGrade(g.score,g.basis==='INCOMING_MINUS_OUTGOING_WS')!==g.letter)return null;
  return g;
}
export function evaluateMoveGrade(save:SaveHandle,r:Receipt):MoveGradeStatus{
  const meta=save.db.select().from(saveMeta).get()!,tenure=readGmTenure(meta.settings.gmCareer,meta.userTeamId);
  const no=(reason:string):MoveGradeStatus=>({grade:null,reason});
  if(!tenure||r.teamId!==tenure.teamId||r.date<tenure.startDate||r.date>meta.currentDate)return no('Verified GM tenure at the transaction date is unavailable.');
  const c=context(save,r),isTrade=r.type==='TRADE';
  let players:{playerId:string;side:'IN'|'OUT'}[]=[];
  if(isTrade){
    const executed=r.tradeId?save.db.select().from(trade).where(eq(trade.id,r.tradeId)).get():null;
    if(executed?.status!=='EXECUTED'||!c.legs.length)return no('Executed trade and original asset-leg evidence are unavailable.');
    if(c.legs.some(a=>a.kind!=='PLAYER'||!a.assetId))return no('Pick, cash or other asset legs lack a supported retrospective valuation; the whole move remains ungraded.');
    players=c.legs.map(a=>({playerId:a.assetId!,side:a.to===r.teamId?'IN':'OUT'}));
    if(!players.some(p=>p.side==='IN')||!players.some(p=>p.side==='OUT'))return no('Both original player sides are required for a production-balance grade.');
  }else{
    if(!['SIGN','RE_SIGN','EXTEND','DRAFT_PICK'].includes(r.type)||r.playerIds.length!==1||(r.type!=='DRAFT_PICK'&&r.pickIds.length>0))return no('A supported single-player move receipt is required; rookie signing duplicates and mixed packages are not graded.');
    players=[{playerId:r.playerIds[0]!,side:'IN'}];
  }
  if(new Set(players.map(p=>p.playerId)).size!==players.length)return no('Original player legs contain duplicates; no production balance is inferred.');
  const evaluationSeason=r.season+1;
  const complete=save.db.select().from(seasonAwardRun).where(and(eq(seasonAwardRun.season,evaluationSeason),eq(seasonAwardRun.status,'RECOGNIZED'))).all()
    .filter(run=>(run.modelVersion==='GAME_SEASON_AWARD_VOTING_V1'||run.modelVersion==='GAME_SEASON_AWARD_VOTING_V2')&&!run.label.includes('PARTIAL_FIRST_SEASON')&&run.effectiveAt.slice(0,10)<=meta.currentDate).sort((a,b)=>a.id.localeCompare(b.id))[0];
  if(!complete)return no(`The ${evaluationSeason}–${String(evaluationSeason+1).slice(-2)} following-ledger-season completion receipt is unavailable; the move is not mature for this method.`);
  const inputs:MoveGrade['inputs']=[];
  for(const p of players){
    const stats=save.db.select().from(playerSeasonStats).where(and(eq(playerSeasonStats.playerId,p.playerId),eq(playerSeasonStats.season,evaluationSeason),eq(playerSeasonStats.seasonType,'REGULAR_SEASON'))).all().filter(s=>s.gp>0);
    const advanced=save.db.select().from(playerSeasonAdvanced).where(and(eq(playerSeasonAdvanced.playerId,p.playerId),eq(playerSeasonAdvanced.season,evaluationSeason),eq(playerSeasonAdvanced.seasonType,'REGULAR_SEASON'))).all();
    if(!stats.length)return no(`Retained following-season games are unavailable for ${p.playerId}; absence is not zero production.`);
    const participation=complete.pool.find(entry=>entry.playerId===p.playerId);
    if(!participation||participation.loggedGames!==stats.reduce((n,s)=>n+s.gp,0)||!complete.coverageEvidenceIds.includes(`award-coverage:v1:${evaluationSeason}:${p.playerId}`))
      return no(`Complete following-season participation/stint coverage is unavailable for ${p.playerId}. DNP/count discrepancies are not guessed.`);
    if(advanced.some(a=>!stats.some(s=>s.teamId===a.teamId)))return no(`Retained team-stint statistics are incomplete for ${p.playerId}.`);
    const stints:MoveGrade['inputs'][number]['stints']=[];
    for(const s of [...stats].sort((a,b)=>a.teamId.localeCompare(b.teamId))){
      const a=advanced.find(a=>a.teamId===s.teamId);
      if(!a||a.dirty||a.ws===null||!Number.isFinite(a.ws)||!a.computedAt||a.computedAt.slice(0,10)>meta.currentDate)return no(`Clean retained Win Shares are unavailable for ${p.playerId}/${s.teamId}. No grade is inferred.`);
      stints.push({teamId:s.teamId,games:s.gp,ws:a.ws,computedAt:a.computedAt});
    }
    inputs.push({...p,winShares:stints.reduce((n,s)=>n+s.ws,0),stints});
  }
  const score=inputs.reduce((n,p)=>n+(p.side==='IN'?p.winShares:-p.winShares),0);
  return {reason:null,grade:{method:MOVE_GRADE_METHOD,gradedOn:meta.currentDate,evaluationSeason,letter:productionGrade(score,isTrade),score,basis:isTrade?'INCOMING_MINUS_OUTGOING_WS':'PLAYER_WS',context:c,contextHash:hash(c),inputs,completionReceiptId:complete.id}};
}
/** Explicit materialization: no transaction/contract/stat writer is invoked. */
export function refreshMoveGrades(save:SaveHandle){
  return save.sqlite.transaction(()=>{
    const meta=save.db.select().from(saveMeta).get()!,tenure=readGmTenure(meta.settings.gmCareer,meta.userTeamId);
    const grades={...stored(save)};
    let recorded=0;
    if(tenure){
      const rows=save.db.select().from(transactionLedger).where(eq(transactionLedger.teamId,tenure.teamId)).orderBy(asc(transactionLedger.seq),asc(transactionLedger.id)).all();
      const seen=new Set<string>();
      for(const r of rows){const id=`${r.type}:${r.transactionId}`;if(seen.has(id)||!['TRADE','SIGN','RE_SIGN','EXTEND','DRAFT_PICK'].includes(r.type))continue;seen.add(id);
        if(savedMoveGrade(save,r))continue;
        const next=evaluateMoveGrade(save,r);if(next.grade){grades[id]=next.grade;recorded++;}
      }
    }
    if(recorded)save.db.update(saveMeta).set({settings:{...meta.settings,signatureMoveGrades:{version:1,grades}}}).where(eq(saveMeta.id,meta.id)).run();
    return {recorded,method:MOVE_GRADE_METHOD};
  }).immediate();
}
