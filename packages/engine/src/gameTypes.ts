import type { Position } from '@nba/schema/enums';
export type { StoredCommand } from '@nba/schema';
import type { StoredCommand } from '@nba/schema';
import type { ClutchGamePlanConfig, CoachClutchTendencies } from './clutchPolicies.js';
import type { CoachPerkTiers } from './coachPerks.js';

export type PnrHuntPolicy = 'NONE' | 'WEAKEST_PERIMETER_DEFENDER' | 'SLOW_FOOTED_BIG' | 'PLAYER_IN_FOUL_TROUBLE';
export type PnrCoverageScheme = 'DROP' | 'SWITCH_ALL' | 'BLITZ_AND_RECOVER' | 'ICE_SIDE_PNR' | 'HIGH_HEDGE';

/** Ordered by ATTRIBUTE_KEYS. Snapshot buffers are read-only inputs to the simulation. */
export interface PlayerSimView {
  playerId: string;
  name: string;
  positions: readonly Position[];
  heightIn: number;
  attrs: Int16Array;
  /** Precompiled PlayerBadgeBit flags; older snapshots derive them from attrs. */
  badgeMask?: number;
  freshness: number;
  available: boolean;
  /** Positive relative usage weight; threePointTendency is a probability in [0, 1]. */
  usage: number;
  threePointTendency: number;
}

export interface RotationPlan {
  players: { playerId: string; targetMinutes: number; starter: boolean }[];
}

/** Tactics wave 1. Every field is optional; absent or the first-listed neutral value must leave draws byte-identical. */
export type DefenseScheme = 'MAN' | 'ZONE_2_3' | 'MATCHUP_ZONE';
export type HelpPolicy = 'STANDARD' | 'LOW_MAN_TAG' | 'NAIL_HELP' | 'STAY_HOME';
export type Playbook = 'BALANCED' | 'HORNS' | 'FIVE_OUT' | 'CHICAGO' | 'SPAIN_PNR';
export type TransitionPolicy = 'STANDARD' | 'PUSH' | 'SET';
export type ReboundPolicy = 'NORMAL' | 'CRASH' | 'GET_BACK';

/** Wave 2: when a player in foul trouble sits. Absent and STANDARD are today's behaviour. */
export type FoulTroubleTactic = 'STANDARD' | 'CONSERVATIVE' | 'IGNORE';

export interface TeamTactics {
  /** 0.85–1.15; shot-selection adjustment is -0.2–0.2. */
  tempo: number;
  threePointBias: number;
  pnrHuntPolicy?: PnrHuntPolicy;
  pnrCoverageScheme?: PnrCoverageScheme;
  defenseScheme?: DefenseScheme;
  helpPolicy?: HelpPolicy;
  playbook?: Playbook;
  /** Isolation drives/perimeter touches by the top option attack the weakest defender. */
  isoHunt?: boolean;
  transitionPolicy?: TransitionPolicy;
  reboundPolicy?: ReboundPolicy;
  foulTroublePolicy?: FoulTroubleTactic;
  clutch?: ClutchGamePlanConfig;
  coachClutch?: CoachClutchTendencies;
}

export interface TeamSnapshot {
  id: string;
  name: string;
  players: readonly PlayerSimView[];
  tactics: TeamTactics;
  rotation: RotationPlan;
  /** Optional versioned simulation profile selected by the imported ratings source. */
  gameProfileId?: string;
}

export interface GameProfile {
  id: string;
  halfcourtBaseDs: number;
  halfcourtSpreadDs: number;
  turnoverIntercept: number;
  nonShootingFoulIntercept: number;
  makeIntercept: readonly [number, number, number, number];
  shootingFoulIntercept: readonly [number, number, number, number];
  threePointTendencyMultiplier: number;
  defensiveReboundWeight: number;
}

export interface GameSimInput {
  gameId: string;
  engineVersion: string;
  gameSeed: number;
  home: TeamSnapshot;
  away: TeamSnapshot;
  /** `playoffs` (P11-4c) enables the playoff possession effects; absent for regular-season games. */
  /** `chemistry` (P14-2: 0-100 per side) and `rivalryIntensity` (P14-3: 0-100) enable atmosphere effects; absent = none. */
  /** `coachPerks` (COACH-4: per-side perk tiers) enables coach skill-tree effects; absent = none. */
  env: { homeCourtAdvantage: number; playoffs?: boolean; chemistry?: { home?: number; away?: number }; rivalryIntensity?: number;
    fatigueRate?: number;
    coachPerks?: { home?: CoachPerkTiers; away?: CoachPerkTiers };
    /** Wave 2: 0 (settled) to 1 (everything is new) per side, the cost of recently changed schemes; absent = none. */
    familiarity?: { home?: number; away?: number } };
  commandLog?: StoredCommand[];
}

