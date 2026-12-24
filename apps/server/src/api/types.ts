import type { GameResult, PlayEvent } from '@nba/engine';
export type { JerseyOptionsDto } from '../history/jerseyNumbers.js';
export type { CoachPerkView as CoachPerkViewDto } from '../coaching/progression.js';
export type TwoWayConversionViewDto = ReturnType<typeof import('../roster/twoWayNegotiation.js').twoWayConversionView>;
export type NegotiatedPreviewDto = ReturnType<typeof import('../roster/twoWayNegotiation.js').negotiatedPreview>;
export type HardshipViewDto = ReturnType<typeof import('../roster/hardshipView.js').hardshipView>;
export type OwnerOfficeDto = ReturnType<typeof import('../franchise/ownerMandates.js').ownerOffice>;

export type { Trade as TradeProposalDto } from '@nba/cba';
export type { CounterofferDto } from '../trades/counteroffers.js';
export type TradeRightsInventoryDto = { rights: ReturnType<typeof import('../draft/tradeRights.js').tradeRightsInventory> };
export type { TradePreview, TradeCommitCommand, TradeCommitResult } from '../transactions/tradeService.js';
export type { CpuOfferAssetDto, CpuOfferDto, CpuOfferResponse } from '../transactions/cpuTrades.js';
export type TransactionHistoryDto = ReturnType<typeof import('../transactions/history.js').transactionHistory>;

export type { UserPickRulingInput, UserPickRuling } from '../season/pickRulings.js';
export type PickRulingViewDto = ReturnType<typeof import('../season/pickRulings.js').pickRulingView>;

export interface ExhibitionDto {
  home: TeamSummaryDto;
  away: TeamSummaryDto;
  result: GameResult;
}

/**
 * JSON shapes served by the M1 read-only API. Pure types (no runtime imports) so the web app
 * can import them via `@nba/server/api` without pulling in SQLite.
 * Money is integer dollars; seasons are start years (2026 = 2026-27); attributes are 0–100.
 */

export interface LeagueDto {
  saveName: string;
  currentDate: string;
  season: number;
  phase: string;
  userTeamId: string | null;
  financials: {
    cap: number;
    floor: number;
    tax: number;
    apron1: number;
    apron2: number;
    ntMle: number;
    tpMle: number;
    roomMle: number;
    bae: number;
    minSalaryByYos: number[];
    twoWaySalary: number;
  };
  keyDates: Record<string, string>;
  /** Where "To next event" stops (trade deadline, All-Star Game, Play-In, Playoffs); null after the last one. */
  nextEvent?: { date: string; label: string } | null;
}

export interface TeamSummaryDto {
  headCoach?: import('../coaching/types.js').CoachProfileDto;
  id: string;
  city: string;
  name: string;
  conference: string;
  division: string;
  payroll: number;
  capStatus: string;
  rosterCount: number;
  twoWayCount: number;
}

export interface RosterPlayerDto {
  id: string;
  name: string;
  positions: string[];
  age: number | null;
  heightIn: number;
  weightLb: number;
  yos: number;
  jersey: number | null;
  jerseyDisplay?: string | null;
  archetype: string | null;
  archetypeSecondary: string | null;
  injuryStatus: string;
  /** Expected return date while injured. */
  injuryReturn: string | null;
  slotType: string;
  /** Overall 0–99; retained prospects use the published media estimate, or null when unavailable. */
  overall: number | null;
  /** Signed change from the opening rating for this season, or null without an opening rating. */
  overallChange?: number | null;
  /** Projected peak overall 0–99; null for retained prospects whose ceiling remains private. */
  potential: number | null;
  capHit: number;
  yearsLeft: number;
  contractType: string | null;
  /** Signing mechanism; with VETERAN_EXTENSION, ROOKIE_EXCEPTION marks a rookie scale extension. */
  contractMechanism: string | null;
  /** Current-season averages; null before his first game. */
  stats: PlayerSeasonStatsDto | null;
}

export interface TeamRosterDto {
  team: TeamSummaryDto;
  players: RosterPlayerDto[];
}

export interface ContractYearDto {
  season: number;
  baseSalary: number;
  capHit: number;
  guaranteeType: string;
  guaranteeAmount: number;
  option: string;
}

