import { describe, expect, it } from 'vitest';
import { formatMoney, round1000 } from './money.js';

describe('round1000', () => {
  it('rounds to the nearest $1,000 (CBA convention)', () => {
    expect(round1000(148_464_900)).toBe(148_465_000);
    expect(round1000(200_427_615)).toBe(200_428_000);
    expect(round1000(6_063_499)).toBe(6_063_000);
  });
});

describe('formatMoney', () => {
  it('formats millions compactly for UI', () => {
    expect(formatMoney(164_961_000)).toBe('$164.96M');
    expect(formatMoney(678_882)).toBe('$678.9K');
    expect(formatMoney(-2_500_000)).toBe('-$2.50M');
  });
});
