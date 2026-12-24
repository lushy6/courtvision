import { describe, expect, it } from 'vitest';
import { parseHistoricalTeamStats, parseStatsTable } from './stats.js';

const row = (rank: string, id: string, name: string, team: string, g: number, pct: string) =>
  `<tr><th data-stat="ranker">${rank}</th><td data-stat="name_display" data-append-csv="${id}"><a href="/players/x/${id}.html">${name}</a></td><td data-stat="age">25</td><td data-stat="team_name_abbr">${team}</td><td data-stat="pos">SG</td><td data-stat="games">${g}</td><td data-stat="fg_pct">${pct}</td><td data-stat="fg3_pct"></td><td data-stat="awards">AS</td></tr>`;

const PAGE = `<table id="per_game_stats"><tbody>
${row('1', 'alpha01', 'Al Alpha', 'BOS', 70, '.512')}
${row('2', 'mover01', 'Mo Mover', '2TM', 60, '.450')}
${row('', 'mover01', 'Mo Mover', 'LAL', 25, '.400')}
${row('', 'mover01', 'Mo Mover', 'MIA', 35, '.490')}
<tr class="thead"><th data-stat="ranker">Rk</th></tr>
<tr><td data-stat="name_display">League Average</td><td data-stat="games">50</td></tr>
</tbody></table>`;

it('reads historical team records and scoring with canonical team IDs', () => {
  const page = `<!--<table id="confs_standings_E"><tbody><tr>
    <th data-stat="team_name"><a href="/teams/BRK/2025.html">Brooklyn Ironworks</a></th>
    <td data-stat="wins">26</td><td data-stat="losses">56</td>
    <td data-stat="pts_per_g">105.1</td><td data-stat="opp_pts_per_g">112.2</td>
  </tr></tbody></table>-->`;
  expect(parseHistoricalTeamStats(page)).toEqual([{ teamId: 'BKN', wins: 26, losses: 56, ppg: 105.1, oppg: 112.2 }]);
  expect(parseHistoricalTeamStats(page.replace('>56<', '>50<'))).toEqual([]);
});

describe('parseStatsTable', () => {
  const lines = parseStatsTable(PAGE);

  it('one line per player; header repeats and league average skipped', () => {
    expect([...lines.keys()]).toEqual(['alpha01', 'mover01']);
  });

  it('numeric stats, blanks omitted', () => {
    expect(lines.get('alpha01')!.stats).toEqual({ games: 70, fg_pct: 0.512 });
    expect(lines.get('alpha01')).toMatchObject({ team: 'BOS', teams: ['BOS'], pos: 'SG', age: 25, awards: 'AS' });
  });

  it('multi-team players keep the combined line and list their teams', () => {
    const m = lines.get('mover01')!;
    expect(m.stats.games).toBe(60);
    expect(m.teams).toEqual(['LAL', 'MIA']);
    expect(m.team).toBe('MIA');
  });
});
