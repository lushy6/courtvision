import { addDays, dayOfWeek, diffDays } from '@nba/core';
import { describe, expect, it } from 'vitest';
import {
  CALENDAR_PHASES,
  buildLeagueCalendar,
  isActionAllowed,
  keyDatesOn,
  phaseAt,
  phaseInfo,
  subEventsAt,
  tradeCalendarFlags,
} from './calendar.js';

const cal26 = buildLeagueCalendar(2026);

describe('generated key dates match recent real seasons', () => {
  it('opener is the Tuesday on/after Oct 20', () => {
    expect(buildLeagueCalendar(2023).keyDates.regularSeasonStart).toBe('2023-10-24');
    expect(buildLeagueCalendar(2024).keyDates.regularSeasonStart).toBe('2024-10-22');
    expect(buildLeagueCalendar(2025).keyDates.regularSeasonStart).toBe('2025-10-21');
    expect(cal26.keyDates.regularSeasonStart).toBe('2026-10-20');
  });

  it('trade deadline is the Thursday in Feb 4–10', () => {
    expect(buildLeagueCalendar(2023).keyDates.tradeDeadline).toBe('2024-02-08');
    expect(buildLeagueCalendar(2024).keyDates.tradeDeadline).toBe('2025-02-06');
    expect(buildLeagueCalendar(2025).keyDates.tradeDeadline).toBe('2026-02-05');
  });

  it('regular season ends on a Sunday in mid-April', () => {
    expect(buildLeagueCalendar(2023).keyDates.regularSeasonEnd).toBe('2024-04-14');
    expect(buildLeagueCalendar(2024).keyDates.regularSeasonEnd).toBe('2025-04-13');
    expect(buildLeagueCalendar(2025).keyDates.regularSeasonEnd).toBe('2026-04-12');
  });

  it('draft is a Wednesday/Thursday in late June', () => {
    const k = buildLeagueCalendar(2024).keyDates;
    expect(k.draftNight1).toBe('2025-06-25');
    expect(k.draftNight2).toBe('2025-06-26');
  });

  it('League Cup final is the Tuesday a week after knockout starts', () => {
    const k = buildLeagueCalendar(2025).keyDates;
    expect(k.cupKnockoutStart).toBe('2025-12-09');
    expect(k.cupFinal).toBe('2025-12-16');
  });

  it('fixed CBA dates', () => {
    const k = cal26.keyDates;
    expect(k.capYearStart).toBe('2026-07-01');
    expect(k.moratoriumEnd).toBe('2026-07-06');
    expect(k.stretchCutoff).toBe('2026-08-31');
    expect(k.faTradableDate).toBe('2026-12-15');
    expect(k.tenDayStart).toBe('2027-01-05');
    expect(k.waiveForGuarantee).toBe('2027-01-07');
    expect(k.guaranteeDate).toBe('2027-01-10');
    expect(k.dpeApplyDeadline).toBe('2027-01-15');
    expect(k.playoffWaiverDeadline).toBe('2027-03-01');
    expect(k.dpeExpiry).toBe('2027-03-10');
    expect(k.qoDeadline).toBe('2027-06-29');
    expect(k.faNegotiationOpen).toBe('2027-06-30');
    expect(k.capYearEnd).toBe('2027-06-30');
    expect(k.rookieExtensionDeadline).toBe(addDays(k.regularSeasonStart, -1));
  });

  it('weekday rules hold for future seasons', () => {
    for (let s = 2026; s <= 2126; s++) {
      const k = buildLeagueCalendar(s).keyDates;
      expect(dayOfWeek(k.regularSeasonStart)).toBe(2);
      expect(dayOfWeek(k.tradeDeadline)).toBe(4);
      expect(dayOfWeek(k.regularSeasonEnd)).toBe(0);
      expect(dayOfWeek(k.draftNight1)).toBe(3);
      // ~174-day regular season, enough for 82 games.
      const len = diffDays(k.regularSeasonStart, k.regularSeasonEnd);
      expect(len).toBeGreaterThanOrEqual(170);
      expect(len).toBeLessThanOrEqual(180);
    }
  });
});