export interface DevelopmentDto {
  /** Rising (still growing), Prime (within ±1 of peak), Declining. */
  stage: 'RISING' | 'PRIME' | 'DECLINING';
  /** Expected OVR at the start of this and each of the next five seasons. */
  projection: { season: number; age: number; overall: number }[];
  peakOverall: number;
  peakAge: number;
  /** Minutes per game assumed for the projection (role-based until games are persisted). */
  assumedMpg: number;
}

export interface PlayerMoraleDto {
  morale: number;
  band: 'ECSTATIC' | 'HAPPY' | 'CONTENT' | 'UNSETTLED' | 'UNHAPPY' | 'FURIOUS';
  components: Partial<Record<string, number>>;
  reasons: string[];
  tradeRequest?: {
    stage: 'NONE' | 'PRIVATE_GRUMBLING' | 'PRIVATE_REQUEST' | 'LEAKED' | 'PUBLIC_DEMAND' | 'HOLDOUT';
    enteredDate: string;
    reasons: string[];
  } | null;
  activePromises: {
    id: string;
    type: string;
    deadline: string | null;
    description: string;
  }[];
}

export interface PlayerDto {
  /** Overall 0–99 and projected peak; retained prospects expose media overall only, with null private peak. */
  overall: number | null;
  potential: number | null;
  development: DevelopmentDto | null;
  /** The current injury, if any. */
  injury: { class: string; bodyPart: string; since: string; expectedReturn: string | null } | null;
  /** 0–99 category ratings (Inside Scoring, Outside Scoring, …), now and at potential; null when unrated. */
  categories: { key: string; current: number; potential: number }[] | null;
  stats: PlayerSeasonStatsDto | null;
  /** Morale, component satisfaction and transparent reasons (Living World G1). */
  morale?: PlayerMoraleDto | null;
  /** Most recent games first (up to 10). */
  recentGames: { gameId: string; date: string; opponentId: string; isHome: boolean; result: string; minutes: number; pts: number; reb: number; ast: number }[];
  id: string;
  name: string;
  teamId: string | null;
  positions: string[];
  birthDate: string | null;
  age: number | null;
  nationality: string[];
  heightIn: number | null;
  weightLb: number | null;
  college: string | null;
  draftYear: number | null;
  draftRound: number | null;
  draftPick: number | null;
  draftTeamId: string | null;
  undrafted: boolean;
  yos: number;
  archetype: string | null;
  archetypeSecondary: string | null;
  injuryStatus: string;
  attributes: { key: string; current: number; potential: number; quality: string }[];
  contract: {
    id: string;
    type: string;
    mechanism: string;
    signedDate: string;
    years: ContractYearDto[];
    options?: import('../offseason/types.js').OffseasonOptionDto[];
  } | null;
}

export interface DraftPickDto {
  id: string;
  draftYear: number;
  round: 1 | 2;
  originalOwnerId: string;
  currentOwnerId: string;
  /** Human-readable protection chain, e.g. "Top-8 protected; rolls to 2028 (top-8), then 2029 & 2030 2nds". */
  protection: string | null;
  frozen: boolean;
  /** Second Apron drop to #30 (B8): permanently placed last in round 1 and untradeable. Read-only. */
  lockedToEnd: boolean;
}

export interface TeamPicksDto {
  teamId: string;
  /** Picks the team owns (its own and acquired), by year then round. */
  owned: DraftPickDto[];
  /** The team's own picks currently held by others. */
  owedAway: DraftPickDto[];
}

export interface CapSheetRowDto {
  playerId: string;
  name: string;
  contractType: string;
  contractMechanism: string;
  /** Cap hit per season, keyed by season; 0 or missing when off the books. */
  hits: Record<number, number>;
  options: Record<number, string>;
  guarantees: Record<number, string>;
}

export interface CapSheetDto {
  team: TeamSummaryDto;
  seasons: number[];
  rows: CapSheetRowDto[];
  deadMoney: { playerId: string; name: string; season: number; amount: number; stretched: boolean }[];
  /** Team Salary per season (cba teamSalary, in-season rules). */
  totals: Record<number, number>;
  summary: {
    salary: number;
    status: string;
    capRoom: number;
    toTax: number;
    toApron1: number;
    toApron2: number;
    floorShortfall: number;
    luxuryTax: number;
  };
  exceptions: { type: string; amount: number; usableAmount: number }[];
}

