import type { Position, ProspectPathway } from '@nba/schema/enums';

/** Default number of prospects in a generated draft class. */
export const DEFAULT_CLASS_SIZE = 80;
/** Largest class the generator accepts. */
export const MAX_CLASS_SIZE = 500;
/** Version tag stored on draft_class.percentile_to_rating_map_version as `${GENERATOR_VERSION}/${size}`. */
export const GENERATOR_VERSION = 'generated-v2';

/** Shared readiness contract (00-ownership-and-contracts.md). Reads only. */
export interface DraftReadiness {
  year: number;
  complete: boolean;
  unresolvedPickIds: string[];
  /** Present when all picks are made and only first-round signing or retention decisions remain. */
  pendingRookieContracts?: number;
}

/** One exact reason the draft is not complete; same shape as lane D's `OffseasonBlocker`. */
export interface DraftBlocker {
  code: 'DRAFT_CLASS_MISSING' | 'DRAFT_CLASS_INCOMPLETE' | 'NO_LIVE_PICKS' | 'PICK_NOT_MADE' | 'PICK_PLAYER_MISSING' | 'FIRST_ROUND_UNSIGNED';
  detail: string;
  /** The draft pick id, for pick-level blockers. */
  entityId?: string;
}

export interface EnsureDraftClassResult {
  year: number;
  created: boolean;
  prospectCount: number;
}

/**
 * Public, explicitly estimated prospect profile. Built from the media board and public facts only;
 * true ratings and potential never reach this shape.
 */
export interface PublicProspect {
  id: string;
  name: string;
  age: number;
  position: Position;
  pathway: ProspectPathway;
  /** Media estimate of the current overall (0–99 display scale). */
  estimatedOverall: number;
  estimatedRangeLow: number;
  estimatedRangeHigh: number;
  rank: number;
  generated: true;
}

/** WAITING_FOR_CLASS: not generated yet. INCOMPLETE: persisted rows are damaged/partial. */
export type DraftBoardStatus = 'WAITING_FOR_CLASS' | 'INCOMPLETE' | 'READY';

export interface DraftBoardDto {
  year: number;
  status: DraftBoardStatus;
  /** Human-readable description of what the estimates are (and are not). */
  estimateLabel: string;
  /** Sorted by media rank; empty unless status is READY. */
  prospects: PublicProspect[];
}

export type DraftRoomStatus = 'NOT_OPEN' | 'OPEN' | 'BLOCKED' | 'COMPLETE';
export type DraftRoomPickStatus = 'MADE' | 'ON_CLOCK' | 'UPCOMING' | 'BLOCKED';

export interface DraftRoomPick {
  pickId: string;
  round: number;
  /** Position within the round; null while that round's order is unpublished. */
  number: number | null;
  overall: number | null;
  teamId: string;
  teamName: string;
  originalTeamId: string;
  status: DraftRoomPickStatus;
  blockedReason: string | null;
  isUser: boolean;
  player: { id: string; name: string; position: string } | null;
}

/** Draft room: public data only (media estimates), never hidden prospect rows. */
export interface DraftRoomDto {
  year: number;
  status: DraftRoomStatus;
  /** Why the room is not open or why the clock is stopped. */
  reason: string | null;
  userTeamId: string | null;
  onClock: DraftRoomPick | null;
  picks: DraftRoomPick[];
  /** Undrafted prospects in media-board order. */
  available: PublicProspect[];
  /** Draft-day trades stay disabled until the trade lane (plan 05) is ready. */
  tradesEnabled: boolean;
  offers?: import('../transactions/cpuTrades.js').CpuOfferDto[];
  unsignedRights?: ReturnType<typeof import('./tradeRights.js').unsignedTradeRights>;
}
