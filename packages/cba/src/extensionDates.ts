import { isValidIsoDate, nthWeekdayOfMonth } from '@nba/core';

/** Canonical second-precision UTC; Date is used only with an explicit UTC zone. */
export function isCanonicalInstant(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z');
}
/** US Eastern rules effective since 2007, covering this version's 2023+ execution. */
export function easternDate(instant: string): string | null {
  if (!isCanonicalInstant(instant)) return null;
  const year = Number(instant.slice(0, 4));
  if (year < 2007) return null;
  const daylightStart = `${nthWeekdayOfMonth(year, 3, 0, 2)}T07:00:00Z`;
  const daylightEnd = `${nthWeekdayOfMonth(year, 11, 0, 1)}T06:00:00Z`;
  const offset = instant >= daylightStart && instant < daylightEnd ? 4 : 5;
  return new Date(Date.parse(instant) - offset * 3_600_000).toISOString().slice(0, 10);
}
/** No clamping or rollover is claimed as a League administrative rule. */
export function exactCalendarMonths(date: string, months: number): string | null {
  if (!isValidIsoDate(date)) return null;
  const monthIndex = Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1 + months;
  const target = `${String(Math.floor(monthIndex / 12)).padStart(4, '0')}-${String((monthIndex % 12) + 1).padStart(2, '0')}-${date.slice(8)}`;
  return isValidIsoDate(target) ? target : null;
}
