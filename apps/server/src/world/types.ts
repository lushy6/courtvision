import type { MoraleBand, MoraleComponentType, PromiseStatus, PromiseType, TradeRequestStage } from '@nba/schema/enums';
import type { IsoDate } from '@nba/core';

export type WorldEventKind =
  | 'GAME_COMPLETED'
  | 'ROLE_ASSIGNED'
  | 'CONTRACT_COMMITTED'
  | 'PROMISE_MADE'
  | 'PROMISE_EVALUATED'
  | 'WORLD_DAY_TICK';

export interface WorldEvent<TKind extends WorldEventKind = WorldEventKind, TPayload = Record<string, unknown>> {
  id: string;
  kind: TKind;
  date: IsoDate;
  season: number;
  playerId?: string;
  teamId?: string;
  payload: TPayload;
}

export interface PlayerPersonalityTraits {
  ego: number;
  greed: number;
  competitiveness: number;
  loyalty: number;
  temperament: number;
  professionalism: number;
}

export interface PlayingTimeEvidence {
  actualMpg: number;
  expectedMpg: number;
  role: string;
  gamesSampled: number;
  starterExpected: boolean;
  startsCount: number;
  ego: number;
  /** P10-2: an active mentee keeps MENTEE_FRUSTRATION_FACTOR of a negative signal. */
  mentored?: boolean;
}

export interface ContractEvidence {
  hasContract: boolean;
  annualSalary: number;
  perceivedWorth: number;
  yearsRemaining: number;
  greed: number;
  ego: number;
}

export interface PromiseRecord {
  id: string;
  playerId: string;
  teamId: string;
  type: PromiseType;
  params: Record<string, unknown>;
  madeDate: IsoDate;
  deadline: IsoDate | null;
  status: PromiseStatus;
  credibility: number;
  resolvedDate: IsoDate | null;
}

export interface TradeRequestRecord {
  id: string;
  playerId: string;
  teamId: string;
  stage: TradeRequestStage;
  stageEnteredDate: IsoDate;
  preferredDestinations: string[];
  leakedDate?: IsoDate | null;
  publicDate?: IsoDate | null;
  reasons: string[];
  resolved: boolean;
}

export interface MoraleReductionResult {
  morale: number;
  band: MoraleBand;
  components: Partial<Record<MoraleComponentType, number>>;
  reasons: string[];
}

export interface PromiseConflict {
  conflicts: boolean;
  reason?: string;
}

export interface WorldApplyResult {
  applied: boolean;
  duplicate: boolean;
  eventId: string;
  eventKind: WorldEventKind;
  moraleUpdatedCount: number;
  promisesEvaluatedCount: number;
  tradeRequestsUpdatedCount: number;
}
