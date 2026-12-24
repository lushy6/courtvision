import { blob, index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, num, ref, seasonCol } from '../columns.js';
import {
  COMMAND_TYPES,
  DEFENSE_BASES,
  EVENT_TYPES,
  FOUL_TROUBLE_POLICIES,
  FOUL_TYPES,
  GAME_STATUSES,
  OFFENSIVE_SYSTEMS,
  OPENNESS_LEVELS,
  PLAY_TYPES,
  PNR_COVERAGES,
  PRESS_TYPES,
  REBOUND_STRATEGIES,
  REBOUND_TYPES,
  ROTATION_ROLES,
  SEASON_TYPES,
  SHOT_TYPES,
  SHOT_ZONES,
  SHOT_ZONES_DETAILED,
  TEMPOS,
  TURNOVER_TYPES,
  type CommandType,
  type OffensiveSystem,
  type PlayType,
  type Position,
  type RotationRole,
  type ShotZone,
} from '../enums.js';
import { leagueEnvironment, team } from './league.js';
import { player } from './people.js';
import { staff } from './staff.js';

/** `engine` / games & stats tables (R3 Data Model, MASTER_SPEC §6.2). Clock values are deciseconds (C19). */

/** Core box-score counting columns, shared by player/team/season tables. */
const boxCols = () => ({
  pts: int('pts').notNull(),
  fgm: int('fgm').notNull(),
  fga: int('fga').notNull(),
  fg3m: int('fg3m').notNull(),
  fg3a: int('fg3a').notNull(),
  ftm: int('ftm').notNull(),
  fta: int('fta').notNull(),
  orb: int('orb').notNull(),
  drb: int('drb').notNull(),
  ast: int('ast').notNull(),
  stl: int('stl').notNull(),
  blk: int('blk').notNull(),
  tov: int('tov').notNull(),
  pf: int('pf').notNull(),
});

export type ZoneSplits = Partial<Record<ShotZone, { fga: number; fgm: number }>>;
export type PlayTypeSplits = Partial<Record<PlayType, { poss: number; pts: number; fga: number; tov: number }>>;

export const game = sqliteTable(
  'game',
  {
    id: idPk(),
    season: seasonCol().notNull(),
    seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
    date: isoDate('date').notNull(),
    homeTeamId: ref('home_team_id')
      .notNull()
      .references(() => team.id),
    awayTeamId: ref('away_team_id')
      .notNull()
      .references(() => team.id),
    neutralSite: bool('neutral_site').notNull(),
    status: enumCol('status', GAME_STATUSES).notNull(),
    isPlayoffs: bool('is_playoffs').notNull(),
    seriesId: ref('series_id'),
    gameNumberInSeries: int('game_number_in_series'),
    isCupGame: bool('is_cup_game').notNull(),
    homeScore: int('home_score'),
    awayScore: int('away_score'),
    /** 4 + OT count */
    periods: int('periods'),
    lineScore: json<{ home: number[]; away: number[] }>('line_score'),
    engineVersion: ref('engine_version'),
    /** Full PBP stored only when true (§3.3). */
    userInvolved: bool('user_involved').notNull(),
    attendance: int('attendance'),
    refereeCrewStrictness: num('referee_crew_strictness'),
  },
  (t) => [
    index('game_date_idx').on(t.date),
    index('game_home_season_idx').on(t.homeTeamId, t.season),
    index('game_away_season_idx').on(t.awayTeamId, t.season),
  ],
);

export interface StoredCommand {
  commandSeq: number;
  teamId: string;
  type: CommandType;
  payload: unknown;
  issuedAtEventSeq: number;
  appliedAtPossession: number;
  appliedAtBoundary: 'ACTION_START' | 'DBW' | 'LIVE_TIMEOUT';
  source: 'USER' | 'AI';
}

/** Everything needed to regenerate a game deterministically (§3.3, §3.4). */
export const gameSimInput = sqliteTable('game_sim_input', {
  gameId: ref('game_id')
    .primaryKey()
    .references(() => game.id, { onDelete: 'cascade' }),
  engineVersion: ref('engine_version').notNull(),
  /** uint32 */
  gameSeed: int('game_seed').notNull(),
  /** Roster + tactics + rotation plans + environment, compressed. */
  snapshot: blob('snapshot', { mode: 'buffer' }).notNull(),
  /** 'zstd' | 'none' */
  snapshotCodec: ref('snapshot_codec').notNull(),
  environmentId: ref('environment_id').references(() => leagueEnvironment.id),
  commandLog: json<StoredCommand[]>('command_log').notNull(),
});