// ── Season loop (M2) ────────────────────────────────────────────────────────

export interface StandingRowDto {
  teamId: string;
  city: string;
  name: string;
  conference: string;
  division: string;
  wins: number;
  losses: number;
  pct: number;
  /** Games behind the conference leader. */
  gb: number;
  home: string;
  away: string;
  conf: string;
  div: string;
  last10: string;
  /** "W3" / "L2"; empty before the first game. */
  streak: string;
  ppg: number;
  oppg: number;
  diff: number;
  /** Per-100-possession ratings from team season stats; null before the first game. */
  ortg: number | null;
  drtg: number | null;
  netRtg: number | null;
  pace: number | null;
  /** Conference seed 1–15. */
  seed: number;
}

export interface StandingsDto {
  season: number;
  date: string;
  conferences: { name: string; rows: StandingRowDto[] }[];
}

export interface ScheduleGameDto {
  id: string;
  date: string;
  homeTeamId: string;
  awayTeamId: string;
  status: string;
  isCupGame: boolean;
  postseason: 'PLAY_IN' | 'PLAYOFFS' | null;
  homeScore: number | null;
  awayScore: number | null;
  periods: number | null;
}

export interface TeamScheduleDto {
  teamId: string;
  record: string;
  games: ScheduleGameDto[];
  /** League calendar dates for this season's postseason markers. */
  playInStart?: string;
  playoffsStart?: string;
  /** The saved date of Finals Game 1, once the matchup is scheduled. */
  finalsStart?: string;
  /** Last projected postseason calendar day. Individual Finals games use saved dates. */
  postseasonEnd?: string;
  finalsGames?: { id: string; date: string; number: number }[];
}

export interface BoxPlayerDto {
  playerId: string;
  profileAvailable?: false;
  name: string;
  started: boolean;
  minutes: number;
  pts: number; fgm: number; fga: number; fg3m: number; fg3a: number; ftm: number; fta: number;
  orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number;
  plusMinus: number;
  dnp: string | null;
}

export type { CoachingMarketDto, CoachingCandidate, CoachingIdentity } from '../coaching/ecosystemTypes.js';

export interface GameDto {
  /** Real imported finals may have no recorded box scores or replay. */
  sourceNote?: string;
  sourceUrl?: string;
  id: string;
  date: string;
  status: string;
  home: { teamId: string; city: string; name: string; score: number | null; lineScore: number[]; players: BoxPlayerDto[]; coachNote?: string };
  away: { teamId: string; city: string; name: string; score: number | null; lineScore: number[]; players: BoxPlayerDto[]; coachNote?: string };
  periods: number | null;
  /** League Cup game in the home arena (group play / home quarterfinal): the replay draws the home team's Cup court. */
  cupHomeCourt?: boolean;
}

export interface PlayByPlayDto {
  gameId: string;
  periods: number;
  homeTeamId: string;
  awayTeamId: string;
  events: PlayEvent[];
}

export interface InboxMessageDto {
  id: string;
  date: string;
  category: string;
  from: string;
  subject: string;
  body: string;
  read: boolean;
  gameId: string | null;
  deadlineReminder?: { href: string; deadline: string; kind: string; resolved: boolean; dismissed: boolean; expired?: boolean };
  coachingHref?: '/coaching';
  /** Hardship alerts: the managed team's roster panel. */
  rosterHref?: string;
}

export interface AdvanceResultDto {
  from: string;
  to: string;
  daysAdvanced: number;
  gamesPlayed: number;
  userGames: { gameId: string; date: string; home: string; away: string; homeScore: number; awayScore: number }[];
  stoppedReason: 'COMPLETED' | 'REGULAR_SEASON_END' | 'SEASON_COMPLETE' | 'USER_DECISIONS_PENDING';
  /** O5: the user stopped a long advance; every completed day is committed. */
  stoppedByUser?: boolean;
  weekRecap?: {
    injuries: { id: string; gameId: string; headline: string }[];
    rotation: { playerId: string; name: string; before: number; after: number }[];
    coachChanges: { id: string; date: string; reason: string }[];
  };
}

export interface AdvanceProgressDto {
  daysCompleted: number;
  targetDays: number | null;
}

export type AdvanceStreamEvent =
  | { type: 'progress'; progress: AdvanceProgressDto }
  | { type: 'result'; result: AdvanceResultDto }
  | { type: 'error'; message: string };

