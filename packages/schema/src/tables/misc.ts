import { index, sqliteTable } from 'drizzle-orm/sqlite-core';
import { bool, enumCol, idPk, int, isoDate, json, num, ref, seasonCol } from '../columns.js';
import { AWARD_TYPES, INBOX_CATEGORIES, INJURY_CLASSES, type AttributeKey } from '../enums.js';
import { team } from './league.js';
import { person, player } from './people.js';
import { game } from './games.js';

/** `health` (C14), `history` and `inbox` tables needed in early milestones. */

export const injury = sqliteTable(
  'injury',
  {
    id: idPk(),
    playerId: ref('player_id')
      .notNull()
      .references(() => player.personId),
    class: enumCol('class', INJURY_CLASSES).notNull(),
    bodyPart: ref('body_part').notNull(),
    gameId: ref('game_id').references(() => game.id),
    dateOccurred: isoDate('date_occurred').notNull(),
    expectedReturn: isoDate('expected_return'),
    actualReturn: isoDate('actual_return'),
    permanentEffects: json<Partial<Record<AttributeKey, number>>>('permanent_effects'),
    earlyReturnOverride: bool('early_return_override').notNull(),
  },
  (t) => [index('injury_player_idx').on(t.playerId, t.dateOccurred)],
);

export const award = sqliteTable(
  'award',
  {
    id: idPk(),
    season: seasonCol().notNull(),
    type: enumCol('type', AWARD_TYPES).notNull(),
    /** Team rank for ALL_* awards (1st/2nd/3rd) or vote rank; month for *_OF_MONTH. */
    rank: int('rank'),
    /** Player, coach or GM person id. */
    personId: ref('person_id')
      .notNull()
      .references(() => person.id),
    teamId: ref('team_id').references(() => team.id),
    votePoints: int('vote_points'),
    firstPlaceVotes: int('first_place_votes'),
    shareOfMax: num('share_of_max'),
  },
  (t) => [index('award_season_type_idx').on(t.season, t.type), index('award_person_idx').on(t.personId)],
);

/** FM-style hub every module emits to (§6.2). */
export const inboxMessage = sqliteTable(
  'inbox_message',
  {
    id: idPk(),
    date: isoDate('date').notNull(),
    category: enumCol('category', INBOX_CATEGORIES).notNull(),
    /** Display sender, e.g. "Owner", an agent's name. */
    from: ref('from').notNull(),
    fromPersonId: ref('from_person_id').references(() => person.id),
    subject: ref('subject').notNull(),
    body: ref('body').notNull(),
    actions: json<{ id: string; label: string; kind: string; payload?: unknown }[]>('actions').notNull(),
    read: bool('read').notNull(),
    resolved: bool('resolved').notNull(),
  },
  (t) => [index('inbox_message_date_idx').on(t.date)],
);
