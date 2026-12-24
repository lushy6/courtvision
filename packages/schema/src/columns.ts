import { integer, real, text } from 'drizzle-orm/sqlite-core';

/**
 * Column helpers that encode the save-file conventions (MASTER_SPEC §6, C19):
 * TEXT ids, INTEGER dollars, TEXT ISO dates, TEXT enums, JSON as TEXT.
 * SQL column names are snake_case and given explicitly so the DDL generator
 * and the Drizzle query builder agree without a casing option.
 */

/** TEXT primary key (ULID unless noted). */
export const idPk = (name = 'id') => text(name).primaryKey();

/** TEXT foreign-key / reference id. */
export const ref = (name: string) => text(name);

/** INTEGER whole dollars. */
export const money = (name: string) => integer(name);

/** TEXT ISO `YYYY-MM-DD` (or full ISO timestamp for `*_at` columns). */
export const isoDate = (name: string) => text(name);

/** INTEGER season start year (2026 = 2026-27). */
export const seasonCol = (name = 'season') => integer(name);

/** INTEGER 0/1 boolean. */
export const bool = (name: string) => integer(name, { mode: 'boolean' });

/** TEXT enum, CHECK-constrained by `createSchema`. */
export const enumCol = <const T extends readonly [string, ...string[]]>(name: string, values: T) =>
  text(name, { enum: values });

/** JSON stored as TEXT. */
export const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

/** REAL (ratings, factors, probabilities). */
export const num = (name: string) => real(name);

/** INTEGER (counts, ordinals). */
export const int = (name: string) => integer(name);