export interface PlayoffTeamDto {
  teamId: string;
  city: string;
  name: string;
  seed: number | null;
  wins: number;
}

export interface PlayoffSeriesDto {
  id: string;
  round: 'PLAY_IN_7_8' | 'PLAY_IN_9_10' | 'PLAY_IN_FINAL' | 'R1' | 'R2' | 'CONF_FINALS' | 'FINALS';
  roundLabel: string;
  conference: 'EAST' | 'WEST' | null;
  slot: number;
  bestOf: number;
  /** Not yet created series show the known side(s) or a projection; `null` = to be decided. */
  started: boolean;
  high: PlayoffTeamDto | null;
  low: PlayoffTeamDto | null;
  winnerTeamId: string | null;
  mvp?: { type: 'ECF_MVP' | 'WCF_MVP'; playerId: string; name: string; label: string; model: string | null };
  mvpUnavailable?: string;
  summary: string;
  games: { id: string; number: number; date: string; status: string; homeTeamId: string; awayTeamId: string; homeScore: number | null; awayScore: number | null }[];
}

export interface DraftLotteryDto {
  season: number;
  draftYear: number;
  lotteryDate: string;
  userTeamId: string | null;
  status: 'WAITING_FOR_FIELD' | 'SCHEDULED' | 'COMPLETE';
  /** Present when save data prevents the draw; the lottery stays unresolved. */
  blockedReason?: string;
  seeds: { teamId: string; name: string; seed: number; combinations: number; wins: number; losses: number; pickNumber: number }[];
  /** `blockedReason` is present when saved rights cannot be resolved safely (every pick stays PENDING). */
  rights: { status: 'WAITING_FOR_LOTTERY' | 'MISSING_SOURCE' | 'PARTIAL' | 'COMPLETE'; resolved: number; pending: number; blockedReason?: string };
  /** Original-team positions; unresolved linked conditions retain their recorded holders. */
  firstRound: { pickNumber: number; originalOwnerId: string; originalTeamName: string; currentOwnerId: string; currentTeamName: string; protection: string | null; rightsStatus: 'OWNED' | 'CONVEYED' | 'RETAINED' | 'PENDING'; rightsReason: string }[];
}

export interface PlayoffsDto {
  season: number;
  stage: 'REGULAR_SEASON' | 'PLAY_IN' | 'PLAYOFFS' | 'COMPLETE';
  /** True while the regular season is still on: the bracket is "if the season ended today". */
  projected: boolean;
  championId: string | null;
  userTeamId: string | null;
  series: PlayoffSeriesDto[];
}

export interface GamePlanPlayerDto {
  playerId: string;
  name: string;
  positions: string[];
  overall: number | null;
  injuryStatus: string;
  available: boolean;
  twoWay: boolean;
  /** The standing plan (the staff's default when the rotation is on auto). */
  role: 'STARTER' | 'ROTATION' | 'DNP_CD';
  targetMinutes: number;
  /** What the engine will actually use tonight after injuries. */
  tonightMinutes: number;
  tonightStarter: boolean;
  seasonMpg: number | null;
}

export interface GamePlanDto {
  coachBoard?: import('../coaching/delegation.js').CoachBoard;
  teamId: string;
  editable: boolean;
  /** True when the coaching staff sets the rotation. */
  auto: boolean;
  tactics: import('../save/gamePlan.js').GamePlanTactics;
  /** What the head coach does when a clutch policy is left on Coach decides. */
  coachClutch: import('@nba/engine').CoachClutchTendencies;
  players: GamePlanPlayerDto[];
  /** Season team context for the tactics panel. */
  teamStats: { pace: number | null; threeRate: number | null; ortg: number | null; drtg: number | null };
}

