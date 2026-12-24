import { describe, expect, it } from 'vitest';
import { buildScheduleFile, gamesSha256, parseSchedulePage } from './schedule.js';

const row = (csk: string, away: string, home: string, remarks = '', arena = 'Arena') =>
  `<tr ><th scope="row" data-stat="date_game" csk="${csk}" ><a>Tue</a></th><td data-stat="game_start_time" >7:00p</td>` +
  `<td data-stat="visitor_team_name" ><a href="/teams/${away}/2027.html">A</a></td><td data-stat="visitor_pts" ></td>` +
  `<td data-stat="home_team_name" ><a href="/teams/${home}/2027.html">H</a></td><td data-stat="home_pts" ></td>` +
  `<td data-stat="arena_name" >${arena}</td><td data-stat="game_remarks" >${remarks}</td></tr>`;
const page = (...rows: string[]) => `<table id="schedule"><thead><tr><th>Date</th></tr></thead><tbody>${rows.join('')}<tr class="thead"><th>Date</th></tr></tbody></table>`;

describe('official schedule parser', () => {
  it('maps BBRef franchise codes to League ids, keeps League Cup nights and skips separator rows', () => {
    const games = parseSchedulePage(page(row('202611140BRK', 'CHO', 'BRK', 'League Cup', 'Barclays Center'), row('202611150PHO', 'LAL', 'PHO')));
    expect(games).toEqual([
      { date: '2026-11-14', homeTeamId: 'BKN', awayTeamId: 'CHA', cup: true, arena: 'Barclays Center' },
      { date: '2026-11-15', homeTeamId: 'PHX', awayTeamId: 'LAL', cup: false, arena: 'Arena' },
    ]);
  });

  it('throws on an unknown team instead of guessing', () => {
    expect(() => parseSchedulePage(page(row('202611140XYZ', 'XYZ', 'BOS')))).toThrow(/Unknown schedule team/);
  });

  it('sorts by date, checksums the games and rejects duplicates', () => {
    const p2 = { url: 'u2', html: page(row('202611160BOS', 'NYK', 'BOS')) };
    const p1 = { url: 'u1', html: page(row('202611150MIA', 'ORL', 'MIA')) };
    const f = buildScheduleFile(2026, [p2, p1], '2026-11-15T00:00:00Z');
    expect(f.games.map((g) => g.date)).toEqual(['2026-11-15', '2026-11-16']);
    expect(f.gamesSha256).toBe(gamesSha256(f.games));
    expect(() => buildScheduleFile(2026, [p1, p1], 'x')).toThrow(/Duplicate schedule row/);
  });
});
