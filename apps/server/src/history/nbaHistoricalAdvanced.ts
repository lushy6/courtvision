import { computeOliverRatings, computeWinShares, type BoxCountingStats } from '../stats/advancedMetrics.js';
import { computeTeamBpm, type BpmPlayerInput } from '../stats/bpm.js';
import type { LeagueStatsRowDto } from '../stats/leagueStats.js';

type HistoricalPlayer = Omit<BoxCountingStats, 'orb' | 'drb' | 'pf'> & Partial<Pick<BoxCountingStats, 'orb' | 'drb' | 'pf'>> & {
  name: string;
  teamId: string;
  gp: number;
  minutes: number;
};
interface HistoricalSeason {
  season: number;
  players: readonly HistoricalPlayer[];
  teams: readonly { teamId: string; wins: number; losses: number; oppg: number }[];
}
type AdvancedRow = Readonly<Pick<LeagueStatsRowDto, 'ortg' | 'drtg' | 'obpm' | 'dbpm' | 'bpm' | 'ws' | 'ws48' | 'vorp'>>;

const emptyRow: AdvancedRow = Object.freeze({
  ortg: null, drtg: null, obpm: null, dbpm: null, bpm: null, ws: null, ws48: null, vorp: null,
});
const emptyBox: BoxCountingStats = {
  pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
  orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0,
};
const boxKeys = Object.keys(emptyBox) as (keyof BoxCountingStats)[];
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const estimates = new Map<number, { season: HistoricalSeason; rows: readonly AdvancedRow[] }>();

export function estimateNbaHistoricalAdvanced(season: HistoricalSeason): readonly AdvancedRow[] {
  const cached = estimates.get(season.season);
  if (cached?.season === season) return cached.rows;

  const playersByTeam = new Map<string, { index: number; gp: number; input: BpmPlayerInput }[]>();
  const players = season.players.map((player, index) => ({ player, index }));
  players.sort((a, b) => compare(a.player.teamId, b.player.teamId) || compare(a.player.name, b.player.name));
  for (const { player, index } of players) {
    const input = {
      ...player, playerId: String(index),
      orb: player.orb ?? 0, drb: player.drb ?? 0, pf: player.pf ?? 0,
    };
    const teamPlayers = playersByTeam.get(player.teamId) ?? [];
    teamPlayers.push({ index, gp: player.gp, input });
    playersByTeam.set(player.teamId, teamPlayers);
  }

  const leagueBox = { ...emptyBox };
  let leaguePossessions = 0;
  let leagueGames = 0;
  const teams = [...season.teams].sort((a, b) => compare(a.teamId, b.teamId)).map(team => {
    const teamPlayers = playersByTeam.get(team.teamId) ?? [];
    const box = { ...emptyBox };
    let minutes = 0;
    for (const { input } of teamPlayers) {
      minutes += input.minutes;
      for (const key of boxKeys) box[key] += input[key];
    }
    const games = team.wins + team.losses;
    const possessions = box.fga + 0.44 * box.fta - box.orb + box.tov;
    leagueGames += games;
    leaguePossessions += possessions;
    for (const key of boxKeys) leagueBox[key] += box[key];
    return { team, teamPlayers, box, minutes, games, possessions };
  });

  const rows = season.players.map(() => emptyRow);
  const leaguePpg = leagueBox.pts / leagueGames;
  const leaguePace = leaguePossessions / leagueGames;
  const league = { pts: leagueBox.pts, poss: leaguePossessions, fga: leagueBox.fga, fta: leagueBox.fta };
  for (const { team, teamPlayers, box, minutes, games, possessions } of teams) {
    if (games <= 0 || possessions <= 0 || minutes <= 0) continue;

    const opp = { ...emptyBox };
    const oppScale = possessions / leaguePossessions;
    for (const key of boxKeys) opp[key] = leagueBox[key] * oppScale;
    opp.pts = team.oppg * games;

    const active = teamPlayers.filter(({ gp, input }) => gp > 0 && input.minutes > 0);
    const bpm = computeTeamBpm(active.map(({ input }) => input), {
      ...box, teamId: team.teamId, games, minutes, possessions,
      trb: box.orb + box.drb, oppPts: opp.pts, oppPoss: possessions,
    }, league);

    for (const [i, { index, input }] of active.entries()) {
      const { ortg, drtg, pointsProduced, individualPossessions } =
        computeOliverRatings(input, box, opp, input.minutes, minutes, possessions, possessions);
      const { ws, ws48 } = computeWinShares(
        pointsProduced, individualPossessions, drtg, input.minutes, minutes, possessions,
        leaguePpg, leaguePace, possessions / games, leagueBox.pts / leaguePossessions,
      );
      const { obpm, dbpm, bpm: playerBpm, vorp } = bpm[i]!;
      rows[index] = Object.freeze({ ortg, drtg, obpm, dbpm, bpm: playerBpm, ws, ws48, vorp });
    }
  }
  Object.freeze(rows);
  estimates.set(season.season, { season, rows });
  return rows;
}