/** Versioned game plan (R3 TeamTactics + R1 GamePlan). */
export const teamTactics = sqliteTable(
  'team_tactics',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    version: int('version').notNull(),
    /** Set for a per-game snapshot; null for the team's standing plan. */
    gameId: ref('game_id').references(() => game.id),
    offensiveSystem: enumCol('offensive_system', OFFENSIVE_SYSTEMS).notNull(),
    tempo: enumCol('tempo', TEMPOS).notNull(),
    actionWeights: json<Record<string, number>>('action_weights').notNull(),
    shotProfile: num('shot_profile').notNull(),
    reboundStrategy: enumCol('rebound_strategy', REBOUND_STRATEGIES).notNull(),
    huntMismatch: bool('hunt_mismatch').notNull(),
    focusPlayers: json<{ playerId: string; weight: number }[]>('focus_players').notNull(),
    avoidPlayers: json<{ playerId: string; weight: number }[]>('avoid_players').notNull(),
    pnrCoverage: enumCol('pnr_coverage', PNR_COVERAGES).notNull(),
    perPlayerCoverageOverride: json<Record<string, string>>('per_player_coverage_override'),
    defenseBase: enumCol('defense_base', DEFENSE_BASES).notNull(),
    press: enumCol('press', PRESS_TYPES).notNull(),
    pressTrigger: ref('press_trigger'),
    helpAggression: num('help_aggression').notNull(),
    physicality: num('physicality').notNull(),
    contestStyle: num('contest_style').notNull(),
    doubleTeamTargets: json<string[]>('double_team_targets').notNull(),
    matchupOverrides: json<{ defenderId: string; attackerId: string }[]>('matchup_overrides').notNull(),
    hidePlayerIds: json<string[]>('hide_player_ids').notNull(),
    lateGame: json<Record<string, unknown>>('late_game').notNull(),
    foulTroublePolicy: enumCol('foul_trouble_policy', FOUL_TROUBLE_POLICIES).notNull(),
    timeoutPolicy: json<{ stopRunThreshold: number; saveForLateGame: number }>('timeout_policy').notNull(),
    activeFrom: isoDate('active_from').notNull(),
    activeTo: isoDate('active_to'),
  },
  (t) => [uniqueIndex('team_tactics_team_version_uq').on(t.teamId, t.version)],
);

export interface RotationEntry {
  playerId: string;
  role: RotationRole;
  targetMinutes: number;
  restThreshold: number;
  closingLineup: boolean;
  startingSlot?: Position;
}

export const rotationPlan = sqliteTable(
  'rotation_plan',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    /** null = standing template */
    gameId: ref('game_id').references(() => game.id),
    entries: json<RotationEntry[]>('entries').notNull(),
    /** Optional explicit minute-by-minute chart: grid[minute] = 5 player ids. */
    grid: json<string[][]>('grid'),
    autoSubs: bool('auto_subs').notNull(),
    updatedAt: isoDate('updated_at').notNull(),
  },
  (t) => [index('rotation_plan_team_idx').on(t.teamId)],
);

