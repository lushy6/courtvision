import { and, asc, eq } from 'drizzle-orm';
import { game, playEvent, shotEvent, type SaveHandle } from '@nba/schema';
export interface CourtEvent {seq:number;period:number;clockDs:number;shotClockDs:number|null;type:string;teamId:string|null;playerId:string|null;points:number;homeScore:number;awayScore:number;zone:string|null;made:boolean|null;description:string}
export interface CourtReplayDto {gameId:string;periods:number;homeTeamId:string;awayTeamId:string;source:'STORED_EVENTS'|'VERIFIED_REPLAY';events:CourtEvent[]}
/** Prefer complete persisted events; thin or inconsistent evidence is not presented as a complete game. */
export function storedCourtEvents(save:SaveHandle,id:string):CourtReplayDto|null{
  const g=save.db.select().from(game).where(and(eq(game.id,id),eq(game.status,'FINAL'))).get();if(!g)return null;
  const rows=save.db.select().from(playEvent).where(eq(playEvent.gameId,id)).orderBy(asc(playEvent.seq)).all();
  const first=rows[0],last=rows.at(-1);
  if(!first||!last||first.type!=='PERIOD_START'||first.period!==1||first.clockDs!==7200||first.scoreHome!==0||first.scoreAway!==0||last.type!=='GAME_END'||last.scoreHome!==g.homeScore||last.scoreAway!==g.awayScore||last.period!==(g.periods??4))return null;
  const shots=new Map(save.db.select().from(shotEvent).where(eq(shotEvent.gameId,id)).all().map(s=>[s.id,s]));
  const events:CourtEvent[]=[];
  for(let i=0;i<rows.length;i++){
    const r=rows[i]!,prev=rows[i-1],limit=r.period<=4?7200:3000;
    if(r.period<1||r.clockDs<0||r.clockDs>limit||prev&&(r.seq!==prev.seq+1||r.period<prev.period||r.period===prev.period&&r.clockDs>prev.clockDs||r.scoreHome<prev.scoreHome||r.scoreAway<prev.scoreAway))return null;
    const homeDelta=r.scoreHome-(prev?.scoreHome??0),awayDelta=r.scoreAway-(prev?.scoreAway??0),points=homeDelta+awayDelta;
    if(homeDelta>0&&awayDelta>0)return null;
    const shot=r.shotEventId?shots.get(r.shotEventId):undefined;
    const detailed=shot?.zoneDetailed,zone=r.type==='FREE_THROW'?'FREE_THROW':detailed?.startsWith('CORNER3')?'CORNER_3':detailed?.startsWith('AB3')?'ABOVE_BREAK_3':shot?.zone??(typeof r.textParams?.zone==='string'?r.textParams.zone:null);
    events.push({seq:r.seq,period:r.period,clockDs:r.clockDs,shotClockDs:r.shotClockDs,type:r.type,teamId:homeDelta>0?g.homeTeamId:awayDelta>0?g.awayTeamId:r.offTeamId,playerId:shot?.shooterId??r.actors.primary??null,points,homeScore:r.scoreHome,awayScore:r.scoreAway,zone,
      made:r.type==='FREE_THROW'?r.ft?.made??points>0:r.type==='SHOT'?shot?.made??points>0:null,description:typeof r.textParams?.description==='string'?r.textParams.description:r.textKey});
  }
  return {gameId:id,periods:g.periods??last.period,homeTeamId:g.homeTeamId,awayTeamId:g.awayTeamId,source:'STORED_EVENTS',events};
}
