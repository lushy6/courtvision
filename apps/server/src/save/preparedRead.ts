import { getTableColumns, getTableName, type InferSelectModel } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { SaveHandle } from '@nba/schema';

type Read<T> = { get(...args: (string | number)[]): T | undefined; all(...args: (string | number)[]): T[] };
const reads = new WeakMap<SaveHandle['sqlite'], Map<string, Read<unknown>>>();

/** Prepare once per connection; retain the schema's JSON/boolean decoding and property order. */
export function preparedRead<T extends SQLiteTable>(save: SaveHandle, table: T, suffix = ''): Read<InferSelectModel<T>> {
  let cache = reads.get(save.sqlite);
  if (!cache) { cache = new Map(); reads.set(save.sqlite, cache); }
  const key = `${getTableName(table)}:${suffix}`;
  let read = cache.get(key);
  if (!read) {
    const columns = Object.entries(getTableColumns(table));
    const stmt = save.sqlite.prepare(`SELECT ${columns.map(([name, col]) => `"${col.name}" AS "${name}"`).join(',')} FROM "${getTableName(table)}" ${suffix}`);
    const decode = (raw: unknown) => {
      if (!raw) return undefined;
      const row = raw as Record<string, unknown>;
      for (const [name, col] of columns) if (row[name] !== null) row[name] = col.mapFromDriverValue(row[name]);
      return row;
    };
    read = { get: (...args) => decode(stmt.get(...args)), all: (...args) => stmt.all(...args).map(decode) };
    cache.set(key, read);
  }
  return read as Read<InferSelectModel<T>>;
}
