import { describe, expect, it } from 'vitest';
import { extensionClock } from './extensionClock.js';
describe('versioned extension simulation clock', () => {
    it.each([
        ['2026-03-07', '2026-03-07T17:01:00Z', 2025],
        ['2026-03-08', '2026-03-08T16:01:00Z', 2025],
        ['2026-11-01', '2026-11-01T17:01:00Z', 2026],
        ['2026-07-01', '2026-07-01T16:01:00Z', 2026],
    ])('maps %s to 12:01 Eastern without a wall clock', (date, executedAt, capYear) => {
        expect(extensionClock(date)).toEqual({ policy: 'EXTENSION_NOON_ET_V1', executedOnET: date,
            executedAt, evidenceAsOf: executedAt.replace('Z', '.000Z'), signingCapYear: capYear });
    });
    it.each(['2026-02-30', '2026-01-01T00:00:00Z', '2022-01-01'])('rejects unsupported date %s', date => {
        expect(() => extensionClock(date)).toThrow();
    });
});
