import { describe, expect, it } from 'vitest';
import { Rng } from '@nba/core';
import { calculateRetirementProbability, evaluateRetirementCandidate } from './hazard.js';
import type { RetirementCandidate } from './types.js';

describe('Retirement Hazard Model', () => {
  it('prevents young players under 23 from retiring', () => {
    const candidate: RetirementCandidate = {
      playerId: 'P_YOUNG',
      age: 21,
      ovr: 60,
      yos: 1,
      hasGuaranteedContractNextSeason: false,
      guaranteedSalaryNextSeason: 0,
      wentUnsigned: true,
      injurySeverity: 0,
    };
    const res = calculateRetirementProbability(candidate);
    expect(res.probability).toBe(0);
  });

  it('keeps retirement probability near zero for players under guaranteed contracts in their prime', () => {
    const primeStar: RetirementCandidate = {
      playerId: 'P_STAR',
      age: 28,
      ovr: 88,
      yos: 7,
      hasGuaranteedContractNextSeason: true,
      guaranteedSalaryNextSeason: 45_000_000,
      wentUnsigned: false,
      injurySeverity: 0,
    };
    const res = calculateRetirementProbability(primeStar);
    expect(res.probability).toBeLessThanOrEqual(0.001);
  });

  it('elevates retirement hazard for unsigned low-rated veterans', () => {
    const unsignedVet: RetirementCandidate = {
      playerId: 'P_VET',
      age: 35,
      ovr: 71,
      yos: 13,
      hasGuaranteedContractNextSeason: false,
      guaranteedSalaryNextSeason: 0,
      wentUnsigned: true,
      injurySeverity: 0.2,
    };
    const res = calculateRetirementProbability(unsignedVet);
    expect(res.probability).toBeGreaterThan(0.5);
  });

  it('produces near certain retirement for players aged 42+', () => {
    const ancient: RetirementCandidate = {
      playerId: 'P_ANCIENT',
      age: 42,
      ovr: 73,
      yos: 20,
      hasGuaranteedContractNextSeason: false,
      guaranteedSalaryNextSeason: 0,
      wentUnsigned: true,
      injurySeverity: 0,
    };
    const res = calculateRetirementProbability(ancient);
    expect(res.probability).toBeGreaterThanOrEqual(0.99);
  });

  it('is deterministic when evaluated with Rng', () => {
    const vet: RetirementCandidate = {
      playerId: 'P_DETERMINISTIC',
      age: 36,
      ovr: 74,
      yos: 14,
      hasGuaranteedContractNextSeason: false,
      guaranteedSalaryNextSeason: 0,
      wentUnsigned: true,
      injurySeverity: 0.1,
    };
    const eval1 = evaluateRetirementCandidate(vet, new Rng(12345));
    const eval2 = evaluateRetirementCandidate(vet, new Rng(12345));
    expect(eval1).toEqual(eval2);
  });
});
