import type { IsoDate } from '@nba/core';

export interface RetirementCandidate {
  playerId: string;
  age: number;
  ovr: number;
  yos: number;
  hasGuaranteedContractNextSeason: boolean;
  guaranteedSalaryNextSeason: number;
  wentUnsigned: boolean;
  injurySeverity: number; // 0 to 1
  careerEarnings?: number;
}

export interface RetirementEvaluation {
  playerId: string;
  probability: number;
  retires: boolean;
  reason: string;
}

export interface RetiredPlayerSummary {
  playerId: string;
  name: string;
  teamId: string | null;
  age: number;
  ovr: number;
  yos: number;
  retiredSeason: number;
  wasUserTeam: boolean;
  isNotable: boolean;
  reason: string;
}

export interface RetirementRunResult {
  season: number;
  date: IsoDate;
  evaluatedCount: number;
  retiredCount: number;
  retirements: RetiredPlayerSummary[];
  /** Additive diagnostic subset of evaluatedCount (which retains its active input-player count). */
  deferrals: RetirementDeferral[];
}

export interface RetirementDeferral {
  playerId: string;
  code: 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED';
  reason: string;
  contractIds: string[];
}