export const matchupPlan = sqliteTable(
  'matchup_plan',
  {
    id: idPk(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    gameId: ref('game_id').references(() => game.id),
    seriesId: ref('series_id'),
    assignments: json<Record<string, string>>('assignments').notNull(),
    targets: json<{ hide: string[]; hunt: string[] }>('targets').notNull(),
  },
  (t) => [index('matchup_plan_team_idx').on(t.teamId)],
);

/** AI coaching tendencies (R3 CoachProfile), 1:1 with a coach staff row. */
export const coachProfile = sqliteTable('coach_profile', {
  staffId: ref('staff_id')
    .primaryKey()
    .references(() => staff.id, { onDelete: 'cascade' }),
  rotationDepth: int('rotation_depth').notNull(),
  staggerStars: bool('stagger_stars').notNull(),
  foulTroublePolicy: enumCol('foul_trouble_policy', FOUL_TROUBLE_POLICIES).notNull(),
  timeoutAggressiveness: num('timeout_aggressiveness').notNull(),
  hackAggressiveness: num('hack_aggressiveness').notNull(),
  preferredSystems: json<OffensiveSystem[]>('preferred_systems').notNull(),
  adaptivity: num('adaptivity').notNull(),
});

/** Play-by-play, user games only (§3.3). PK = (game_id, seq). */
export const playEvent = sqliteTable(
  'play_event',
  {
    gameId: ref('game_id')
      .notNull()
      .references(() => game.id, { onDelete: 'cascade' }),
    seq: int('seq').notNull(),
    possessionId: int('possession_id').notNull(),
    chanceIndex: int('chance_index').notNull(),
    period: int('period').notNull(),
    clockDs: int('clock_ds').notNull(),
    shotClockDs: int('shot_clock_ds'),
    type: enumCol('type', EVENT_TYPES).notNull(),
    subtype: ref('subtype'),
    offTeamId: ref('off_team_id'),
    defTeamId: ref('def_team_id'),
    /** primary, secondary, defender, blocker, stealer, fouler, fouledPlayer, rebounder, subIn, subOut */
    actors: json<Record<string, string>>('actors').notNull(),
    foulType: enumCol('foul_type', FOUL_TYPES),
    turnoverType: enumCol('turnover_type', TURNOVER_TYPES),
    reboundType: enumCol('rebound_type', REBOUND_TYPES),
    ft: json<{ attempt: number; of: number; made: boolean; technical: boolean }>('ft'),
    scoreHome: int('score_home').notNull(),
    scoreAway: int('score_away').notNull(),
    winProbHome: num('win_prob_home'),
    textKey: ref('text_key').notNull(),
    textParams: json<Record<string, string | number>>('text_params'),
    flags: int('flags').notNull(),
    shotEventId: ref('shot_event_id'),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.seq] })],
);

export const shotEvent = sqliteTable(
  'shot_event',
  {
    id: idPk(),
    gameId: ref('game_id')
      .notNull()
      .references(() => game.id, { onDelete: 'cascade' }),
    season: seasonCol().notNull(),
    eventSeq: int('event_seq').notNull(),
    possessionId: int('possession_id').notNull(),
    period: int('period').notNull(),
    clockDs: int('clock_ds').notNull(),
    shotClockDs: int('shot_clock_ds'),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    shooterId: ref('shooter_id')
      .notNull()
      .references(() => player.personId),
    assisterId: ref('assister_id').references(() => player.personId),
    primaryDefenderId: ref('primary_defender_id').references(() => player.personId),
    blockerId: ref('blocker_id').references(() => player.personId),
    x: num('x').notNull(),
    y: num('y').notNull(),
    distFt: num('dist_ft').notNull(),
    zone: enumCol('zone', SHOT_ZONES).notNull(),
    zoneDetailed: enumCol('zone_detailed', SHOT_ZONES_DETAILED).notNull(),
    shotType: enumCol('shot_type', SHOT_TYPES).notNull(),
    playType: enumCol('play_type', PLAY_TYPES).notNull(),
    openness: enumCol('openness', OPENNESS_LEVELS).notNull(),
    made: bool('made').notNull(),
    blocked: bool('blocked').notNull(),
    fouled: bool('fouled').notNull(),
    points: int('points').notNull(),
    pMake: num('p_make').notNull(),
    xPts: num('x_pts').notNull(),
    isPutback: bool('is_putback').notNull(),
    isTransition: bool('is_transition').notNull(),
    isClutch: bool('is_clutch').notNull(),
    isGarbage: bool('is_garbage').notNull(),
    isCatchAndShoot: bool('is_catch_and_shoot').notNull(),
  },
  (t) => [index('shot_event_game_idx').on(t.gameId), index('shot_event_shooter_season_idx').on(t.shooterId, t.season)],
);

