import { describe, expect, it } from 'vitest';
import { buildResultsFile } from './results.js';
import { parseNbaBoxScore, parseNbaResults } from './nbaResults.js';

const row = (date: string, away: string, home: string, a = '', h = '', ot = '') => `<tr><th data-stat="date_game" csk="${date.replaceAll('-', '')}0BOS"></th><td data-stat="visitor_team_name"><a href="/teams/${away}/2027.html">Away</a></td><td data-stat="home_team_name"><a href="/teams/${home}/2027.html">Home</a></td><td data-stat="visitor_pts">${a}</td><td data-stat="home_pts">${h}</td><td data-stat="overtimes">${ot}</td><td data-stat="box_score_text"><a href="/boxscores/${date.replaceAll('-', '')}0BOS.html">Box Score</a></td></tr>`;
const file = (...rows: string[]) => [{ url: 'https://www.basketball-reference.com/leagues/NBA_2027_games-november.html', html: `<table id="schedule"><tbody>${rows.join('')}</tbody></table>` }];
describe('real results import', () => {
  it('parses official finals and attaches box scores only when game and player totals reconcile', () => {
    const side = (teamTricode: string, score: number, personId: number) => ({ teamTricode, score,
      periods: [1, 2, 3, 4].map(period => ({ period, score: period === 4 ? score : 0 })),
      players: [{ personId, firstName: 'Test', familyName: teamTricode, position: 'G', comment: '', statistics: {
        minutes: '47:60', points: score, fieldGoalsMade: 1, fieldGoalsAttempted: 2, threePointersMade: 0,
        threePointersAttempted: 0, freeThrowsMade: 0, freeThrowsAttempted: 0, reboundsOffensive: 0,
        reboundsDefensive: 0, assists: 0, steals: 0, blocks: 0, turnovers: 0, foulsPersonal: 0, plusMinusPoints: 0,
      } }],
    });
    const game = { gameId: '0022600001', gameStatus: 3, seasonYear: '2026-27', period: 4, homeTeam: side('BOS', 102, 1), awayTeam: side('NYK', 101, 2) };
    const page = (pageProps: unknown) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script>`;
    const [result] = parseNbaResults(page({ selectedDate: '2026-12-20', gameCardFeed: { modules: [{ cards: [
      { cardData: game }, { cardData: { ...game, gameId: '0022600002', gameStatus: 2 } }, { cardData: { ...game, gameId: '0062600003' } },
    ] }] } }), '2026-12-20', 2026);
    expect(result).toMatchObject({ periods: 4, homeScore: 102, awayScore: 101, lineScore: { home: [0, 0, 0, 102], away: [0, 0, 0, 101] } });
    expect(parseNbaBoxScore(page({ game }), result!).home[0]).toMatchObject({ playerId: 'nba:1', name: 'Test BOS', minutes: 48 });
    expect(() => parseNbaBoxScore(page({ game: { ...game, gameStatus: 2 } }), result!)).toThrow(/does not match/);
  });
  it('includes completed games through the inclusive cutoff, with OT; excludes unplayed/future games', () => {
    const f = buildResultsFile(2026, '2026-11-15', file(row('2026-11-14', 'NYK', 'BOS', '100', '110'), row('2026-11-15', 'LAL', 'PHO', '120', '125', '2OT'), row('2026-11-15', 'MIA', 'ORL'), row('2026-11-16', 'DET', 'CHI', '100', '101')), '2026-11-15T23:00:00Z');
    expect(f.games).toHaveLength(2);
    expect(f.games[1]).toMatchObject({ homeTeamId: 'PHX', awayScore: 120, homeScore: 125, periods: 6 });
    expect(f.source.urls).toHaveLength(1);
  });
  it('refuses partial scores, ties, invalid dates and duplicate results', () => {
    expect(() => buildResultsFile(2026, '2026-11-15', file(row('2026-11-14', 'NYK', 'BOS', '100')), 'x')).toThrow();
    expect(() => buildResultsFile(2026, '2026-11-15', file(row('2026-11-14', 'NYK', 'BOS', '100', '100')), 'x')).toThrow();
    expect(() => buildResultsFile(2026, '2026-11-31', [], 'x')).toThrow();
    const r = row('2026-11-14', 'NYK', 'BOS', '100', '101');
    expect(() => buildResultsFile(2026, '2026-11-15', file(r, r), 'x')).toThrow(/Duplicate/);
  });
});