export interface BoxStats {
  pts: number;
  fgm: number;
  fga: number;
  fg3m: number;
  fg3a: number;
  ftm: number;
  fta: number;
  orb: number;
  drb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  pf: number;
}

export interface PlayerGameLog extends BoxStats {
  playerId: string;
  teamId: string;
  name: string;
  started: boolean;
  courtTimeDs: number;
  plusMinus: number;
  fouledOut: boolean;
}

export interface TeamGameLog extends BoxStats {
  teamId: string;
  possessions: number;
  teamRebounds: number;
  /** League Rule 3 exception when no eligible replacement remains. */
  foulLimitExceptions: number;
}

export type ShotZone = 'RIM' | 'PAINT' | 'MID' | 'THREE';
export interface ShotRecord {
  period: number;
  clockDs: number;
  shotClockDs: number;
  teamId: string;
  playerId: string;
  zone: ShotZone;
  made: boolean;
  blocked: boolean;
  points: number;
}

export type PlayEventType =
  | 'PERIOD_START'
  | 'SHOT'
  | 'FREE_THROW'
  | 'TURNOVER'
  | 'REBOUND'
  | 'FOUL'
  | 'SUBSTITUTION'
  | 'TIMEOUT'
  | 'TACTIC_CHANGE'
  | 'INBOUND_TOUCH'
  | 'PERIOD_END'
  | 'GAME_END';

export interface PlayEvent {
  index: number;
  period: number;
  clockDs: number;
  shotClockDs: number;
  type: PlayEventType;
  teamId: string;
  playerId?: string | undefined;
  secondaryPlayerId?: string | undefined;
  points: number;
  homeScore: number;
  awayScore: number;
  description: string;

  // Structured event attributes for pure observation and reconciliation:
  zone?: ShotZone | undefined;
  made?: boolean | undefined;
  blocked?: boolean | undefined;
  action?: ('TRANSITION' | 'PUTBACK' | 'POST' | 'DRIVE' | 'PERIMETER' | 'PNR' | 'OFF_BALL_SCREEN' | 'HANDOFF') | undefined;
  assisterId?: string | undefined;
  blockerId?: string | undefined;

  attempt?: number | undefined;
  ofAttempts?: number | undefined;
  technical?: boolean | undefined;

  reboundType?: ('OFFENSIVE' | 'DEFENSIVE') | undefined;

  turnoverType?: ('BALL_HANDLING' | 'OFFENSIVE_FOUL' | 'SHOT_CLOCK_VIOLATION') | undefined;
  stolen?: boolean | undefined;
  stealerId?: string | undefined;

  foulType?: ('PERSONAL' | 'SHOOTING' | 'OFFENSIVE' | 'TECHNICAL' | 'DEFENSIVE_SHORTAGE') | undefined;
  fouledPlayerId?: string | undefined;
  isOffensive?: boolean | undefined;
  isShooting?: boolean | undefined;

  subInId?: string | undefined;
  subOutId?: string | undefined;
  lineup?: string[] | undefined;
  lineupHome?: string[] | undefined;
  lineupAway?: string[] | undefined;

  timeoutType?: ('FULL' | '20SEC') | undefined;
  tactics?: TeamTactics | undefined;
}

export interface LineupStint {
  teamId: string;
  period: number;
  startClockDs: number;
  endClockDs: number;
  playerIds: string[];
  pointsFor: number;
  pointsAgainst: number;
}

export interface GameResult {
  gameId: string;
  engineVersion: string;
  seed: number;
  homeTeamId: string;
  awayTeamId: string;
  periods: number;
  durationDs: number;
  box: { homeScore: number; awayScore: number; periodScores: { period: number; home: number; away: number }[] };
  teamLogs: TeamGameLog[];
  playerLogs: PlayerGameLog[];
  stints: LineupStint[];
  shots: ShotRecord[];
  events?: PlayEvent[];
  energyEnd: { playerId: string; energy: number }[];
  commandLog?: StoredCommand[] | undefined;
}

export interface SimulateGameOptions { sink: 'stats' | 'full'; seed: number }
