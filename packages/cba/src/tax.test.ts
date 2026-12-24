import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { isRepeaterTaxpayer, luxuryTax } from './tax.js';

const B = LF.taxBracketSize; // $6,064,000 in 2026-27

describe('luxuryTax (docs/research/02 §1.7)', () => {
  it('is zero at or below the tax line', () => {
    expect(luxuryTax(LF.tax - 1, LF, false)).toBe(0);
    expect(luxuryTax(LF.tax, LF, false)).toBe(0);
  });

  it('charges $1.00 per $1 inside the first bracket (non-repeater)', () => {
    expect(luxuryTax(LF.tax + 1_000_000, LF, false)).toBe(1_000_000);
  });

  it('steps through brackets: $10M over = B×1.00 + (10M−B)×1.25', () => {
    expect(luxuryTax(LF.tax + 10_000_000, LF, false)).toBe(B * 1.0 + (10_000_000 - B) * 1.25);
  });

  it('applies the four published brackets exactly', () => {
    const over = 4 * B;
    expect(luxuryTax(LF.tax + over, LF, false)).toBe(B * (1.0 + 1.25 + 3.5 + 4.75));
    expect(luxuryTax(LF.tax + over, LF, true)).toBe(B * (3.0 + 3.25 + 5.5 + 6.75));
  });

  it('adds $0.50 per further bracket beyond the fourth', () => {
    const over = 6 * B;
    const standard = B * (1.0 + 1.25 + 3.5 + 4.75 + 5.25 + 5.75);
    const repeater = B * (3.0 + 3.25 + 5.5 + 6.75 + 7.25 + 7.75);
    expect(luxuryTax(LF.tax + over, LF, false)).toBe(standard);
    expect(luxuryTax(LF.tax + over, LF, true)).toBe(repeater);
  });

  it('charges exactly the rate on one dollar over the line, standard versus repeater', () => {
    expect(luxuryTax(LF.tax + 1, LF, false)).toBe(1);
    expect(luxuryTax(LF.tax + 1, LF, true)).toBe(3);
    expect(luxuryTax(LF.tax, LF, true)).toBe(0);
  });

  it('returns whole dollars', () => {
    const t = luxuryTax(LF.tax + 7_777_777, LF, false);
    expect(Number.isInteger(t)).toBe(true);
  });
});

describe('isRepeaterTaxpayer', () => {
  it('requires paying tax in at least 3 of the previous 4 seasons', () => {
    const history = { 2022: true, 2023: true, 2024: false, 2025: true };
    expect(isRepeaterTaxpayer(history, 2026)).toBe(true);
  });

  it('is false with only 2 of the previous 4', () => {
    expect(isRepeaterTaxpayer({ 2022: true, 2023: false, 2024: false, 2025: true }, 2026)).toBe(false);
  });

  it('ignores the current season and anything older than 4 seasons back', () => {
    expect(isRepeaterTaxpayer({ 2020: true, 2021: true, 2024: true, 2025: true, 2026: true }, 2026)).toBe(false);
  });
});
