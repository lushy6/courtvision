import { isValidIsoDate, type IsoDate } from '@nba/core';
import { phaseAt, type LeagueCalendar } from './calendar.js';

/** CBA Article XXIX §§1–3, printed pp.429–430: https://nbpa.com/cba.
 * Offseason 21 is an aggregate limit INCLUDING two-way players. During the
 * team's season, 15 standard contracts and up to 3 two-ways are separate limits.
 * Supply an eliminated team's actual last game; absent that evidence, retain
 * the season limit through the calendar's latest Finals date.
 * Explicit hardship roster relief is outside this helper.
 */
export function rosterLimitsOn(cal: LeagueCalendar, date: IsoDate, opts: { teamSeasonEnd?: IsoDate } = {}) {
  phaseAt(cal, date); // Validate the date against this cap-year calendar.
  const end = opts.teamSeasonEnd ?? cal.keyDates.finalsEnd;
  if (!isValidIsoDate(end) || end < cal.keyDates.regularSeasonEnd || end > cal.keyDates.capYearEnd) throw new RangeError('Invalid team season end');
  const offseason = date < cal.keyDates.regularSeasonStart || date > end;
  return { standardMax: offseason ? 21 : 15, totalMax: offseason ? 21 : 18, twoWayMax: 3 };
}
