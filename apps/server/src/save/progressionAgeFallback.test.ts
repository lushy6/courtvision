import { describe, expect, it } from 'vitest';
import { progressionAgeFallback } from './readModel.js';

describe('A1 GAME progression age fallback (coordinator ruling 2026-11-08)', () => {
  const on = '2027-10-04';
  it('uses the lower median age of known players with the same YOS', () => {
    const f = progressionAgeFallback([
      { yos: 2, birthDate: '2005-01-01' }, // 22
      { yos: 2, birthDate: '2003-01-01' }, // 24
      { yos: 2, birthDate: '2004-01-01' }, // 23
      { yos: 2, birthDate: '2002-01-01' }, // 25
      { yos: 2, birthDate: null },
      { yos: 7, birthDate: '1998-01-01' }, // 29
    ], on);
    expect(f(2)).toBe(23);
    expect(f(7)).toBe(29);
  });
  it('falls back to the nearest YOS with data (lower on a tie), then to 20 + YOS', () => {
    const f = progressionAgeFallback([{ yos: 2, birthDate: '2005-01-01' }, { yos: 6, birthDate: '1999-01-01' }], on);
    expect(f(3)).toBe(22);
    expect(f(4)).toBe(22);
    expect(f(5)).toBe(28);
    expect(progressionAgeFallback([{ yos: 1, birthDate: null }], on)(3)).toBe(23);
  });
});