describe('phase ranges', () => {
  it('cover the cap year contiguously, in canonical order', () => {
    for (let s = 2023; s <= 2126; s++) {
      const cal = buildLeagueCalendar(s);
      const r = cal.phaseRanges;
      expect(r[0]!.start).toBe(cal.keyDates.capYearStart);
      expect(r[r.length - 1]!.end).toBe(cal.keyDates.capYearEnd);
      for (let i = 1; i < r.length; i++) {
        expect(r[i]!.start).toBe(addDays(r[i - 1]!.end, 1));
        expect(CALENDAR_PHASES.indexOf(r[i]!.phase)).toBeGreaterThan(CALENDAR_PHASES.indexOf(r[i - 1]!.phase));
      }
    }
  });

  it('phaseAt resolves the boundaries', () => {
    const k = cal26.keyDates;
    expect(phaseAt(cal26, '2026-07-01')).toBe('MORATORIUM');
    expect(phaseAt(cal26, '2026-07-05')).toBe('MORATORIUM');
    expect(phaseAt(cal26, '2026-07-06')).toBe('FREE_AGENCY_OPEN');
    expect(phaseAt(cal26, '2026-08-15')).toBe('OFFSEASON_LATE');
    expect(phaseAt(cal26, addDays(k.regularSeasonStart, -1))).toBe('TRAINING_CAMP_PRESEASON');
    expect(phaseAt(cal26, k.regularSeasonStart)).toBe('REGULAR_SEASON_PRE_DEADLINE');
    expect(phaseAt(cal26, k.tradeDeadline)).toBe('REGULAR_SEASON_PRE_DEADLINE');
    expect(phaseAt(cal26, addDays(k.tradeDeadline, 1))).toBe('REGULAR_SEASON_POST_DEADLINE');
    expect(phaseAt(cal26, k.regularSeasonEnd)).toBe('REGULAR_SEASON_POST_DEADLINE');
    expect(phaseAt(cal26, addDays(k.regularSeasonEnd, 1))).toBe('PLAY_IN');
    expect(phaseAt(cal26, k.playoffsStart)).toBe('PLAYOFFS');
    expect(phaseAt(cal26, k.draftNight1)).toBe('DRAFT');
    expect(phaseAt(cal26, k.draftNight2)).toBe('DRAFT');
    expect(phaseAt(cal26, '2027-06-30')).toBe('PRE_FREE_AGENCY');
  });

  it('phaseAt rejects dates outside the cap year', () => {
    expect(() => phaseAt(cal26, '2026-06-30')).toThrow(RangeError);
    expect(() => phaseAt(cal26, '2027-07-01')).toThrow(RangeError);
  });

  it('actual Finals end (overrides) shifts the post-Finals window', () => {
    const cal = buildLeagueCalendar(2026, { finalsEnd: '2027-06-10' });
    expect(phaseAt(cal, '2027-06-10')).toBe('PLAYOFFS');
    expect(phaseAt(cal, '2027-06-11')).toBe('POST_FINALS_PRE_DRAFT');
  });

  it('an empty post-Finals window is dropped, not an error', () => {
    const k = cal26.keyDates;
    const cal = buildLeagueCalendar(2026, { finalsEnd: addDays(k.draftNight1, -1) });
    expect(cal.phaseRanges.some((r) => r.phase === 'POST_FINALS_PRE_DRAFT')).toBe(false);
  });

  it('rejects overrides that break chronology', () => {
    expect(() => buildLeagueCalendar(2026, { tradeDeadline: '2026-10-01' })).toThrow(/chronolog/i);
  });
});