export const playerGameLog = sqliteTable(
  'player_game_log',
  {
    gameId: ref('game_id')
      .notNull()
      .references(() => game.id, { onDelete: 'cascade' }),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    /** Denormalized from game for the §6.3 hot path (playerId, season). */
    season: seasonCol().notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    opponentId: ref('opponent_id')
      .notNull()
      .references(() => team.id),
    isHome: bool('is_home').notNull(),
    started: bool('started').notNull(),
    role: enumCol('role', ROTATION_ROLES).notNull(),
    secondsPlayedDs: int('seconds_played_ds').notNull(),
    dnpReason: ref('dnp_reason'),
    ...boxCols(),
    plusMinus: int('plus_minus').notNull(),
    zoneSplits: json<ZoneSplits>('zone_splits'),
    playTypeSplits: json<PlayTypeSplits>('play_type_splits'),
    /** foulsDrawn, andOnes, chargesDrawn, potentialAst, deflections, contests, blocksAgainst, techs, flagrants */
    extras: json<Record<string, number>>('extras'),
    onCourtTeamPoss: int('on_court_team_poss').notNull(),
    onCourtOppPoss: int('on_court_opp_poss').notNull(),
    onCourtPtsFor: int('on_court_pts_for').notNull(),
    onCourtPtsAgainst: int('on_court_pts_against').notNull(),
    xPtsGenerated: num('x_pts_generated'),
    xPtsAllowed: num('x_pts_allowed'),
    energyStart: num('energy_start'),
    energyEnd: num('energy_end'),
    minEnergy: num('min_energy'),
    fouledOut: bool('fouled_out').notNull(),
    injuredInGame: bool('injured_in_game').notNull(),
    /** clutchSeconds, clutchPts, clutchFga, clutchFgm, garbageSeconds, garbagePts */
    clutchGarbage: json<Record<string, number>>('clutch_garbage'),
    gameScore: num('game_score'),
  },
  (t) => [
    primaryKey({ columns: [t.gameId, t.playerId] }),
    index('player_game_log_player_season_idx').on(t.playerId, t.season),
  ],
);

export const teamGameLog = sqliteTable(
  'team_game_log',
  {
    gameId: ref('game_id')
      .notNull()
      .references(() => game.id, { onDelete: 'cascade' }),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    isHome: bool('is_home').notNull(),
    ...boxCols(),
    possessionsExact: int('possessions_exact').notNull(),
    possessionsEstimate: num('possessions_estimate').notNull(),
    chances: int('chances').notNull(),
    teamRebounds: int('team_rebounds').notNull(),
    timeoutsUsed: int('timeouts_used').notNull(),
    teamFoulsByPeriod: json<number[]>('team_fouls_by_period').notNull(),
    /** fastBreakPts, secondChancePts, ptsOffTo, paintPts, benchPts, largestLead, leadChanges, timesTied, transitionPoss, transitionPts */
    extras: json<Record<string, number>>('extras'),
    zoneSplits: json<ZoneSplits>('zone_splits'),
    playTypeSplits: json<PlayTypeSplits>('play_type_splits'),
    lineScore: json<number[]>('line_score').notNull(),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.teamId] }), index('team_game_log_team_season_idx').on(t.teamId, t.season)],
);

/** Per-side stint counting stats. */
export interface StintSide {
  poss: number;
  pts: number;
  fga: number;
  fgm: number;
  fg3a: number;
  fg3m: number;
  fta: number;
  ftm: number;
  orb: number;
  drb: number;
  tov: number;
  stl: number;
  blk: number;
  pf: number;
}

export const lineupStint = sqliteTable(
  'lineup_stint',
  {
    gameId: ref('game_id')
      .notNull()
      .references(() => game.id, { onDelete: 'cascade' }),
    stintIndex: int('stint_index').notNull(),
    period: int('period').notNull(),
    startClockDs: int('start_clock_ds').notNull(),
    endClockDs: int('end_clock_ds').notNull(),
    secondsPlayedDs: int('seconds_played_ds').notNull(),
    homeLineupKey: ref('home_lineup_key').notNull(),
    awayLineupKey: ref('away_lineup_key').notNull(),
    homePlayerIds: json<string[]>('home_player_ids').notNull(),
    awayPlayerIds: json<string[]>('away_player_ids').notNull(),
    home: json<StintSide>('home').notNull(),
    away: json<StintSide>('away').notNull(),
    clutchDs: int('clutch_ds').notNull(),
    garbageDs: int('garbage_ds').notNull(),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.stintIndex] })],
);

