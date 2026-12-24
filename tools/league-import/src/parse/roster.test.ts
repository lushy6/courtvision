import { describe, expect, it } from 'vitest';
import { expandPositions, parseInjuries, parseRoster } from './roster.js';

const PAGE = `<table id="roster"><tbody>
<tr><th data-stat="number" >7</th><td data-stat="player" csk="Wing,Will" ><a href='/players/w/wingwi01.html'>Will Wing</a></td><td data-stat="pos" csk="3" >F-G</td><td data-stat="height" csk="79.0" >6-7</td><td data-stat="weight" >215</td><td data-stat="birth_date" csk="20010214" >February 14, 2001</td><td data-stat="flag" ><span class="f-i f-fr"></span> fr</td><td data-stat="years_experience" csk="4" >4</td><td data-stat="college" ><a>State</a></td></tr>
<tr><th data-stat="number" ></th><td data-stat="player" ><a href='/players/n/newbne01.html'>Ned Newbie</a></td><td data-stat="pos" >C</td><td data-stat="height" csk="84.0" >7-0</td><td data-stat="weight" >250</td><td data-stat="birth_date" csk="20070601" >June 1, 2007</td><td data-stat="flag" ></td><td data-stat="years_experience" >R</td><td data-stat="college" ></td></tr>
</tbody></table>
<div><!--<table id="injuries"><tbody>
<tr><th data-append-csv="wingwi01" data-stat="player" ><a href="/players/w/wingwi01.html">Will Wing</a></th><td data-stat="team_name" >X</td><td data-stat="date_update" >Sun, Oct 18, 2026</td><td data-stat="note" >Out (Knee) - Wing will miss 4-6 weeks.</td></tr>
</tbody></table>--></div>`;

describe('roster', () => {
  it('expands combo positions', () => {
    expect(expandPositions('G')).toEqual(['PG', 'SG']);
    expect(expandPositions('F-C')).toEqual(['SF', 'PF', 'C']);
    expect(expandPositions('F-G')).toEqual(['SF', 'PF', 'PG', 'SG']);
  });

  it('parses bio rows; rookies have 0 years of experience', () => {
    const [w, n] = parseRoster(PAGE);
    expect(w).toEqual({
      bbrefId: 'wingwi01',
      name: 'Will Wing',
      jersey: '7',
      posLabel: 'F-G',
      positions: ['SF', 'PF', 'PG', 'SG'],
      heightIn: 79,
      weightLb: 215,
      birthDate: '2001-02-14',
      country: 'FR',
      yearsExperience: 4,
      college: 'State',
    });
    expect(n!.yearsExperience).toBe(0);
    expect(n!.jersey).toBeUndefined();
  });

  it('parses the commented injuries table', () => {
    expect(parseInjuries(PAGE)).toEqual([
      { bbrefId: 'wingwi01', updated: 'Sun, Oct 18, 2026', status: 'Out', reason: 'Knee', note: 'Out (Knee) - Wing will miss 4-6 weeks.' },
    ]);
  });
});
