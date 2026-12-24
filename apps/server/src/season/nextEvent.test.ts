import { describe, expect, it } from 'vitest';
import { addDays } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { nextSeasonEvent } from './loop.js';

describe('B4 next-event advance target', () => {
  const k = buildLeagueCalendar(2026).keyDates;
  it('walks deadline -> All-Star -> Play-In -> Playoffs, strictly after the current date', () => {
    expect(nextSeasonEvent(2026, addDays(k.rookieExtensionDeadline, -1))).toEqual({ date: k.rookieExtensionDeadline, label: 'Extension deadline' });
    expect(nextSeasonEvent(2026, k.regularSeasonStart)).toEqual({ date: k.cupFinal, label: 'League Cup Final' });
    expect(nextSeasonEvent(2026, k.cupFinal)).toEqual({ date: k.tradeDeadline, label: 'Trade deadline' });
    expect(nextSeasonEvent(2026, k.tradeDeadline)).toEqual({ date: addDays(k.regularSeasonEnd, 1), label: 'Play-In Tournament' });
    expect(nextSeasonEvent(2026, addDays(k.regularSeasonEnd, 1))?.label).toBe('Playoffs');
    expect(nextSeasonEvent(2026, k.playoffsStart)).toBeNull();
  });
});
