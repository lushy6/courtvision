import { describe, expect, it } from 'vitest';
import { buildLeagueCalendar } from './calendar.js';
import { rosterLimitsOn } from './roster.js';

const cal = buildLeagueCalendar(2026);
describe('date-aware roster limits (CBA Article XXIX)', () => {
  it('opens 21 total slots after the team season, including before July 1', () => {
    expect(rosterLimitsOn(cal, '2027-06-30')).toEqual({ standardMax: 21, totalMax: 21, twoWayMax: 3 });
    expect(rosterLimitsOn(buildLeagueCalendar(2027), '2027-07-01')).toEqual({ standardMax: 21, totalMax: 21, twoWayMax: 3 });
    expect(rosterLimitsOn(cal, '2027-04-20', { teamSeasonEnd: cal.keyDates.regularSeasonEnd })).toMatchObject({ standardMax: 21, totalMax: 21 });
  });
  it('requires 15 standard players from opening day through the team last game, with separate two-way slots', () => {
    expect(rosterLimitsOn(cal, cal.keyDates.regularSeasonStart)).toEqual({ standardMax: 15, totalMax: 18, twoWayMax: 3 });
    expect(rosterLimitsOn(cal, cal.keyDates.finalsEnd)).toMatchObject({ standardMax: 15 });
    expect(rosterLimitsOn(cal, '2026-10-01')).toMatchObject({ standardMax: 21, totalMax: 21 });
    expect(() => rosterLimitsOn(cal, '2027-04-20', { teamSeasonEnd: '2027-01-01' })).toThrow(RangeError);
  });
});
