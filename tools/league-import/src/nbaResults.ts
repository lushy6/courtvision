import { TEAMS } from './teams.js';
import type { RealBoxPlayer, RealResult } from './results.js';

interface NbaTeam {
  teamTricode: string;
  score: number;
  periods: { period: number; score: number }[];
  players?: NbaPlayer[];
}
interface NbaGame {
  gameId: string;
  gameStatus: number;
  period: number;
  isNeutral?: boolean;
  homeTeam: NbaTeam;
  awayTeam: NbaTeam;
}
interface NbaPlayer {
  personId: number;
  firstName: string;
  familyName: string;
  position: string;
  comment: string;
  statistics: Record<string, number | string>;
}
const teams = new Set(TEAMS.map(team => team.id));

export function nbaPageProps<T>(html: string): T {
  const payload = /<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1];
  if (!payload) throw new Error('League.com page is missing its game data');
  return JSON.parse(payload).props.pageProps as T;
}

function lineScore(team: NbaTeam, periods: number): number[] {
  const scores = [...team.periods].sort((a, b) => a.period - b.period);
  if (scores.length !== periods || scores.some((row, i) => row.period !== i + 1 || !Number.isInteger(row.score) || row.score < 0)
    || scores.reduce((total, row) => total + row.score, 0) !== team.score) throw new Error(`Invalid League line score for ${team.teamTricode}`);
  return scores.map(row => row.score);
}

export function parseNbaResults(html: string, date: string, season: number): RealResult[] {
  const data = nbaPageProps<{ selectedDate: string; gameCardFeed: { modules: { cards?: { cardData?: NbaGame & { seasonYear: string } }[] }[] } }>(html);
  if (data.selectedDate !== date) throw new Error(`League.com scoreboard returned ${data.selectedDate}, expected ${date}`);
  const prefix = `002${String(season).slice(-2)}`;
  const games = data.gameCardFeed.modules.flatMap(module => module.cards ?? []).flatMap(card => card.cardData ? [card.cardData] : []);
  return games.filter(game => game.gameStatus === 3 && game.gameId?.startsWith(prefix)).map(game => {
    const { homeTeam: home, awayTeam: away, period } = game;
    if (!new RegExp(`^${prefix}\\d{5}$`).test(game.gameId) || game.seasonYear !== `${season}-${String(season + 1).slice(-2)}`
      || !teams.has(home.teamTricode) || !teams.has(away.teamTricode) || home.teamTricode === away.teamTricode
      || !Number.isInteger(period) || period < 4 || period > 20 || home.score <= 0 || away.score <= 0 || home.score === away.score) {
      throw new Error(`Invalid final League game ${game.gameId} on ${date}`);
    }
    return { date, homeTeamId: home.teamTricode, awayTeamId: away.teamTricode, homeScore: home.score, awayScore: away.score,
      periods: period, boxScoreUrl: `https://www.nba.com/game/${game.gameId}/box-score`, neutralSite: game.isNeutral === true,
      lineScore: { home: lineScore(home, period), away: lineScore(away, period) } };
  });
}

const stats = {
  pts: 'points', fgm: 'fieldGoalsMade', fga: 'fieldGoalsAttempted', fg3m: 'threePointersMade', fg3a: 'threePointersAttempted',
  ftm: 'freeThrowsMade', fta: 'freeThrowsAttempted', orb: 'reboundsOffensive', drb: 'reboundsDefensive', ast: 'assists',
  stl: 'steals', blk: 'blocks', tov: 'turnovers', pf: 'foulsPersonal', plusMinus: 'plusMinusPoints',
} as const;

function boxSide(team: NbaTeam): RealBoxPlayer[] {
  if (!team.players?.length) throw new Error(`League box score has no players for ${team.teamTricode}`);
  const rows = team.players.map(player => {
    const { statistics } = player;
    const name = `${player.firstName} ${player.familyName}`.trim();
    if (!Number.isInteger(player.personId) || player.personId <= 0 || !name || typeof statistics?.minutes !== 'string') {
      throw new Error(`Missing League player identity or minutes for ${team.teamTricode}`);
    }
    const displayTime = /^(\d{1,3}):([0-5]\d|60)$/.exec(statistics.minutes);
    const liveTime = /^PT(?:(\d{1,3})M)?(?:(\d{1,2}(?:\.\d+)?)S)?$/.exec(statistics.minutes);
    const duration = displayTime ?? (liveTime && (liveTime[1] || liveTime[2]) ? liveTime : null);
    const played = statistics.minutes === '' ? 0 : duration ? (Number(duration[1] ?? 0) + Number(duration[2] ?? 0) / 60) : NaN;
    // The League's display formatter occasionally rounds 59.x seconds to 60 without carrying the minute.
    if (!Number.isFinite(played) || played < 0) {
      throw new Error(`Invalid League box-score minutes ${JSON.stringify(statistics.minutes)} for ${name}`);
    }
    const counts = Object.fromEntries(Object.entries(stats).map(([key, stat]) => {
      const value = statistics[stat];
      if (typeof value !== 'number' || !Number.isInteger(value) || (key !== 'plusMinus' && value < 0)) throw new Error(`Invalid ${stat} for ${name}`);
      return [key, value];
    })) as Pick<RealBoxPlayer, keyof typeof stats>;
    return { ...counts, playerId: `nba:${player.personId}`, name, started: Boolean(player.position), minutes: played, dnp: player.comment || null };
  });
  if (new Set(rows.map(row => row.playerId)).size !== rows.length || rows.reduce((sum, row) => sum + row.pts, 0) !== team.score) {
    throw new Error(`League player box score does not reconcile for ${team.teamTricode}`);
  }
  return rows;
}

export function parseNbaBoxScore(html: string, result: RealResult): NonNullable<RealResult['boxScore']> {
  const { game } = nbaPageProps<{ game: NbaGame }>(html);
  if (game.gameStatus !== 3 || game.period !== result.periods || !result.boxScoreUrl.endsWith(`/${game.gameId}/box-score`)
    || game.homeTeam.teamTricode !== result.homeTeamId || game.awayTeam.teamTricode !== result.awayTeamId
    || game.homeTeam.score !== result.homeScore || game.awayTeam.score !== result.awayScore) throw new Error(`League box score does not match ${result.boxScoreUrl}`);
  return { home: boxSide(game.homeTeam), away: boxSide(game.awayTeam) };
}