/** Incremental aggregate per player × season × team × seasonType. */
export const playerSeasonStats = sqliteTable(
  'player_season_stats',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    season: seasonCol().notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
    gp: int('gp').notNull(),
    gs: int('gs').notNull(),
    secondsDs: int('seconds_ds').notNull(),
    ...boxCols(),
    plusMinus: int('plus_minus').notNull(),
    zoneSplits: json<ZoneSplits>('zone_splits'),
    playTypeSplits: json<PlayTypeSplits>('play_type_splits'),
    /** onPoss, onPtsFor, onPtsAgainst, offPoss, offPtsFor, offPtsAgainst */
    onOff: json<Record<string, number>>('on_off'),
    clutchGarbage: json<Record<string, number>>('clutch_garbage'),
    xPtsGenerated: num('x_pts_generated'),
    xPtsAllowed: num('x_pts_allowed'),
    extras: json<Record<string, number>>('extras'),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.season, t.teamId, t.seasonType] })],
);

/** Batch cache of advanced metrics (dirty flag + computedAt). */
export const playerSeasonAdvanced = sqliteTable(
  'player_season_advanced',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    season: seasonCol().notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
    dirty: bool('dirty').notNull(),
    computedAt: isoDate('computed_at'),
    tsPct: num('ts_pct'),
    efgPct: num('efg_pct'),
    usgPct: num('usg_pct'),
    ortg: num('ortg'),
    drtg: num('drtg'),
    obpm: num('obpm'),
    dbpm: num('dbpm'),
    bpm: num('bpm'),
    vorp: num('vorp'),
    ws: num('ws'),
    ws48: num('ws48'),
    /** AST%, ORB%, DRB%, TRB%, STL%, BLK%, TOV%, OWS, DWS, PER, RAPM_*, estPosition, ... */
    metrics: json<Record<string, number | string>>('metrics'),
    percentiles: json<Record<string, number>>('percentiles'),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.season, t.teamId, t.seasonType] })],
);

export const teamSeasonStats = sqliteTable(
  'team_season_stats',
  {
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    season: seasonCol().notNull(),
    seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
    gp: int('gp').notNull(),
    w: int('w').notNull(),
    l: int('l').notNull(),
    ...boxCols(),
    possessionsExact: int('possessions_exact').notNull(),
    possessionsEstimate: num('possessions_estimate').notNull(),
    /** Opponent counting stats mirror. */
    opp: json<Record<string, number>>('opp').notNull(),
    pace: num('pace'),
    ortg: num('ortg'),
    drtg: num('drtg'),
    netRtg: num('net_rtg'),
    fourFactors: json<Record<string, number>>('four_factors'),
    zoneSplits: json<ZoneSplits>('zone_splits'),
    playTypeSplits: json<PlayTypeSplits>('play_type_splits'),
    /** clutch record, home/road splits */
    splits: json<Record<string, unknown>>('splits'),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.season, t.seasonType] })],
);

export const lineupSeasonStats = sqliteTable(
  'lineup_season_stats',
  {
    season: seasonCol().notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    lineupKey: ref('lineup_key').notNull(),
    playerIds: json<string[]>('player_ids').notNull(),
    secondsDs: int('seconds_ds').notNull(),
    poss: int('poss').notNull(),
    ptsFor: int('pts_for').notNull(),
    ptsAgainst: int('pts_against').notNull(),
    fourFactors: json<Record<string, number>>('four_factors'),
  },
  (t) => [primaryKey({ columns: [t.season, t.teamId, t.lineupKey] })],
);

export const leagueSeasonAverages = sqliteTable('league_season_averages', {
  season: seasonCol().notNull(),
  seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
  pace: num('pace').notNull(),
  ortg: num('ortg').notNull(),
  ptsPerPoss: num('pts_per_poss').notNull(),
  ppg: num('ppg').notNull(),
  /** All §1.1 targets as observed, zone FG%/shares, play-type freq/PPP. */
  observed: json<Record<string, unknown>>('observed').notNull(),
  computedAt: isoDate('computed_at').notNull(),
}, (t) => [primaryKey({ columns: [t.season, t.seasonType] })]);

/** Permanent season-end rollup (retention policy §3.3). */
export const playerCareerSeason = sqliteTable(
  'player_career_season',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    season: seasonCol().notNull(),
    teamId: ref('team_id')
      .notNull()
      .references(() => team.id),
    seasonType: enumCol('season_type', SEASON_TYPES).notNull(),
    statline: json<Record<string, number>>('statline').notNull(),
    advanced: json<Record<string, number>>('advanced'),
    awards: json<string[]>('awards').notNull(),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.season, t.teamId, t.seasonType] })],
);
