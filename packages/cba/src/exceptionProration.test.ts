import { describe, expect, it } from 'vitest';
import { buildLeagueCalendar } from './calendar.js';
import { LEAGUE_FINANCIALS_2026 } from './financials.js';
import { proratedExceptionRemaining } from './exceptionProration.js';
const lf = { ...LEAGUE_FINANCIALS_2026, ntMLE: 18_000_000 };
// 180 days inclusive. January 10 through February 6 is 28 days inclusive.
const calendar = buildLeagueCalendar(2026, { regularSeasonStart: '2026-10-20', regularSeasonEnd: '2027-04-17', playoffsStart: '2027-04-23', tradeDeadline: '2027-02-05' });
describe('unused exception proration (Article VII §6(n)(4))', () => {
  it('does not prorate January 10 through the trade deadline, then charges elapsed days since January 10', () => {
    for (const date of ['2027-01-09', '2027-01-10', '2027-02-05']) expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date, used: 5_000_000 })).toBe(13_000_000);
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: 0, unusedOnJan10: 18_000_000 })).toBe(15_200_000);
  });
  it('uses the January 10 unused balance, subtracts later use, and floors spendable fractional dollars', () => {
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: 5_000_000, unusedOnJan10: 16_000_000 })).toBe(10_511_111);
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: 5_000_000 })).toBeNull();
    expect(() => proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: 0, unusedOnJan10: 16_000_000 })).toThrow(RangeError);
  });
  it('does not reduce offer-sheet matching limits, freezes reduction after regular season, and never goes negative', () => {
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: 5_000_000, matchingOfferSheet: true })).toBe(13_000_000);
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-06-30', used: 17_000_000, unusedOnJan10: 18_000_000 })).toBe(0);
    expect(proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-06-30', used: 0, unusedOnJan10: 18_000_000 })).toBe(8_200_000);
    expect(() => proratedExceptionRemaining('NT_MLE', lf, { calendar, date: '2027-02-06', used: -1 })).toThrow(RangeError);
  });
});
