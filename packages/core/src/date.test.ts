import { describe, expect, it } from 'vitest';
import {
  addDays,
  dayOfWeek,
  diffDays,
  fromDayNumber,
  isoDate,
  isValidIsoDate,
  nthWeekdayOfMonth,
  toDayNumber,
  weekdayOnOrAfter,
} from './date.js';

describe('day numbers', () => {
  it('1970-01-01 is day 0 and round-trips', () => {
    expect(toDayNumber('1970-01-01')).toBe(0);
    expect(fromDayNumber(0)).toBe('1970-01-01');
  });

  it('round-trips across leap years and centuries', () => {
    for (const d of ['2000-02-29', '1900-03-01', '2024-02-29', '2026-12-31', '2100-02-28', '1999-12-31']) {
      expect(fromDayNumber(toDayNumber(d))).toBe(d);
    }
  });

  it('counts leap days correctly', () => {
    expect(diffDays('2024-02-28', '2024-03-01')).toBe(2);
    expect(diffDays('2023-02-28', '2023-03-01')).toBe(1);
    expect(diffDays('2100-02-28', '2100-03-01')).toBe(1);
    expect(diffDays('2000-02-28', '2000-03-01')).toBe(2);
  });

  it('addDays crosses month and year boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(addDays('2026-07-01', 365)).toBe('2027-07-01');
  });
});

describe('weekdays', () => {
  it('knows known weekdays (0 = Sunday)', () => {
    expect(dayOfWeek('1970-01-01')).toBe(4); // Thursday
    expect(dayOfWeek('2026-11-01')).toBe(0); // Sunday
    expect(dayOfWeek('2025-10-21')).toBe(2); // Tuesday (2025-26 opener)
    expect(dayOfWeek('2026-02-05')).toBe(4); // Thursday (2026 trade deadline)
  });

  it('weekdayOnOrAfter', () => {
    expect(weekdayOnOrAfter('2025-10-20', 2)).toBe('2025-10-21');
    expect(weekdayOnOrAfter('2025-10-21', 2)).toBe('2025-10-21');
    expect(weekdayOnOrAfter('2023-10-20', 2)).toBe('2023-10-24');
  });

  it('nthWeekdayOfMonth', () => {
    expect(nthWeekdayOfMonth(2024, 5, 0, 2)).toBe('2024-05-12'); // 2nd Sunday of May 2024
    expect(nthWeekdayOfMonth(2026, 2, 4, 1)).toBe('2026-02-05');
  });
});

describe('validation', () => {
  it('isoDate pads and validates', () => {
    expect(isoDate(2027, 2, 5)).toBe('2027-02-05');
    expect(() => isoDate(2027, 2, 30)).toThrow(RangeError);
  });

  it('isValidIsoDate', () => {
    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2023-02-29')).toBe(false);
    expect(isValidIsoDate('2023-2-1')).toBe(false);
    expect(isValidIsoDate('2023-13-01')).toBe(false);
  });

  it('ISO strings compare correctly as plain strings', () => {
    expect('2026-12-31' < '2027-01-01').toBe(true);
  });
});
