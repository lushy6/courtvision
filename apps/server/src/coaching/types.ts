import type { FoulTroublePolicy, OffensiveSystem, StaffRole } from '@nba/schema/enums';

export interface CoachProfileDto {
  staffId: string;
  teamId: string;
  headCoachName: string;
  headshotUrl?: string | undefined;
  playerId?: string | undefined;
  tacticalOffense: number;
  tacticalDefense: number;
  playerDevelopment: number;
  manManagement: number;
  preferredScheme: OffensiveSystem;
  analyticsAffinity: number;
  rotationDepth: number;
  staggerStars: boolean;
  foulTroublePolicy: FoulTroublePolicy;
  timeoutAggressiveness: number;
  hackAggressiveness: number;
  preferredSystems: OffensiveSystem[];
  adaptivity: number;
}

export interface SchemeFitResult {
  scheme: OffensiveSystem;
  fitScore: number; // 0.0 to 1.0 (0.5 is baseline)
  tempoModifier: number; // -0.05 to +0.05
  threePointModifier: number; // -0.10 to +0.10
  efficiencyModifier: number; // bounded -0.03 to +0.03 (-3% to +3%)
  strengths: string[];
  deficits: string[];
}

export interface StaffMemberInfo {
  role: StaffRole;
  personName: string;
  salary: number;
  ratings: {
    tactician?: number;
    motivator?: number;
    developer?: number;
    medical?: number;
    scouting?: number;
    analytics?: number;
  };
}

export interface StaffSynergyResult {
  overallSynergy: number; // 0 to 100
  offensiveSynergy: number; // 0 to 100
  defensiveSynergy: number; // 0 to 100
  developmentSynergy: number; // 0 to 100
  analyticsSynergy: number; // 0 to 100
  notes: string[];
}
