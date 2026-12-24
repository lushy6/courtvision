import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { availableSigningExceptions, exceptionRules } from './exceptions.js';

const types = (xs: ReturnType<typeof availableSigningExceptions>) => xs.map((x) => x.type).sort();

describe('exceptionRules (docs/research/02 §3.5)', () => {
  it('lists amounts, lengths and hard-cap triggers for 2026-27', () => {
    expect(exceptionRules('NT_MLE', LF)).toMatchObject({ amount: 15_044_000, maxYears: 4, hardCapOnUse: 'APRON1' });
    expect(exceptionRules('TP_MLE', LF)).toMatchObject({ amount: 6_064_000, maxYears: 2, hardCapOnUse: 'APRON2' });
    expect(exceptionRules('ROOM_MLE', LF)).toMatchObject({ amount: 9_366_000, maxYears: 3, hardCapOnUse: 'NONE' });
    expect(exceptionRules('BAE', LF)).toMatchObject({ amount: 5_477_000, maxYears: 2, hardCapOnUse: 'APRON1' });
  });
});

describe('availableSigningExceptions', () => {
  const fresh = { usedCapRoom: false, baeUsedLastSeason: false, hardCap: 'NONE' as const };

  it('over-cap team below the tax: NT-MLE, BAE, minimum', () => {
    expect(types(availableSigningExceptions(170_000_000, LF, fresh))).toEqual(['BAE', 'MINIMUM', 'NT_MLE']);
  });

  it('team between the aprons: only TP-MLE and minimum', () => {
    expect(types(availableSigningExceptions(212_000_000, LF, fresh))).toEqual(['MINIMUM', 'TP_MLE']);
  });

  it('above the 2nd apron: minimum only', () => {
    expect(types(availableSigningExceptions(225_000_000, LF, fresh))).toEqual(['MINIMUM']);
  });

  it('room team: Room MLE and minimum only, for the rest of the season', () => {
    expect(types(availableSigningExceptions(120_000_000, LF, { ...fresh, usedCapRoom: true }))).toEqual([
      'MINIMUM',
      'ROOM_MLE',
    ]);
  });

  it('BAE cannot be used in consecutive seasons', () => {
    expect(types(availableSigningExceptions(170_000_000, LF, { ...fresh, baeUsedLastSeason: true }))).toEqual([
      'MINIMUM',
      'NT_MLE',
    ]);
  });

  it('caps the usable NT-MLE so the signing keeps the team at or below the 1st apron', () => {
    const near = availableSigningExceptions(LF.apron1 - 4_000_000, LF, fresh);
    const nt = near.find((x) => x.type === 'NT_MLE');
    expect(nt?.usableAmount).toBe(4_000_000);
  });

  it('a team hard-capped at the 1st apron loses the TP-MLE once above the 1st apron', () => {
    expect(
      types(availableSigningExceptions(LF.apron1 - 500_000, LF, { ...fresh, hardCap: 'APRON1' })).includes('TP_MLE'),
    ).toBe(false);
  });
});
