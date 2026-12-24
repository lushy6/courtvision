import { describe, expect, it } from 'vitest';
import {
  APRON_STATUSES, isTaxStatus, priorTaxYears, secondApronPenaltyCheck, seasonApronStatus, taxHistoryFromApronHistory,
  type ApronHistory, type ApronStatus,
} from './apronHistory.js';
import { deriveLeagueFinancials } from './financials.js';
import { isRepeaterTaxpayer, luxuryTax } from './tax.js';

const LF = deriveLeagueFinancials(2026, 170_000_000);

describe('seasonApronStatus', () => {
  it('uses a strict "above" at every line: exactly at stays below, $1 over moves up', () => {
    expect(seasonApronStatus(LF.tax, LF)).toBe('NONE');
    expect(seasonApronStatus(LF.tax + 1, LF)).toBe('TAX');
    expect(seasonApronStatus(LF.apron1, LF)).toBe('TAX');
    expect(seasonApronStatus(LF.apron1 + 1, LF)).toBe('FIRST_APRON');
    expect(seasonApronStatus(LF.apron2, LF)).toBe('FIRST_APRON');
    expect(seasonApronStatus(LF.apron2 + 1, LF)).toBe('SECOND_APRON');
    expect(seasonApronStatus(0, LF)).toBe('NONE');
  });

  it('is "in the tax" exactly when the luxury-tax code charges a bill', () => {
    for (const salary of [LF.tax - 1, LF.tax, LF.tax + 1, LF.apron1, LF.apron1 + 1, LF.apron2, LF.apron2 + 1, LF.apron2 + 50_000_000]) {
      expect(isTaxStatus(seasonApronStatus(salary, LF))).toBe(luxuryTax(salary, LF, false) > 0);
      expect(isTaxStatus(seasonApronStatus(salary, LF))).toBe(luxuryTax(salary, LF, true) > 0);
    }
  });
});

describe('priorTaxYears', () => {
  it('counts the previous N seasons, excluding the current one, and the streak back from last season', () => {
    const h: ApronHistory = { 2022: 'TAX', 2023: 'NONE', 2024: 'FIRST_APRON', 2025: 'SECOND_APRON', 2026: 'TAX' };
    expect(priorTaxYears(h, 2026)).toEqual({ total: 3, streak: 2, window: 4 });
    expect(priorTaxYears(h, 2027)).toEqual({ total: 3, streak: 3, window: 4 });
    expect(priorTaxYears(h, 2027, 2)).toEqual({ total: 2, streak: 3, window: 2 });
    expect(priorTaxYears(h, 2024)).toEqual({ total: 1, streak: 0, window: 4 });
  });

  it('treats unsaved seasons as not in the tax, so an empty history has no tax years', () => {
    expect(priorTaxYears({}, 2026)).toEqual({ total: 0, streak: 0, window: 4 });
    expect(priorTaxYears({ 2024: 'TAX' }, 2026)).toEqual({ total: 1, streak: 0, window: 4 }); // 2025 missing breaks the streak
    expect(() => priorTaxYears({}, 2026, -1)).toThrow(RangeError);
  });

  it('agrees with the repeater rule (3 of the previous 4) for every four-season pattern', () => {
    const statuses: (ApronStatus | undefined)[] = [undefined, ...APRON_STATUSES];
    for (let code = 0; code < statuses.length ** 4; code++) {
      const h: Record<number, ApronStatus> = {};
      for (let i = 0, c = code; i < 4; i++, c = Math.floor(c / statuses.length)) {
        const st = statuses[c % statuses.length];
        if (st) h[2022 + i] = st;
      }
      expect(isRepeaterTaxpayer(taxHistoryFromApronHistory(h), 2026)).toBe(priorTaxYears(h, 2026).total >= 3);
    }
  });
});

describe('secondApronPenaltyCheck (user ruling: above the Second Apron in 2+ of the previous 4)', () => {
  it('needs two Second Apron finishes inside the window; First Apron or older seasons do not count', () => {
    expect(secondApronPenaltyCheck({}, 2026)).toEqual({ seasonsAbove: [], window: 4, penalty: false });
    expect(secondApronPenaltyCheck({ 2025: 'SECOND_APRON' }, 2026).penalty).toBe(false);
    expect(secondApronPenaltyCheck({ 2022: 'SECOND_APRON', 2025: 'SECOND_APRON' }, 2026)).toEqual({ seasonsAbove: [2022, 2025], window: 4, penalty: true });
    expect(secondApronPenaltyCheck({ 2021: 'SECOND_APRON', 2025: 'SECOND_APRON' }, 2026).penalty).toBe(false); // 2021 is outside the window
    expect(secondApronPenaltyCheck({ 2024: 'FIRST_APRON', 2025: 'SECOND_APRON' }, 2026).penalty).toBe(false);
    expect(secondApronPenaltyCheck({ 2025: 'SECOND_APRON', 2026: 'SECOND_APRON' }, 2026).penalty).toBe(false); // the current season is excluded
  });
});
