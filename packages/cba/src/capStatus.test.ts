import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { capSummary, classifyCapStatus } from './capStatus.js';

describe('classifyCapStatus (docs/research/02 §1.5)', () => {
  it.each([
    [LF.cap - 1, 'UNDER_CAP'],
    [LF.cap, 'OVER_CAP_BELOW_TAX'],
    [LF.tax - 1, 'OVER_CAP_BELOW_TAX'],
    [LF.tax, 'TAXPAYER_BELOW_APRON1'],
    [LF.apron1, 'TAXPAYER_BELOW_APRON1'], // "above the apron" is strict
    [LF.apron1 + 1, 'BETWEEN_APRONS'],
    [LF.apron2, 'BETWEEN_APRONS'],
    [LF.apron2 + 1, 'ABOVE_APRON2'],
  ] as const)('salary %i → %s', (salary, status) => {
    expect(classifyCapStatus(salary, LF)).toBe(status);
  });
});

describe('capSummary', () => {
  it('reports room and distance to every threshold', () => {
    const s = capSummary(150_000_000, LF);
    expect(s.status).toBe('UNDER_CAP');
    expect(s.capRoom).toBe(LF.cap - 150_000_000);
    expect(s.toTax).toBe(LF.tax - 150_000_000);
    expect(s.toApron1).toBe(LF.apron1 - 150_000_000);
    expect(s.toApron2).toBe(LF.apron2 - 150_000_000);
    expect(s.floorShortfall).toBe(0);
  });

  it('never reports negative cap room and flags floor shortfalls', () => {
    const over = capSummary(LF.apron2 + 5_000_000, LF);
    expect(over.capRoom).toBe(0);
    expect(over.toApron2).toBe(-5_000_000);

    const under = capSummary(140_000_000, LF);
    expect(under.floorShortfall).toBe(LF.floor - 140_000_000);
  });
});
