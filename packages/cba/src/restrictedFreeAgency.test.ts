import { describe, expect, it } from 'vitest';
import { qualifyingOfferAmount, qualifyingOfferAcceptanceViolations } from './restrictedFreeAgency.js';
import { makeContract } from './contracts.js';

describe('qualifying offer source amounts', () => {
  it('applies the standard rational percentage without floating-point dollar artifacts', () => {
    expect(qualifyingOfferAmount({ kind: 'STANDARD', priorContractSignedOn: '2026-07-06',
      priorBase: 1_000_024, priorLikely: 100_004, priorUnlikely: 200_006, minimum: 1, yos: 1, starterCriteria: false }))
      .toEqual({ baseSalary: 1_350_032.4, likelyBonus: 135_005.4, unlikelyBonus: 270_008.1 });
  });
  it('rejects arithmetic overflow instead of returning malformed terms', () => {
    expect(qualifyingOfferAmount({ kind: 'STANDARD', priorContractSignedOn: '2024-07-01',
      priorBase: Number.MAX_VALUE, priorLikely: 0, priorUnlikely: 0, minimum: 1, yos: 1, starterCriteria: false })).toBeNull();
  });
  it('uses 135% after 2023 and legacy 125%, with minimum-plus floor and starter benchmark', () => {
    const input = { kind: 'STANDARD' as const, priorContractSignedOn: '2023-07-01', priorContractStartSeason: 2023, priorBase: 2_000_000, priorLikely: 0, priorUnlikely: 0, minimum: 1_000_000, yos: 3, starterCriteria: false };
    expect(qualifyingOfferAmount(input)).toEqual({ baseSalary: 2_700_000, likelyBonus: 0, unlikelyBonus: 0 });
    expect(qualifyingOfferAmount({ ...input, priorContractSignedOn: '2023-06-30' })?.baseSalary).toBe(2_500_000);
    expect(qualifyingOfferAmount({ ...input, minimum: 3_000_000 })?.baseSalary).toBe(3_200_000);
    expect(qualifyingOfferAmount({ ...input, starterCriteria: true })).toBeNull();
    expect(qualifyingOfferAmount({ ...input, starterCriteria: true, pick21QOAt100: 4_000_000 })?.baseSalary).toBe(4_000_000);
  });
  it('uses actual signature date rather than first salary season for each compensation component', () => {
    const input = { kind: 'STANDARD' as const, priorContractStartSeason: 2023, priorBase: 2_000_000, priorLikely: 100_000, priorUnlikely: 20_000, minimum: 1_000_000, yos: 2, starterCriteria: false };
    expect(qualifyingOfferAmount({ ...input, priorContractSignedOn: '2023-06-30' })).toEqual({ baseSalary: 2_500_000, likelyBonus: 125_000, unlikelyBonus: 25_000 });
    expect(qualifyingOfferAmount({ ...input, priorContractSignedOn: '2023-07-01' })).toEqual({ baseSalary: 2_700_000, likelyBonus: 135_000, unlikelyBonus: 27_000 });
    expect(qualifyingOfferAmount({ ...input, priorContractSignedOn: '2024-02-29' })?.baseSalary).toBe(2_700_000);
    const { priorContractStartSeason: _startSeason, ...dateEvidence } = input;
    expect(qualifyingOfferAmount({ ...dateEvidence, priorContractSignedOn: '2023-06-30' })?.baseSalary).toBe(2_500_000);
  });
  it('returns unavailable without a valid signing date instead of inferring one from start season', () => {
    const input = { kind: 'STANDARD' as const, priorContractStartSeason: 2023, priorBase: 2_000_000, priorLikely: 0, priorUnlikely: 0, minimum: 1_000_000, yos: 3, starterCriteria: false };
    expect(qualifyingOfferAmount(input)).toBeNull();
    for (const priorContractSignedOn of ['', '2023-02-29', '2023-06-31', '2023-7-01', '2023-07-01T00:00:00Z']) {
      expect(qualifyingOfferAmount({ ...input, priorContractSignedOn })).toBeNull();
    }
  });
  it('requires rookie scale percentage and source pick 9/15 benchmarks for starter adjustments', () => {
    const input = { kind: 'ROOKIE_SCALE' as const, priorBase: 4_000_000, priorLikely: 100_000, priorUnlikely: 50_000, pick: 10, increasePct: .3, starterCriteria: false, pick15QOAt120: 5_000_000 };
    expect(qualifyingOfferAmount(input)).toEqual({ baseSalary: 5_000_000, likelyBonus: 0, unlikelyBonus: 0 });
    expect(qualifyingOfferAmount({ ...input, starterCriteria: true })).toBeNull();
    expect(qualifyingOfferAmount({ ...input, starterCriteria: true, pick9QOAt120: 8_000_000 })?.baseSalary).toBe(8_000_000);
    expect(qualifyingOfferAmount({ ...input, pick: 20 })).toEqual({ baseSalary: 5_200_000, likelyBonus: 130_000, unlikelyBonus: 65_000 });
    expect(qualifyingOfferAmount({ ...input, priorBase: NaN })).toBeNull();
  });
});

