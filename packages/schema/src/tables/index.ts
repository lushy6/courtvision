import { is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as activeLists from './activeLists.js';
import * as ai from './ai.js';
import * as awards from './awards.js';
import * as competition from './competition.js';
import * as contracts from './contracts.js';
import * as draft from './draft.js';
import * as extensions from './extensions.js';
import * as franchise from './franchise.js';
import * as games from './games.js';
import * as league from './league.js';
import * as misc from './misc.js';
import * as people from './people.js';
import * as picks from './picks.js';
import * as staff from './staff.js';
import * as trades from './trades.js';
import * as rivalries from './rivalries.js';
import * as agencyRelations from './agencyRelations.js';
import * as namespaces from './namespaces.js';

export * from './activeLists.js';
export * from './ai.js';
export * from './awards.js';
export * from './competition.js';
export * from './contracts.js';
export * from './draft.js';
export * from './extensions.js';
export * from './franchise.js';
export * from './games.js';
export * from './league.js';
export * from './misc.js';
export * from './people.js';
export * from './picks.js';
export * from './staff.js';
export * from './trades.js';
export * from './rivalries.js';
export * from './agencyRelations.js';
export * from './namespaces.js';

/** Drizzle schema object (pass to `drizzle(client, { schema })`). */
export const schema = {
  ...league,
  ...people,
  ...staff,
  ...franchise,
  ...picks,
  ...trades,
  ...contracts,
  ...extensions,
  ...competition,
  ...games,
  ...draft,
  ...ai,
  ...awards,
  ...misc,
  ...activeLists,
  ...rivalries,
  ...agencyRelations,
  ...namespaces,
};

/** Every table, in a stable module order (used by `createSchema`). */
export const allTables: readonly SQLiteTable[] = (Object.values(schema) as unknown[]).filter((v): v is SQLiteTable =>
  is(v, SQLiteTable),
);
