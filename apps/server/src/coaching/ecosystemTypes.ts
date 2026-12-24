import type { OffensiveSystem, PnRCoverage } from '@nba/schema/enums';

export interface CoachingIdentity {
  source: 'NBCA_2026' | 'NBA_ASSISTANT_2026' | 'FORMER_HEAD_COACH' | 'GENERATED' | 'EXISTING' | 'RETIRED_PLAYER';
  sourceTeamId?: string;
  sourceSeason?: number;
  interim?: boolean;
  playerId?: string | undefined;
  headshotUrl?: string | undefined;
  sourceUrl: string | null;
  background: 'HEAD_COACH' | 'ASSISTANT';
  potential: number;
  pace: 'GRIND' | 'BALANCED' | 'SEVEN_SECONDS';
  coverage: PnRCoverage;
  youthTrust: number;
  adaptable: boolean;
  ego: number;
}
export interface CoachingCandidate extends CoachingIdentity {
  id: string; name: string; teamId: string | null; annualSalary: number;
  contractEnd?: number | null;
  ratings: { offense: number; defense: number; adjustments: number; development: number; egoManagement: number };
  offensiveSystem: OffensiveSystem; rotationDepth: number;
  skillPreview?: { branch: string; unlocked: number; highestTier: number }[];
  record: { wins: number; losses: number } | null;
  careerRecord?: { wins: number; losses: number; tenures: number; coverage: 'SIMULATED_TENURES_ONLY' };
}
export interface CoachingMarketDto {
  teamId: string; headCoach: CoachingCandidate | null; candidates: CoachingCandidate[];
  staffBudget: number; staffPayroll: number; cashAvailable: number; departureCost: number;
  stateVersion: string; modelNote: string;
}
