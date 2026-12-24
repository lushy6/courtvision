import { afterEach, describe, expect, it } from 'vitest';
import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { computePlayerBadgeBitmask, GAME_ENGINE_VERSION, PLAYER_BADGE_MASK, PlayerBadgeBit, simulateGame, type GameSimInput, type TeamSnapshot } from '@nba/engine';
import { createTeam, type GameState } from '../../../../packages/engine/src/gameState.js';
import { chance } from '../../../../packages/engine/src/gameActions.js';
import { INITIAL_GAME_PROFILE } from '../../../../packages/engine/src/gameProfile.js';
import { selectHuntTarget } from '../../../../packages/engine/src/possessionTactics.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { cleanup, fixture, hasLeague } from './fixtures.js';
afterEach(cleanup);
function team(id:string):TeamSnapshot{return {id,name:id,tactics:{tempo:1,threePointBias:0},players:Array.from({length:10},(_,i)=>({playerId:`${id}${i}`,name:`Player ${i}`,positions:['PG'],heightIn:74+i%5*2,attrs:new Int16Array(ATTRIBUTE_KEYS.length).fill(65),badgeMask:0,freshness:100,available:true,usage:1,threePointTendency:.42})),rotation:{players:Array.from({length:10},(_,i)=>({playerId:`${id}${i}`,targetMinutes:i<5?30:18,starter:i<5}))}};}
class Scripted extends Rng{private index=0;constructor(private draws:number[]){super(1);}override nextFloat(){return this.draws[this.index++]??.99;}}
function state():GameState{
  const input:GameSimInput={gameId:'clutch-acceptance',gameSeed:41,engineVersion:GAME_ENGINE_VERSION,home:team('H'),away:team('A'),env:{homeCourtAdvantage:0}},teams:GameState['teams']=[createTeam(input.home),createTeam(input.away)];
  return {input,teams,profile:INITIAL_GAME_PROFILE,period:4,clock:80,shotClock:240,elapsed:0,eventIndex:0,source:'INBOUND',rng:new Scripted([0,0,.4,.99,.99]),result:{gameId:input.gameId,engineVersion:GAME_ENGINE_VERSION,seed:41,homeTeamId:'H',awayTeamId:'A',periods:0,durationDs:0,box:{homeScore:0,awayScore:0,periodScores:[]},teamLogs:teams.map(t=>t.log),playerLogs:teams.flatMap(t=>t.players.map(p=>p.log)),stints:[],shots:[],events:[],energyEnd:[]}};
}
describe('GATE-4 tactical compiled state',()=>{
  it('compiles all six badge flags into an integer and preserves on-court reference identity during repeated bit tests',()=>{
    const view=team('H').players[0]!;view.attrs.fill(100);expect(computePlayerBadgeBitmask(view)).toBe(PLAYER_BADGE_MASK);expect(PLAYER_BADGE_MASK).toBe(63);view.badgeMask=PlayerBadgeBit.FLOOR_GENERAL|PlayerBadgeBit.MOVEMENT_SHOOTER;
    const base=team('H'),snapshot={...base,players:[view,...base.players.slice(1)]};const compiled=createTeam(snapshot),court=compiled.court,player=court.find(p=>p.view.playerId===view.playerId)!;
    for(let i=0;i<1000;i++){expect(player.badgeMask&PlayerBadgeBit.FLOOR_GENERAL).toBe(16);expect(player.badgeMask&PlayerBadgeBit.DROP_COVERAGE_ANCHOR).toBe(0);expect(compiled.court).toBe(court);}
    expect(player.badgeMask).toBe(17); // Functional bitmask contract; no unreliable heap-allocation assertion.
  });
  it('hunts weak guards, slow bigs and foul trouble by stable existing player references',()=>{
    const defense=createTeam(team('A')),guard=defense.court[1]!,big=defense.court[4]!,foul=defense.court[2]!;
    guard.view.attrs[ATTRIBUTE_KEYS.indexOf('perimeterContest')]=10;big.view.positions=['C'];big.view.heightIn=84;big.view.attrs[ATTRIBUTE_KEYS.indexOf('speed')]=10;big.view.attrs[ATTRIBUTE_KEYS.indexOf('lateralQuickness')]=10;foul.log.pf=4;
    expect(selectHuntTarget(defense,'NONE')).toBeUndefined();expect(selectHuntTarget(defense,'WEAKEST_PERIMETER_DEFENDER')).toBe(guard);expect(selectHuntTarget(defense,'SLOW_FOOTED_BIG')).toBe(big);expect(selectHuntTarget(defense,'PLAYER_IN_FOUL_TROUBLE')).toBe(foul);
  });
  it('allows Foul-Up-3 only after the inbound touch at the first eligible clock, respecting a locked NEVER policy',()=>{
    const run=(enabled:boolean)=>{const s=state();s.teams[1].log.pts=3;s.teams[0].timeoutsRemaining=0;s.teams[1].clutch.foulUpThree=enabled?'ALWAYS':'NEVER';chance(s,...s.teams);return s;};
    const s=run(true),events=s.result.events!,touch=events.find(e=>e.type==='INBOUND_TOUCH')!,foul=events.find(e=>e.type==='FOUL'&&e.description==='Up-three foul to deny a tying three')!;
    expect(touch.index).toBeLessThan(foul.index);expect(foul.clockDs).toBe(69);expect(run(false).result.events!.some(e=>e.description==='Up-three foul to deny a tying three')).toBe(false);expect(run(true).result.events).toEqual(events);
  });
});
describe.skipIf(!hasLeague)('GATE-4 real-template tactical replay',()=>{
  it('replays identical saved snapshots/state/seed bit-for-bit without modifying the franchise',()=>{
    const s=fixture(),input:GameSimInput={gameId:'tactical-replay',engineVersion:GAME_ENGINE_VERSION,gameSeed:41,home:buildTeamSnapshot(s,'CHI'),away:buildTeamSnapshot(s,'BOS'),env:{homeCourtAdvantage:.02}},before=s.sqlite.serialize();
    input.home.tactics.pnrHuntPolicy='WEAKEST_PERIMETER_DEFENDER';input.away.tactics.pnrCoverageScheme='SWITCH_ALL';
    const run=()=>JSON.stringify(simulateGame(input,{seed:41,sink:'full'}));expect(run()).toBe(run());expect(s.sqlite.serialize()).toEqual(before);
  },60000);
});
