import type { FacilityType, OwnerPersonality, SpendingAuthority, StaffRole } from '@nba/schema/enums';
import type { IsoDate } from '@nba/core';

export interface OwnerProfile {
  id: string;
  teamId: string;
  name: string;
  personality: OwnerPersonality;
  spendingAuthority: SpendingAuthority;
  weights: {
    win: number;
    objectives: number;
    finances: number;
    fans: number;
    development: number;
  };
  patience: number; // 0 to 100
  meddling: number; // 0 to 100
  winNowPressure: number; // 0 to 100
  frugality: number; // 0 to 100
  budgetTolerance: number; // max tax $ tolerated
  volatility: number;
  cashReserves: number;
  budgetedProfit: number;
  firingThreshold: number;
}

export interface SpendingConstraintCheck {
  allowed: boolean;
  reason?: string;
  currentSalary: number;
  proposedSalary: number;
  limit: number;
  authority: SpendingAuthority;
  taxEstimated: number;
  maxTaxTolerated: number;
}

export interface FacilityDefinition {
  type: FacilityType;
  tier: number;
  annualUpkeep: number;
  upgradeCost: number;
  durationMonths: number;
}

export interface FacilityUpgradeResult {
  approved: boolean;
  reason: string;
  previousTier: number;
  newTier: number;
  cost: number;
  remainingCashReserves: number;
}

export interface StaffSummary {
  id: string;
  teamId: string;
  role: StaffRole;
  salary: number;
  reputation: number;
}
