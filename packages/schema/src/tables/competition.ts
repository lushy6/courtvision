import { index, primaryKey, sqliteTable, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, json, ref, seasonCol } from '../columns.js';
import { CONFERENCES } from '../enums.js';
import { season, team } from './league.js';
import { player } from './people.js';

/** League-rules competition tables listed under `cba` in §6.2 (lottery, League Cup, playoffs, 65-game rule). */

export const lotteryResult = sqliteTable('lottery_result', {
  season: seasonCol()
    .primaryKey()
    .references(() => season.season),
  /** Team ids by lottery seed 1..14. */
  seeds: json<string[]>('seeds').notNull(),
  /** Combination counts per seed (out of 1000). */
  combos: json<number[]>('combos').notNull(),
  /** Drawn four-ball combinations, in order. */
  draws: json<number[][]>('draws').notNull(),
  /** Final team order for picks 1..14. */
  finalOrder: json<string[]>('final_order').notNull(),
  tieBreaks: json<{ teamIds: string[]; winnerId: string; method: string }[]>('tie_breaks').notNull(),
});

export const cupGroup = sqliteTable(
  'cup_group',
  {
    id: idPk(),
    season: seasonCol()
      .notNull()
      .references(() => season.season),
    groupCode: ref('group_code').notNull(),
    conference: enumCol('conference', CONFERENCES).notNull(),
    teamIds: json<string[]>('team_ids').notNull(),
    gameIds: json<string[]>('game_ids').notNull(),
    standings: json<{ teamId: string; w: number; l: number; pointDiff: number; pointsFor: number }[]>(
      'standings',
    ).notNull(),
    tiebreakSteps: json<string[]>('tiebreak_steps').notNull(),
    advancedTeamId: ref('advanced_team_id').references(() => team.id),
    wildcard: bool('wildcard').notNull(),
  },
  (t) => [uniqueIndex('cup_group_season_code_uq').on(t.season, t.groupCode)],
);

/**
 * Playoff, Play-In and Cup knockout series (R2 PlayoffBracket). Play-In and Cup
 * knockout games are single-game series (`best_of` = 1).
 */
export const playoffSeries = sqliteTable(
  'playoff_series',
  {
    id: idPk(),
    season: seasonCol()
      .notNull()
      .references(() => season.season),
    /** e.g. PLAY_IN_7_8, PLAY_IN_9_10, PLAY_IN_FINAL, R1, R2, CONF_FINALS, FINALS, CUP_QF, CUP_SF, CUP_FINAL */
    round: ref('round').notNull(),
    conference: enumCol('conference', CONFERENCES),
    highSeedTeamId: ref('high_seed_team_id')
      .notNull()
      .references(() => team.id),
    lowSeedTeamId: ref('low_seed_team_id')
      .notNull()
      .references(() => team.id),
    highSeed: int('high_seed'),
    lowSeed: int('low_seed'),
    bestOf: int('best_of').notNull(),
    /** e.g. "2-2-1-1-1" */
    format: ref('format').notNull(),
    gameIds: json<string[]>('game_ids').notNull(),
    highWins: int('high_wins').notNull(),
    lowWins: int('low_wins').notNull(),
    winnerTeamId: ref('winner_team_id').references(() => team.id),
  },
  (t) => [index('playoff_series_season_idx').on(t.season, t.round)],
);

/** 65-game rule (C12, C15), owned by the league rules module. */
export const awardEligibility = sqliteTable(
  'award_eligibility',
  {
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    season: seasonCol().notNull(),
    gamesQualifying: int('games_qualifying').notNull(),
    nearMissGames: int('near_miss_games').notNull(),
    exceptionsApplied: json<string[]>('exceptions_applied').notNull(),
    eligible: bool('eligible').notNull(),
  },
  (t) => [primaryKey({ columns: [t.playerId, t.season] })],
);