/** Phase 6 development plan for one team (GET /api/teams/:id/development). Only public ratings appear. */
export interface TeamDevelopmentDto {
  teamId: string;
  editable: boolean;
  season: number;
  affiliate: { name: string; city: string; source: string } | null;
  practice: {
    level: 'LIGHT' | 'NORMAL' | 'HEAVY';
    options: { level: 'LIGHT' | 'NORMAL' | 'HEAVY'; development: number; injury: number; backToBackFreshness: number }[];
  };
  camps: {
    auto: boolean;
    slots: number;
    picks: { playerId: string; focus: string }[];
    foci: { focus: string; attributes: string[] }[];
  };
  mentorships: { auto: boolean; capacity: number; pairs: { mentorId: string; menteeId: string }[] };
  gLeague: { open: boolean; maxAssigned: number; minStandard: number; window: { start: string; end: string } };
  players: {
    id: string;
    name: string;
    age: number | null;
    yos: number;
    slotType: string;
    overall: number | null;
    injured: boolean;
    mentorEligible: boolean;
    menteeEligible: boolean;
    gLeagueEligible: boolean;
    /** P10-1: injured standard player who may opt into a rehab assignment. */
    gLeagueRehabEligible: boolean;
    gLeagueAssigned: boolean;
    gLeagueWeeks: number;
  }[];
  /** Your team only: what last offseason's camps and mentorships added (rating points across the group). */
  /** P10-9 targeted training (user team edits; badge goals are unlock-only: Phase 9 badges have no tiers). */
  training: {
    slots: number;
    baselineFactor: number;
    programs: { program: string; attributes: string[]; badge: string | null }[];
    rows: { playerId: string; program: string; since: string; weeks: number; points: number; badgeMet: boolean | null; missing: { key: string; need: number; have: number }[]; unlockedOn: string | null }[];
  };
  lastOffseason: { season: number; camps: { playerId: string; focus: string; points: number }[]; mentorships: { mentorId: string; menteeId: string; points: number }[] } | null;
}

export interface PlayerSeasonStatsDto {
  season: number;
  gp: number;
  gs: number;
  mpg: number;
  ppg: number;
  rpg: number;
  apg: number;
  spg: number;
  bpg: number;
  topg: number;
  fgPct: number | null;
  fg3Pct: number | null;
  ftPct: number | null;
  tsPct: number | null;
}
export type { DraftBoardDto, DraftRoomDto, DraftRoomPick, PublicProspect } from '../draft/types.js';
export type { DraftSelection, SimulateMode, SimulateResult } from '../draft/select.js';
export type { DraftBlocker } from '../draft/types.js';
export type { AssignmentDto, RangeDto, ScoutDto, ScoutingBoardEntryDto, ScoutingDto } from '../draft/scouting/service.js';
export type { UserBoardDto, SaveBoardInput } from '../draft/scouting/boards.js';
export type { MockDraftDto, MockPickDto } from '../draft/scouting/mocks.js';
export type { MedicalViewDto, ProspectMedicalDto } from '../draft/scouting/medical.js';
export type { CareerTier, CompDto } from '../draft/scouting/projection.js';
export type { LeagueStatsDto, LeagueStatsRowDto, LeagueStatsSeasonType } from '../stats/leagueStats.js';
export type { AwardRaceDto, EligibilityPace, RaceAward, RaceEntryDto } from '../awards/awardRace.js';
export type { CpuRookieResult, DraftRightDto, DraftRightsDto, DraftRightStatus, RookieSigning, RookieTermsDto } from '../draft/rookies.js';

// Offseason (readiness + team-option decisions) DTOs live beside their service.
export type { SeasonTaxDto } from '../offseason/seasonTaxAssessment.js';
export type {
  OffseasonBlocker,
  OffseasonDto,
  OffseasonOptionDto,
  OffseasonReadiness,
  OptionDecisionResponseDto,
  OptionDecisionResult,
  FaMechanism,
  FaOfferDto,
  FreeAgencyDto,
  FreeAgentDto,
  NextSeasonFinancialsDto,
  OfferSheetDto,
  IncomingOfferSheetDto,
  OffseasonCalendarDto,
  QualifyingOfferDto,
} from '../offseason/types.js';
export type { OffseasonAdvanceMode } from '../offseason/calendar.js';
export type { HistoricalOptionInput } from '../offseason/historicalOptions.js';
export type { CapPlanInput } from '../offseason/capPlan.js';
export type CapPlanDto = ReturnType<typeof import('../offseason/capPlan.js').capPlanView>;
export type CapPlanResultDto = ReturnType<typeof import('../offseason/capPlan.js').calculateCapPlan>;
export type HistoricalOptionsDto = ReturnType<typeof import('../offseason/historicalOptions.js').historicalOptionView>;

