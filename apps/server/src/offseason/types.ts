import type { SaveHandle } from '@nba/schema';
import type { OffensiveSystem, Position } from '@nba/schema/enums';
import type { QoAmountOffer } from './qualifyingOffers.js';
import type { SeasonTaxDto } from './seasonTaxAssessment.js';
import type { DraftReadiness } from '../draft/service.js';

/**
 * Offseason contracts shared with the draft owner (docs: 00-ownership-and-contracts.md).
 * `DraftReadiness` has one definition, exported by `apps/server/src/draft/service.ts`.
 */
export type { DraftReadiness };
export type DraftReadinessProvider = (save: SaveHandle, year: number) => DraftReadiness;

export interface OffseasonBlocker {
  code: string;
  detail: string;
  entityId?: string;
}

/** A DTO, never an authority token: every mutation re-checks its own preconditions. */
export interface OffseasonReadiness {
  season: number;
  nextSeason: number;
  canStartNextSeason: boolean;
  blockers: OffseasonBlocker[];
  /** Non-blocking diagnostics (e.g. ROSTER_UNDERMANNED_ROLLOVER_WARNING, ruling 2026-11-14 (c)). */
  warnings?: OffseasonBlocker[];
}

export interface OptionDecision {
  contractYearId: string;
  exercise: boolean;
}
export interface OptionDecisionResult {
  contractYearId: string;
  exercised: boolean;
  /** false when the same decision was already recorded (idempotent replay). */
  applied: boolean;
}

export type OptionKind = 'PLAYER' | 'TEAM' | 'ETO' | 'ROOKIE_TEAM_OPTION';
/** Who holds the decision: the user's front office, the player, or a CPU front office. */
export type OptionDecider = 'USER' | 'PLAYER' | 'CPU_TEAM';
export type OptionStatus = 'PENDING' | 'EXERCISED' | 'DECLINED' | 'DEADLINE_PASSED' | 'OUTCOME_NOT_RECORDED';

export interface OffseasonOptionDto {
  contractYearId: string;
  contractId: string;
  playerId: string;
  playerName: string;
  teamId: string;
  season: number;
  optionType: OptionKind;
  baseSalary: number;
  capHit: number;
  guaranteeType: string;
  guaranteeAmount: number;
  deadline: string;
  /** CONTRACT: the save stores a contract-specific date. LEAGUE_CALENDAR: the CBA calendar default. */
  deadlineSource: 'CONTRACT' | 'LEAGUE_CALENDAR';
  decider: OptionDecider;
  status: OptionStatus;
  actionable: boolean;
  /** Why the user cannot act on this row right now; null when actionable. */
  note: string | null;
}

export interface OffseasonDto {
  season: number;
  nextSeason: number;
  date: string;
  phase: string;
  userTeamId: string | null;
  decisionWindow: { open: boolean; reason: string | null };
  readiness: OffseasonReadiness;
  /** Every next-season option on the user's books, including player-held ones. */
  userOptions: OffseasonOptionDto[];
  /** Next-season options elsewhere in the league; read-only. */
  leagueOptions: OffseasonOptionDto[];
  leagueSummary: { pending: number; exercised: number; declined: number; unresolved: number };
  calendar: OffseasonCalendarDto;
  /** Your QO-eligible expiring players and their tender status. */
  qualifyingOffers: QualifyingOfferDto[];
  freeAgency: FreeAgencyDto;
  /** The just-finished season's saved luxury tax, distribution and floor shortfall; null until the season closes. */
  seasonTax: SeasonTaxDto | null;
}

export interface QualifyingOfferDto {
  offer: QoAmountOffer | null;
  unavailableReason: string | null;
  playerId: string;
  overall?: number | null;
  name: string;
  contractType: string;
  /** Years of service once next season starts. */
  nextYos: number;
  /** Salary in the final (current) season of the expiring contract. */
  salary: number;
  deadline: string;
  status: 'PENDING' | 'TENDERED' | 'NOT_TENDERED';
  decidedBy: 'USER' | 'CPU_TEAM' | 'LAPSE' | null;
  actionable: boolean;
  note: string | null;
}

export type FaMechanism = 'CAP_ROOM' | 'FULL_BIRD' | 'EARLY_BIRD' | 'NON_BIRD' | 'NT_MLE' | 'TP_MLE' | 'ROOM_MLE' | 'BAE' | 'MINIMUM' | 'TWO_WAY_SLOT';

export interface NextSeasonFinancialsDto {
  season: number;
  /** LEAGUE: a published row in the save. PROJECTED: the save's seeded projection (label it as projected). */
  source: 'LEAGUE' | 'PROJECTED';
  growth: number | null;
  cap: number;
  tax: number;
  apron1: number;
  apron2: number;
  ntMle: number;
  tpMle: number;
  roomMle: number;
  bae: number;
  minSalaryByYos: number[];
}

