import type { CourtEvent, CourtReplayDto } from '@nba/server/api';

/** Bundled synthetic recording. No real League result, engine RNG, filesystem or API dependency. */
const events:CourtEvent[]=[];
let home=0,away=0;
function record(period:number,clockDs:number,type:string,teamId:string|null,playerId:string|null,points:number,zone:string|null,made:boolean|null){
  if(teamId==='HOME')home+=points;else if(teamId==='AWAY')away+=points;
  events.push({seq:events.length,period,clockDs,shotClockDs:type==='SHOT'?80:null,type,teamId,playerId,points,homeScore:home,awayScore:away,zone,made,description:`Synthetic demo ${type.toLowerCase().replaceAll('_',' ')}`});
}
for(let period=1;period<=5;period++){
  const length=period<=4?7200:3000;
  record(period,length,'PERIOD_START',null,null,0,null,null);
  record(period,length-100,'SHOT','HOME','home-guard',2,'RIM',true);
  record(period,length-180,'SHOT','AWAY','away-wing',0,'CORNER_3',false);
  record(period,length-240,'TURNOVER','HOME','home-guard',0,null,null);
  record(period,length-320,'SHOT','AWAY','away-wing',3,'ABOVE_BREAK_3',true);
  record(period,length-440,'SHOT','HOME','home-big',0,'PAINT',false);
  record(period,length-560,'SHOT','HOME','home-guard',2,'MID-RANGE',true);
  record(period,length-640,'FREE_THROW','AWAY','away-wing',1,'FREE_THROW',true);
  record(period,0,period===5?'GAME_END':'PERIOD_END',null,null,0,null,null);
}
// Regulation is tied 16–16; the demo overtime is decided by one additional basket.
const end=events.pop()!;
record(5,20,'SHOT','HOME','home-big',2,'PAINT',true);
events.push({...end,seq:events.length,homeScore:home,awayScore:away});
export const courtDemo={
  home:{id:'HOME',name:'Home demo team'},away:{id:'AWAY',name:'Away demo team'},
  players:[{id:'home-guard',name:'Home Guard'},{id:'home-big',name:'Home Center'},{id:'away-wing',name:'Away Wing'}],
  data:{gameId:'bundled-court-demo-v1',periods:5,homeTeamId:'HOME',awayTeamId:'AWAY',source:'STORED_EVENTS',events} satisfies CourtReplayDto,
};
