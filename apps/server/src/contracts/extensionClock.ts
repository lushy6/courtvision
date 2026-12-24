import { isValidIsoDate, nthWeekdayOfMonth } from '@nba/core';
/** Day-granular game policy, not an asserted historical event time. Never reads wall time. */
export function extensionClock(date: string) {
    if (!isValidIsoDate(date) || date < '2023-07-01' || date > '9998-12-31')
        throw new Error('Extension clock requires a supported simulation civil date');
    const year = Number(date.slice(0, 4));
    // At noon the spring/fall transition has already occurred on its transition Sunday.
    const daylight = date >= nthWeekdayOfMonth(year, 3, 0, 2) && date < nthWeekdayOfMonth(year, 11, 0, 1);
    const executedAt = `${date}T${daylight ? '16' : '17'}:01:00Z`;
    return { policy: 'EXTENSION_NOON_ET_V1' as const, executedOnET: date, executedAt,
        evidenceAsOf: executedAt.replace('Z', '.000Z'), signingCapYear: year - (date.slice(5, 7) < '07' ? 1 : 0) };
}