export interface FreeAgentDto {
  playerId: string;
  name: string;
  age: number | null;
  ovr: number | null;
  positions: Position[];
  /** Per-game production for the completed/current regular season, across recorded teams. */
  stats?: { ppg: number; rpg: number; apg: number } | null;
  minimumSalary: number | null;
  /** A legal standard contract mechanism at market salary on the current books, if one exists. */
  affordableMechanism: FaMechanism | null;
  priorTeamId: string | null;
  /** Bird level held by the prior team; derived from this save's contract history. */
  birdLevel: string;
  capHold: { amount: number; renounced: boolean } | null;
  /** Model estimate of next-season market salary; not the player's private ask. */
  marketEstimate: number;
  signedTeamId: string | null;
  schemeFit: number | null;
  rivalOffers: RivalFreeAgencyOffer[];
  rivalOfferHistory?: RivalFreeAgencyOfferHistory[];
}

/** CPU offer attempts are compacted to the count and most recent result per team. */
export interface RivalFreeAgencyOfferHistory {
  teamId: string;
  count: number;
  lastDate: string;
  lastSalary: number;
  lastStatus: 'REJECTED' | 'VOID';
}

export interface RivalFreeAgencyOffer {
  id: string;
  teamId: string;
  mechanism: FaMechanism;
  salaries: number[];
  kind: 'OFFER' | 'OFFER_SHEET' | 'SIGNED_OFFER_SHEET';
}

export interface FaOfferDto {
  id: string;
  playerId: string;
  playerName: string;
  teamId: string;
  mechanism: FaMechanism;
  salaries: number[];
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'WITHDRAWN' | 'VOID' | 'LAPSED';
  createdDate: string;
  decidedDate: string | null;
  explanation: string | null;
}

export interface OfferSheetDto {
  id: string;
  playerId: string;
  playerName: string;
  priorTeamId: string;
  salaries: number[];
  /** Proposal status; SIGNED is followed by the sheet outcome. */
  status: 'PENDING' | 'SIGNED' | 'REJECTED' | 'WITHDRAWN' | 'VOID' | 'LAPSED';
  /** WITHDRAWN on a signed sheet means it lapsed undecided at rollover (user ruling 2026-11-07). */
  sheetStatus: 'PENDING' | 'MATCHED' | 'NOT_MATCHED' | 'WITHDRAWN' | null;
  matchDeadline: string | null;
  createdDate: string;
  decidedDate: string | null;
  explanation: string | null;
}

/** A signed sheet against one of the user's restricted free agents: the user must match or decline. */
export interface IncomingOfferSheetDto {
  sheetId: string;
  playerId: string;
  playerName: string;
  offeringTeamId: string;
  offeringTeamName: string;
  /** Exact fully guaranteed, bonus-free salary schedule. */
  salaries: number[];
  signedDate: string;
  matchDeadline: string;
  /** The calendar cannot advance until this decision is made. */
  dueToday: boolean;
  projected: boolean;
  /** Consequences of matching under `validateOfferSheetMatch` (your books, projected next season). */
  match: { legal: boolean; violations: string[]; mechanism: string | null; preSalary: number | null; postSalary: number | null; capRoomAfter: number | null; hardCapAfter: string | null; hardCapLine: number | null };
  /** Declining releases your cap hold for the player. */
  decline: { capHoldReleased: number | null };
}

export interface FreeAgencyDto {
  /** Every dollar figure below (cap room, holds, market estimates) uses projected next-season financials. */
  projected: boolean;
  /** True once the next cap year has opened (July 1) and the save has a managed team. */
  open: boolean;
  reason: string | null;
  offensiveScheme: OffensiveSystem | null;
  financials: NextSeasonFinancialsDto | null;
  /** The user's next-season books with cap holds (offseason accounting). */
  team: { teamId: string; projected: boolean; salary: number; capRoom: number; holdsTotal: number; standardContracts: number } | null;
  freeAgents: FreeAgentDto[];
  /** Restricted players held off the market: they may accept their QO or sign an offer sheet. */
  held: { playerId: string; name: string; priorTeamId: string; schemeFit: number | null; rivalOffers: RivalFreeAgencyOffer[]; offerSheet: { allowed: boolean; reason: string | null } }[];
  offers: FaOfferDto[];
  /** The user's offer sheets: unsigned proposals and, once signed, the prior team's decision. */
  offerSheets: OfferSheetDto[];
  incomingOfferSheets: IncomingOfferSheetDto[];
  mechanisms: FaMechanism[];
}

export interface OffseasonCalendarDto {
  canAdvance: boolean;
  reason: string | null;
  /** Machine-readable cause when `canAdvance` is false (e.g. DRAFT_PENDING, or the code tomorrow's day would throw). */
  blockerCode: string | null;
  /** True only for `SAVE_BUSY`: another writer held the save during the readiness probe. Not a game blocker; ask again. */
  retryable: boolean;
  automation?: { phase: string; label: string; target: string } | null;
  keyDates: { label: string; date: string }[];
}

export interface OptionDecisionResponseDto {
  result: OptionDecisionResult;
  offseason: OffseasonDto;
}

export type OffseasonErrorStatus = 400 | 403 | 404 | 409 | 422 | 503;

export class OffseasonError extends Error {
  constructor(
    public readonly statusCode: OffseasonErrorStatus,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OffseasonError';
  }
}
