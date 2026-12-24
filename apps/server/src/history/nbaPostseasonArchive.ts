import { ROUND_LABEL, type PlayoffRound } from '../season/postseason.js';

type Series = [round: PlayoffRound, conference: 'EAST' | 'WEST' | null,
  highTeam: string, highSeed: number, lowTeam: string, lowSeed: number, highWins: number, lowWins: number];
const seriesBySeason: Partial<Record<number, Series[]>> = {};

export function nbaPostseasonBracket(season: number, teamName: (teamId: string) => string) {
  return (seriesBySeason[season] ?? []).map(([round, conference, highTeamId, highSeed, lowTeamId, lowSeed, highWins, lowWins]) => ({
    id: `nba-${season + 1}:${round}:${highTeamId}:${lowTeamId}`, round: ROUND_LABEL[round], conference,
    highTeam: teamName(highTeamId), lowTeam: teamName(lowTeamId), highTeamId, lowTeamId,
    highSeed, lowSeed, highWins, lowWins, winner: teamName(highWins > lowWins ? highTeamId : lowTeamId),
  }));
}

type Ballot = readonly [playerId: string, name: string, score: number];
const ballotsBySeason: Partial<Record<number, Partial<Record<'MVP' | 'DPOY', Ballot[]>>>> = {};

export function nbaSeasonVoting(season: number) {
  return Object.entries(ballotsBySeason[season] ?? {}).map(([award, finishers]) => ({
    award, model: 'NBA_PUBLISHED_TOTALS', label: 'Voting results', source: '',
    finishers: finishers.map(([playerId, name, score]) => ({ playerId, name, rank: 1 + finishers.filter(([, , points]) => points > score).length, score })),
  }));
}