// User roster actions (work-queue Item 8: waive).
export type { TeamWaiveOptionsDto, WaiveDeadMoneyDto, WaiveErrorCode, WaiveOptionDto, WaivePreviewDto, WaiveResultDto, WaiveYearDto } from '../roster/waive.js';
/** Read-only ordinary veteran extension slice. Server owns evidence and simulation clock. */
export type OwnTeamExtensionsDto = ReturnType<typeof import('../contracts/extensionReadService.js').readExtensions>;
export type ExtensionDeskDto = ReturnType<typeof import('../extensions/routes.js').extensionDesk>;
export type AllStarViewDto = ReturnType<typeof import('../allStar/selection.js').allStarPage>;
export type PlayerPromisesDto = ReturnType<typeof import('../contracts/contractPromises.js').playerPromiseView>;
export type ExtensionPreviewDto = ReturnType<typeof import('../contracts/extensionReadService.js').previewExtension>;
export type { FrontOfficeDraftDto, FrontOfficeTasksDto, MedicalLink, RotationReviewTask } from '../frontOffice/rotationReview.js';
export type FaOfferPreviewDto = ReturnType<typeof import('../offseason/freeAgency.js').previewOffer>;
export type AffordableFaOfferDto = ReturnType<typeof import('../offseason/freeAgency.js').fitAffordableOffer>;
export interface ExtensionPreviewInput {
  playerId:string;
  contractId:string;
  expectedVersion:string;
  firstSeason:number;
  salaries:number[];
}
export interface ExtensionSubmitInput extends ExtensionPreviewInput { idempotencyKey:string; }
export type ExtensionOfferResultDto = ReturnType<typeof import('../contracts/extensionOfferService.js').submitExtensionOffer>;
export type ExtensionWithdrawalResultDto = ReturnType<typeof import('../contracts/extensionOfferService.js').withdrawExtensionOffer>;

export type { GmProfileDto, GmLedgerRow } from '../franchise/gmProfile.js';
export type { HistoryArchiveDto } from '../history/archive.js';
export interface FranchiseMuseumDto {
  baseline: import('../history/leagueHistoryBaseline.js').LeagueHistoryBaseline['franchises'][number] | null;
  baselineContext: Pick<import('../history/leagueHistoryBaseline.js').LeagueHistoryBaseline, 'baselineVersion' | 'throughSeason' | 'cutoffDate' | 'sources' | 'leagueRestrictions' | 'conferenceTitlePolicy'> | null;
  history: import('../history/franchiseHistory.js').FranchiseHistory;
  rafters: import('../history/jerseyRetirement.js').JerseyCeremony[];
  people: Record<string, { name: string; isPlayer: boolean }>;
  cupTitles: number[];
  inProgressSeason?: number | null;
}
export type { PlayerAccoladesDto } from '../history/playerAccolades.js';
export type { MarketTag, TradeMarketDto } from '../trades/market.js';
export type { OfferDeliveryDto } from '../trades/offerDelivery.js';
export type { FinderAsset, TradeFinderInput, TradeFinderDto } from '../trades/finder.js';
export type { WarRoomBid, WarRoomDto } from '../trades/warRoom.js';
export type { GmMovesDto } from '../franchise/gmMoves.js';
export type { ExecutiveProfileDto } from '../executive/store.js';
export type { ExecutiveIdentity, ExecutiveLevel, GmStyle, AvatarPreset, AcademyLessonId } from '../executive/meta.js';
export type { MediaFeedDto, MediaPost, MediaPersona } from '../media/feed.js';
export type { CupDto } from '../cup/view.js';
export type { TeamChemistryDto } from '../chemistry/service.js';
export type { PlayerStatsDto, PlayerStatLine, PlayerStatsSplit } from '../stats/playerStats.js';
export type { CourtEvent, CourtReplayDto } from '../court/events.js';
export type { RivalriesDto } from '../rivalries/ledger.js';
export type { AgencyRelationsDto } from '../agencies/service.js';
/** Free-agent market for the current cap year (players left unsigned by the offseason) and its signing preview. */
export type FreeAgentMarketDto = ReturnType<typeof import('../roster/freeAgentSigning.js').freeAgentMarketView>;
export type FreeAgentSigningPreviewDto = ReturnType<typeof import('../roster/freeAgentSigning.js').previewFreeAgentSigning>;
