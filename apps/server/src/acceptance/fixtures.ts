import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { eq } from 'drizzle-orm';
import { contract, contractYear, game, openSaveDb, owner, player, playerSeasonAdvanced, playerSeasonStats, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
export const hasLeague=existsSync(DEFAULT_LEAGUE),hasSchedule=hasLeague&&existsSync(DEFAULT_SCHEDULE);
export { DEFAULT_SCHEDULE };
let league:LeagueFile|undefined;
const saves:SaveHandle[]=[];
export const keep=(save:SaveHandle)=>{saves.push(save);return save;};
export function fixture(){
  league??=JSON.parse(readFileSync(DEFAULT_LEAGUE,'utf8')) as LeagueFile;
  return keep(createSaveFromLeagueTemplate(':memory:',league,{name:'acceptance',saveSeed:41,userTeamId:'CHI',startDate:'2026-10-01'}));
}
export const reopen=(save:SaveHandle)=>keep(openSaveDb(save.sqlite.serialize()));
export function cleanup(){for(const save of saves.splice(0))save.close();}
export function date(save:SaveHandle,currentDate:string){save.db.update(saveMeta).set({currentDate}).run();}
export function settings(save:SaveHandle,patch:Record<string,unknown>){const meta=save.db.select().from(saveMeta).get()!;save.db.update(saveMeta).set({settings:{...meta.settings,...patch}}).run();}
export function players(save:SaveHandle,teamId='CHI'){return save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId,teamId)).all().filter(r=>r.slotType==='STANDARD').map(r=>r.playerId);}
/** Arranged completed-score evidence in a private template clone; never touches runtime files. */
export function final(save:SaveHandle,id:string,homeTeamId:string,awayTeamId:string,day='2026-11-01'){
  save.db.insert(game).values({id,season:2026,seasonType:'REGULAR_SEASON',date:day,homeTeamId,awayTeamId,status:'FINAL',neutralSite:false,isPlayoffs:false,isCupGame:false,userInvolved:false,homeScore:110,awayScore:100,periods:4}).run();
}
/** Controlled equal-salary exchanges: the human deliberately offers stronger recorded production. */
export function tradeScenario(save:SaveHandle){
  save.db.update(owner).set({spendingAuthority:'NO_LIMIT',budgetTolerance:1000000000}).run();
  date(save,'2026-12-20');const chi=players(save).slice(0,2),bos=players(save,'BOS')[0]!,nyk=players(save,'NYK')[0]!;
  for(const [id,teamId,bpm]of [[chi[0]!,'CHI',12],[chi[1]!,'CHI',12],[bos,'BOS',-2],[nyk,'NYK',-2]] as const){
    save.db.update(player).set({noTradeClause:false,implicitVetoUntil:null,tradeEligibleDate:null,aggregationEligibleDate:null,reacquireBlocks:[]}).where(eq(player.personId,id)).run();
    const c=save.db.select().from(contract).where(eq(contract.playerId,id)).all().find(c=>c.teamId===teamId&&c.terminatedDate===null)!;
    save.db.update(contractYear).set({baseSalary:10000000,capHit:10000000,taxHit:10000000}).where(eq(contractYear.contractId,c.id)).run();
    const stat={gp:20,gs:20,secondsDs:360000,pts:400,fgm:160,fga:320,fg3m:40,fg3a:100,ftm:40,fta:50,orb:20,drb:80,ast:100,stl:20,blk:10,tov:40,pf:40,plusMinus:0};
    save.db.insert(playerSeasonStats).values({playerId:id,teamId,season:2026,seasonType:'REGULAR_SEASON',...stat}).onConflictDoUpdate({target:[playerSeasonStats.playerId,playerSeasonStats.season,playerSeasonStats.teamId,playerSeasonStats.seasonType],set:stat}).run();
    save.db.insert(playerSeasonAdvanced).values({playerId:id,teamId,season:2026,seasonType:'REGULAR_SEASON',dirty:false,computedAt:'2026-12-20',bpm}).onConflictDoUpdate({target:[playerSeasonAdvanced.playerId,playerSeasonAdvanced.season,playerSeasonAdvanced.teamId,playerSeasonAdvanced.seasonType],set:{dirty:false,computedAt:'2026-12-20',bpm}}).run();
  }return {chi:chi as [string,string],bos,nyk};
}
