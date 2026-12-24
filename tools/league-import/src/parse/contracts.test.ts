import { describe, expect, it } from 'vitest';
import { interpretNotes, parseContractsPage, parseLongDate } from './contracts.js';

// Synthetic page with the structure of a Basketball-Reference contracts page (fictional players).
const td = (stat: string, text = '', cls = '') => `<td class="right ${cls}${text ? '' : ' iz'}" data-stat="${stat}" >${text}</td>`;
const row = (id: string, name: string, age: number, cells: string) =>
  `<tr ><th scope="row" class="left " data-stat="player" csk="${id}" ><a href='/players/${id[0]}/${id}.html'>${name}</a></th><td class="center " data-stat="age_today" >${age}</td>${cells}<td class="right " data-stat="remain_gtd" >$1</td></tr>`;
const note = (id: string, name: string, items: string[]) =>
  `<tr ><th scope="row" class="left " data-stat="player" ><a href='/players/${id[0]}/${id}.html'>${name}</a></th><td class="left " data-stat="notes" ><ul class='bullets'>${items.map((i) => `<li>${i}</li>`).join(' ')}</ul> </td></tr>`;

const PAGE = `<html><body>
<table class="sortable stats_table" id="contracts"><thead><tr>
<th data-stat="player">Player</th><th data-stat="age_today">Age</th>
<th data-stat="y1" >2026-27</th><th data-stat="y2" >2027-28</th><th data-stat="y3" >2028-29</th>
<th data-stat="remain_gtd">Guaranteed</th></tr></thead><tbody>
${row('starst01', 'Sam Star', 27, td('y1', '$40,000,000') + td('y2', '$43,200,000') + td('y3', '$46,400,000', 'salary-pl'))}
${row('rookiro01', 'Rory Rookie', 20, td('y1', '$5,000,000') + td('y2', '$5,200,000', 'salary-tm') + td('y3'))}
${row('benchbe01', 'Ben Bench', 29, td('y1', '$3,000,000') + td('y2', '<em>$3,100,000</em>') + td('y3'))}
${row('vetve01', 'Vic Veteran', 37, td('y1', '$2,449,421') + td('y2') + td('y3'))}
${row('twowatw01', 'Tia Twoway', 22, td('y1') + td('y2') + td('y3'))}
${row('cutcu01', 'Cal Cut', 30, td('y1', '$1,500,000') + td('y2') + td('y3'))}
</tbody><tfoot><tr ><th data-stat="player" >Team Totals</th><td data-stat="age_today"></td>
<td data-stat="y1" >$51,949,421</td><td data-stat="y2" >$51,500,000</td><td data-stat="y3" >$46,400,000</td></tr></tfoot></table>
<div id="all_payroll-notes"><!--
<table class="suppress_all sortable stats_table" id="payroll-notes"><tr class="thead"><th data-stat="player">Player</th></tr>
${note('starst01', 'Sam Star', ['Traded from AAA to BBB July 6, 2026.', '2028-29 is a player option.', 'Signed 3-yr/$129.6M contract July 6, 2025.'])}
${note('rookiro01', 'Rory Rookie', ['2027-28 is a team option.', 'Signed rookie scale contract on July 1, 2026.'])}
${note('benchbe01', 'Ben Bench', ['Signed 2-yr/$6.1M contract July 8, 2026 /2027-28 is not guaranteed.'])}
${note('vetve01', 'Vic Veteran', ['Signed 1-yr minimum contract July 6, 2026.'])}
${note('twowatw01', 'Tia Twoway', ['Signed two-way contract July 1, 2026.'])}
${note('cutcu01', 'Cal Cut', ['Waived October 15, 2026.', 'Signed 2-yr contract July 10, 2025.'])}
</table>
--></div></body></html>`;

describe('parseLongDate', () => {
  it('converts long dates to ISO', () => {
    expect(parseLongDate('Signed July 6, 2026.')).toBe('2026-07-06');
    expect(parseLongDate('no date')).toBeUndefined();
  });
});

describe('interpretNotes', () => {
  it('reads option lists, guarantees, trades and the latest signing', () => {
    const f = interpretNotes([
      'Signed extension October 16, 2026.',
      '2028-29 and 2029-30 are team options.',
      '2026-27 is partially guaranteed.',
      'Traded from PHO to CHO July 6, 2026.',
      'Signed 4-yr/$30M rookie scale extension October 10, 2023.',
    ]);
    expect([...f.options]).toEqual([
      [2028, 'TEAM'],
      [2029, 'TEAM'],
    ]);
    expect(f.guarantees.get(2026)).toBe('PARTIAL');
    expect(f.trades).toEqual([{ from: 'PHO', to: 'CHO', date: '2026-07-06' }]);
    expect(f.signed).toEqual({ extension: true, date: '2026-10-16' });
  });

  it('a claim supersedes the earlier waiver', () => {
    const f = interpretNotes(['Claimed by UTA October 17, 2026.', 'Waived by NYK October 15, 2026.', 'Signed Exhibit 10 contract September 30, 2026.']);
    expect(f.waivedDate).toBeUndefined();
    expect(f.kind).toBe('EXHIBIT_10');
  });
});

describe('parseContractsPage', () => {
  const page = parseContractsPage(PAGE);
  const byId = Object.fromEntries(page.rows.map((r) => [r.bbrefId, r]));

  it('reads seasons, rows and totals', () => {
    expect(page.seasons).toEqual([2026, 2027, 2028]);
    expect(page.rows).toHaveLength(6);
    expect(page.totals[2026]).toBe(51_949_421);
    const sum = page.rows.reduce((a, r) => a + (r.years.find((y) => y.season === 2026)?.amount ?? 0), 0);
    expect(sum).toBe(page.totals[2026]);
  });

  it('options from cell classes', () => {
    expect(byId.starst01!.years.map((y) => y.option)).toEqual(['NONE', 'NONE', 'PLAYER']);
    expect(byId.rookiro01!.years.map((y) => y.option)).toEqual(['NONE', 'TEAM']);
    expect(byId.rookiro01!.kind).toBe('ROOKIE_SCALE');
  });

  it('italics and notes mark non-guaranteed seasons', () => {
    expect(byId.benchbe01!.years.map((y) => y.guarantee)).toEqual(['FULL', 'NONE']);
    expect(byId.benchbe01!.signed).toEqual({ extension: false, date: '2026-07-08', years: 2, total: 6_100_000 });
  });

  it('contract kinds: minimum, two-way (no salary cells), waived', () => {
    expect(byId.vetve01!.kind).toBe('MINIMUM');
    expect(byId.twowatw01!.kind).toBe('TWO_WAY');
    expect(byId.twowatw01!.years).toEqual([]);
    expect(byId.cutcu01!.kind).toBe('WAIVED');
    expect(byId.cutcu01!.waivedDate).toBe('2026-10-15');
  });

  it('trades and ages', () => {
    expect(byId.starst01!.trades).toEqual([{ from: 'AAA', to: 'BBB', date: '2026-07-06' }]);
    expect(byId.starst01!.age).toBe(27);
  });
});
