import type { LeagueFile } from '@nba/league-import';
import { TEAMS } from '../../../../tools/league-import/src/teams.js';
import type { SaveHandle } from '@nba/schema';
import { addDays } from '@nba/core';
const winners = 'embiijo01 jacksja02 antetgi01 tatumja01 gilgesh01 doncilu01 butleji01 brownja02 jokicni01 mitchdo01 curryst01 jamesle01 randlju01 sabondo01 foxde01 lillada01 goberru01 brunsja01 edwaran01 duranke01 leonaka01 davisan02 halibty01 bookede01 mobleev01 cunnica01 townska01 willija06 hardeja01 wembavi01 banchpa01'.split(' ');
export function awardLeague(): LeagueFile {
  return { meta: {formatVersion:2, season:2026, asOf:'2026-11-01', sources:[]}, teams: [...TEAMS],
    players: [...winners,'nonwinner'].map(id => ({id,name:id,teamId:null,positions:['PG'],yos:6,stats:{},quality:{}})),
    contracts:[], deadMoney:[], injuries:[], validation:[] };
}
/** TEST-ONLY: a real-League-profile league built without rosters (e.g. pick-source fixtures) gains off-roster
 * stubs for the frozen award winners so the reviewed fail-closed seed check stays unchanged in production. */
export function withAwardWinnerStubs(league: LeagueFile): LeagueFile {
  const known=new Set(league.players.map(p=>p.id));
  const stubs=winners.filter(id=>!known.has(id)).map(id=>({id,name:id,teamId:null,positions:['PG'],yos:6,stats:{},quality:{}}));
  return { ...league, players: [...league.players, ...stubs] } as LeagueFile;
}

/** TEST-ONLY full eligible in-save season; source history remains independent of these logged games. */
export function addEligibleSeededPlayerLogs(s: SaveHandle, ids: string[]) {
  const game=s.sqlite.prepare("INSERT INTO game(id,season,season_type,date,home_team_id,away_team_id,neutral_site,status,is_playoffs,is_cup_game,home_score,away_score,user_involved) VALUES(?,2026,'REGULAR_SEASON',?,'BOS','BKN',0,'FINAL',0,0,110,100,0)");
  const log=s.sqlite.prepare(`INSERT INTO player_game_log(game_id,player_id,season,team_id,opponent_id,is_home,started,role,seconds_played_ds,dnp_reason,pts,fgm,fga,fg3m,fg3a,ftm,fta,orb,drb,ast,stl,blk,tov,pf,plus_minus,on_court_team_poss,on_court_opp_poss,on_court_pts_for,on_court_pts_against,fouled_out,injured_in_game,game_score)
    VALUES(?,?,2026,'BOS','BKN',1,1,'STARTER',15000,NULL,20,8,16,0,0,4,4,1,4,3,1,1,1,2,10,50,50,55,45,0,0,18)`);
  for(let i=0;i<65;i++) { const id=`seeded-game-${i}`;game.run(id,addDays('2026-10-20',i));for(const player of ids)log.run(id,player); }
}
