import type { Rng } from '@nba/core';
import type { RetirementCandidate, RetirementEvaluation } from './types.js';

/**
 * Logit-based retirement probability model calibrated to League career distributions
 * (MASTER_SPEC M5, R4 §4.2).
 *
 * Calibration targets:
 *  - Drafted players career length: ~4-5 seasons mean
 *  - Median retirement age: ~30-32 for replacement/bench players
 *  - Active past 39: < 1%
 *  - Guaranteed contracts: rarely retire before age 38 unless severe injury
 *  - Unsigned veterans (>=33): significant retirement hazard when OVR falls below 74
 */
export function calculateRetirementProbability(candidate: RetirementCandidate): { probability: number; primaryReason: string } {
  const { age, ovr, hasGuaranteedContractNextSeason, wentUnsigned, injurySeverity } = candidate;

  // Never retire before age 23
  if (age < 23) {
    return { probability: 0, primaryReason: 'Under minimum retirement age' };
  }

  // Extreme age floor: players age 42+ almost physically cannot play
  if (age >= 42) {
    return { probability: 0.99, primaryReason: 'Advanced age (42+)' };
  }

  // Under guaranteed contract: players almost never walk away from guaranteed money
  if (hasGuaranteedContractNextSeason) {
    if (age < 36) {
      if (injurySeverity >= 0.8) {
        return { probability: 0.05, primaryReason: 'Severe injury while under contract' };
      }
      return { probability: 0.001, primaryReason: 'Under guaranteed contract' };
    }
    if (age < 38) {
      const p = injurySeverity >= 0.6 ? 0.15 : 0.02;
      return { probability: p, primaryReason: 'Veteran contemplating retirement under contract' };
    }
    if (age < 40) {
      const p = 0.18 + 0.25 * injurySeverity;
      return { probability: Math.min(0.8, p), primaryReason: 'Late-career veteran under contract' };
    }
    // Age 40-41 with contract
    const p = 0.55 + 0.3 * injurySeverity;
    return { probability: Math.min(0.95, p), primaryReason: 'Age 40+ veteran under contract' };
  }

  // Unsigned players (Free Agents without next-season contract)
  // 1. Young washouts (age 24-27, low rating, went unsigned)
  if (age < 28) {
    if (wentUnsigned && ovr < 66) {
      const p = 0.15 + (66 - ovr) * 0.04 + injurySeverity * 0.1;
      return { probability: Math.min(0.6, p), primaryReason: 'Out of League rotation / fringe prospect' };
    }
    return { probability: 0.005, primaryReason: 'Young player seeking opportunities' };
  }

  // 2. Prime age fringe players (age 28-32)
  if (age <= 32) {
    if (ovr >= 75) {
      return { probability: 0.02, primaryReason: 'Prime League rotation caliber' };
    }
    if (wentUnsigned) {
      const deficit = Math.max(0, 72 - ovr);
      const p = 0.1 + deficit * 0.04 + injurySeverity * 0.15;
      return { probability: Math.min(0.7, p), primaryReason: 'Declining demand in prime years' };
    }
    return { probability: 0.03, primaryReason: 'Rotation player' };
  }

  // 3. Veterans (age 33-35)
  if (age <= 35) {
    let base = 0.08 + (age - 33) * 0.08;
    if (ovr < 75) base += (75 - ovr) * 0.04;
    if (wentUnsigned) base += 0.25;
    base += injurySeverity * 0.2;
    return { probability: Math.max(0.04, Math.min(0.85, base)), primaryReason: 'Veteran age and rating decline' };
  }

  // 4. Late career (age 36-38)
  if (age <= 38) {
    let base = 0.35 + (age - 36) * 0.2;
    if (ovr < 76) base += (76 - ovr) * 0.03;
    if (wentUnsigned) base += 0.15;
    base += injurySeverity * 0.15;
    return { probability: Math.min(0.95, base), primaryReason: 'Late career veteran' };
  }

  // 5. Age 39-41
  const base = 0.85 + (age - 39) * 0.06 + injurySeverity * 0.05;
  return { probability: Math.min(0.98, base), primaryReason: 'Advanced career age (39+)' };
}

export function evaluateRetirementCandidate(candidate: RetirementCandidate, rng: Rng): RetirementEvaluation {
  const { probability, primaryReason } = calculateRetirementProbability(candidate);
  const retires = rng.chance(probability);
  return {
    playerId: candidate.playerId,
    probability,
    retires,
    reason: primaryReason,
  };
}