describe('acceptance of an actual qualifying offer', () => {
  const contract = makeContract({ id: 'qo', playerId: 'P', teamId: 'A', type: 'QUALIFYING_OFFER_ACCEPTED', mechanism: 'NON_BIRD', startSeason: 2026, salaries: [2_700_000] });
  const evidence = { playerId: 'P', teamId: 'A', season: 2026, tenderedOn: '2026-06-29', withdrawn: false, accepted: false, terms: { baseSalary: 2_700_000, likelyBonus: 0, unlikelyBonus: 0 }, knownDisability: false, teamConsentsToDisability: false };
  it('accepts through October 1, blocks absent/withdrawn/consumed/mismatched tender', () => {
    expect(qualifyingOfferAcceptanceViolations(contract, evidence, '2026-10-01')).toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, evidence, '2026-10-02')).not.toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, evidence, '2026-09-99')).not.toEqual([]);
    for (const e of [{ ...evidence, withdrawn: true }, { ...evidence, accepted: true }, { ...evidence, teamId: 'B' }, { ...evidence, tenderedOn: '2026-06-30' }]) expect(qualifyingOfferAcceptanceViolations(contract, e, '2026-08-01')).not.toEqual([]);
  });
  it('preserves the signature-based amount on acceptance and rejects a start-season-based increase', () => {
    const terms = qualifyingOfferAmount({ kind: 'STANDARD', priorContractSignedOn: '2023-06-30', priorContractStartSeason: 2023,
      priorBase: 2_000_000, priorLikely: 0, priorUnlikely: 0, minimum: 1_000_000, yos: 3, starterCriteria: false });
    expect(terms).toEqual({ baseSalary: 2_500_000, likelyBonus: 0, unlikelyBonus: 0 });
    const actualTender = { ...evidence, terms: terms! };
    const acceptance = makeContract({ ...contract, startSeason: 2026, salaries: [2_500_000] });
    expect(qualifyingOfferAcceptanceViolations(acceptance, actualTender, '2026-08-01')).toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, actualTender, '2026-08-01')).not.toEqual([]);
  });
  it('requires explicit timely extension, stops March 1, and requires disclosed-disability consent', () => {
    const e = { ...evidence, extendedOn: '2026-09-30', acceptThrough: '2027-03-01' };
    expect(qualifyingOfferAcceptanceViolations(contract, e, '2027-03-01')).toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, e, '2027-03-02')).not.toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, { ...e, extendedOn: '2026-10-02' }, '2026-11-01')).not.toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, { ...e, knownDisability: true }, '2026-08-01')).not.toEqual([]);
    expect(qualifyingOfferAcceptanceViolations(contract, { ...e, knownDisability: true, teamConsentsToDisability: true }, '2026-08-01')).toEqual([]);
  });
});
