import { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';
import { saveMeta, season, type SaveHandle } from '@nba/schema';
import { fixture, insertFinancialsRow } from '../draft/testFixture.js';

/**
 * TEST-ONLY season-award fixture: the shared 30-team draft fixture at the 2026 regular-season end, with two
 * synthetic 82-game regular-season series (T00 v T01 = "a", T02 v T03 = "b") whose rows are already FINAL,
 * and recorded per-game player logs written directly (fixture numbers, not real players).
 */
export const S = 2026;
export const CAL = buildLeagueCalendar(S);
export const START = CAL.keyDates.regularSeasonStart;
export const END = CAL.keyDates.regularSeasonEnd;
/** A full 25-minute game: counts toward the 65-game rule (20+) and clears the AWARD_MODEL_V2 24-MPG floor. */
export const FULL = 15000;
export const GAMES = 82;

export interface Line { pts: number; fgm: number; fga: number; ftm: number; fta: number; orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number; ptsAgainst: number; oppPoss: number }
export const BASE: Line = { pts: 10, fgm: 4, fga: 9, ftm: 2, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 1, pf: 2, ptsAgainst: 50, oppPoss: 50 };

export const gameDate = (i: number) => addDays(START, i - 1);
const series = (team: string) => (team === 'T00' || team === 'T01' ? 'a' : 'b');
const opponent = (team: string) => ({ T00: 'T01', T01: 'T00', T02: 'T03', T03: 'T02' })[team]!;
export const gameId = (team: string, i: number) => `${series(team)}${i}`;

export interface AwardSaveOptions { path?: string; saveSeed?: number; createdAt?: string; currentDate?: string }
export function awardSave(opts: AwardSaveOptions = {}): SaveHandle {
  const s = fixture({ ...(opts.path ? { path: opts.path } : {}), open: false });
  insertFinancialsRow(s, S, []);
  s.db.update(saveMeta).set({ currentDate: opts.currentDate ?? END, saveSeed: opts.saveSeed ?? 41, createdAt: opts.createdAt ?? '2026-10-01' }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_POST_DEADLINE' }).run();
  const insert = s.sqlite.prepare(`INSERT INTO game(id,season,season_type,date,home_team_id,away_team_id,neutral_site,status,is_playoffs,is_cup_game,home_score,away_score,user_involved)
    VALUES (?,?,?,?,?,?,0,'FINAL',0,0,?,?,0)`);
  for (let i = 1; i <= GAMES; i++) {
    // T00 wins every "a" game; T02 wins the odd "b" games.
    const aHome = i % 2 === 0 ? 'T00' : 'T01';
    insert.run(`a${i}`, S, 'REGULAR_SEASON', gameDate(i), aHome, aHome === 'T00' ? 'T01' : 'T00', aHome === 'T00' ? 110 : 100, aHome === 'T00' ? 100 : 110);
    insert.run(`b${i}`, S, 'REGULAR_SEASON', gameDate(i), 'T02', 'T03', i % 2 ? 105 : 95, i % 2 ? 95 : 105);
  }
  return s;
}

/** A non-regular-season game for exclusion tests. */
export function addOtherGame(s: SaveHandle, id: string, seasonType: 'PLAYOFFS' | 'PLAY_IN' | 'CUP_FINAL' | 'PRESEASON', date: string) {
  s.sqlite.prepare(`INSERT INTO game(id,season,season_type,date,home_team_id,away_team_id,neutral_site,status,is_playoffs,is_cup_game,home_score,away_score,user_involved)
    VALUES (?,?,?,?,'T00','T01',0,'FINAL',?,?,110,100,0)`).run(id, S, seasonType, date, seasonType === 'PLAYOFFS' ? 1 : 0, seasonType === 'CUP_FINAL' ? 1 : 0);
}

export function addPerson(s: SaveHandle, id: string) {
  s.sqlite.prepare(`INSERT OR IGNORE INTO person(id,first_name,last_name,nationality,kind) VALUES (?,?,?,'[]','PLAYER')`).run(id, 'Test', id);
  s.sqlite.prepare(`INSERT OR IGNORE INTO player(person_id,positions,yos,no_trade_clause,injury_status) VALUES (?,'["SF"]',7,0,'HEALTHY')`).run(id);
}

const LOG_SQL = `INSERT INTO player_game_log(game_id,player_id,season,team_id,opponent_id,is_home,started,role,seconds_played_ds,dnp_reason,pts,fgm,fga,fg3m,fg3a,ftm,fta,orb,drb,ast,stl,blk,tov,pf,plus_minus,on_court_team_poss,on_court_opp_poss,on_court_pts_for,on_court_pts_against,fouled_out,injured_in_game,game_score)
  VALUES (?,?,?,?,?,0,?,?,?,?,?,?,?,0,0,?,?,?,?,?,?,?,?,?,0,?,?,?,?,0,0,?)`;
/** Writes one log per minutes entry, for consecutive games of the team's series starting at `from`. */
export function addLogs(s: SaveHandle, playerId: string, team: string, minutesDs: readonly number[], line: Line = BASE, from = 1, gameIdOf: (team: string, i: number) => string = gameId) {
  addPerson(s, playerId);
  const insert = s.sqlite.prepare(LOG_SQL);
  minutesDs.forEach((ds, k) => {
    const l = ds > 0 ? line : { ...BASE, pts: 0, fgm: 0, fga: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, ptsAgainst: 0, oppPoss: 0 };
    const gs = l.pts + 0.4 * l.fgm - 0.7 * l.fga - 0.4 * (l.fta - l.ftm) + 0.7 * l.orb + 0.3 * l.drb + l.stl + 0.7 * l.ast + 0.7 * l.blk - 0.4 * l.pf - l.tov;
    insert.run(gameIdOf(team, from + k), playerId, S, team, opponent(team), ds > 0 ? 1 : 0, ds > 0 ? 'STARTER' : 'DNP_CD', ds, ds > 0 ? null : "Coach's decision",
      l.pts, l.fgm, l.fga, l.ftm, l.fta, l.orb, l.drb, l.ast, l.stl, l.blk, l.tov, l.pf, l.oppPoss, l.oppPoss, l.pts * 5, l.ptsAgainst, gs);
  });
}
export const full = (n: number) => Array<number>(n).fill(FULL);
export const counts = (s: SaveHandle, sql: string) => (s.sqlite.prepare(sql).get() as { n: number }).n;
export const awardRows = (s: SaveHandle) => ({
  runs: counts(s, 'SELECT COUNT(*) n FROM season_award_run'),
  accolades: counts(s, 'SELECT COUNT(*) n FROM player_accolade'),
  coverage: counts(s, "SELECT COUNT(*) n FROM cba_evidence WHERE kind='AWARD_HISTORY_COVERAGE' AND source_kind='SIMULATION'"),
  participation: counts(s, "SELECT COUNT(*) n FROM cba_evidence WHERE kind='AWARD_PARTICIPATION'"),
});