describe('phase flags and actions', () => {
  const k = cal26.keyDates;

  it('trade window', () => {
    expect(phaseInfo('MORATORIUM').allowsTrades).toBe(false);
    expect(phaseInfo('FREE_AGENCY_OPEN').allowsTrades).toBe(true);
    expect(phaseInfo('REGULAR_SEASON_PRE_DEADLINE').allowsTrades).toBe(true);
    expect(phaseInfo('REGULAR_SEASON_POST_DEADLINE').allowsTrades).toBe(false);
    expect(phaseInfo('PLAYOFFS').allowsTrades).toBe(false);
    expect(phaseInfo('POST_FINALS_PRE_DRAFT').allowsTrades).toBe(true);
    expect(phaseInfo('DRAFT').allowsTrades).toBe(true);
  });

  it('roster limits: 21 from July 1 until the opener, 15 otherwise', () => {
    expect(phaseInfo('MORATORIUM').rosterMax).toBe(21);
    expect(phaseInfo('TRAINING_CAMP_PRESEASON').rosterMax).toBe(21);
    expect(phaseInfo('REGULAR_SEASON_PRE_DEADLINE').rosterMax).toBe(15);
    expect(phaseInfo('PRE_FREE_AGENCY').rosterMax).toBe(15);
  });

  it('tradeCalendarFlags feeds validateTrade', () => {
    expect(tradeCalendarFlags(cal26, '2026-07-03')).toEqual({ tradeWindowOpen: false, offseason: true });
    expect(tradeCalendarFlags(cal26, '2026-08-01')).toEqual({ tradeWindowOpen: true, offseason: true });
    expect(tradeCalendarFlags(cal26, '2026-12-01')).toEqual({ tradeWindowOpen: true, offseason: false });
    expect(tradeCalendarFlags(cal26, '2027-03-01')).toEqual({ tradeWindowOpen: false, offseason: false });
  });

  it('moratorium: only rookie-scale, minimum and two-way signings', () => {
    expect(isActionAllowed(cal26, 'SIGN_FREE_AGENT', '2026-07-02')).toBe(false);
    expect(isActionAllowed(cal26, 'SIGN_MINIMUM', '2026-07-02')).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_ROOKIE_SCALE', '2026-07-02')).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_TWO_WAY', '2026-07-02')).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_FREE_AGENT', '2026-07-06')).toBe(true);
  });

  it('ten-day contracts from Jan 5 through the regular season', () => {
    expect(isActionAllowed(cal26, 'SIGN_TEN_DAY', '2027-01-04')).toBe(false);
    expect(isActionAllowed(cal26, 'SIGN_TEN_DAY', '2027-01-05')).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_TEN_DAY', k.regularSeasonEnd)).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_TEN_DAY', addDays(k.regularSeasonEnd, 1))).toBe(false);
  });

  it('two-way signing window closes after the deadline until the season is over', () => {
    expect(isActionAllowed(cal26, 'SIGN_TWO_WAY', k.twoWayDeadline)).toBe(true);
    expect(isActionAllowed(cal26, 'SIGN_TWO_WAY', addDays(k.twoWayDeadline, 1))).toBe(false);
    expect(isActionAllowed(cal26, 'SIGN_TWO_WAY', addDays(k.finalsEnd, 1))).toBe(true);
  });

  it('rookie-scale extensions: from moratorium end until the day before the opener', () => {
    expect(isActionAllowed(cal26, 'EXTEND_ROOKIE_SCALE', '2026-07-05')).toBe(false);
    expect(isActionAllowed(cal26, 'EXTEND_ROOKIE_SCALE', '2026-07-06')).toBe(true);
    expect(isActionAllowed(cal26, 'EXTEND_ROOKIE_SCALE', k.rookieExtensionDeadline)).toBe(true);
    expect(isActionAllowed(cal26, 'EXTEND_ROOKIE_SCALE', k.regularSeasonStart)).toBe(false);
  });

  it('waivers are always open; offer sheets only in the RFA window', () => {
    for (const d of ['2026-07-02', '2026-12-01', '2027-05-01']) expect(isActionAllowed(cal26, 'WAIVE', d)).toBe(true);
    expect(isActionAllowed(cal26, 'OFFER_SHEET', '2026-07-05')).toBe(false);
    expect(isActionAllowed(cal26, 'OFFER_SHEET', '2026-07-06')).toBe(true);
    expect(isActionAllowed(cal26, 'OFFER_SHEET', k.regularSeasonStart)).toBe(false);
  });
});

describe('sub-events and key-date firing', () => {
  const k = cal26.keyDates;

  it('League Cup, All-Star, lottery and Summer League sub-events', () => {
    expect(subEventsAt(cal26, k.cupGroupStart)).toContain('NBA_CUP_GROUP');
    expect(subEventsAt(cal26, k.cupFinal)).toContain('NBA_CUP_KNOCKOUT');
    expect(subEventsAt(cal26, k.allStarGame)).toContain('ALL_STAR');
    expect(subEventsAt(cal26, k.draftLottery)).toEqual(expect.arrayContaining(['DRAFT_LOTTERY', 'DRAFT_COMBINE']));
    expect(subEventsAt(cal26, '2026-07-15')).toContain('SUMMER_LEAGUE');
    expect(subEventsAt(cal26, '2026-09-01')).toEqual([]);
  });

  it('key dates fire on their day for the daily tick', () => {
    expect(keyDatesOn(cal26, '2027-01-10')).toContain('guaranteeDate');
    expect(keyDatesOn(cal26, k.tradeDeadline)).toContain('tradeDeadline');
    // June 30 is both the end of the cap year and the opening of FA negotiations.
    expect(keyDatesOn(cal26, '2027-06-30')).toEqual(expect.arrayContaining(['capYearEnd', 'faNegotiationOpen']));
    expect(keyDatesOn(cal26, '2026-09-02')).toEqual([]);
  });

  it('is deterministic', () => {
    expect(buildLeagueCalendar(2028)).toEqual(buildLeagueCalendar(2028));
  });
});
