import { saveMeta, type SaveHandle } from '@nba/schema';
import type { RookieOptions } from '../draft/rookies.js';
import { preflightOffseasonDay, type OffseasonDayPreflight } from './calendar.js';
import type { DraftReadinessProvider } from './types.js';

type Connection = SaveHandle['sqlite'];

/**
 * Bump when the day simulation changes in a way that could change a preflight result for the same
 * saved state. An in-process cache only lives as long as the process, so this mostly documents intent.
 */
export const PREFLIGHT_SIM_VERSION = 2; // 2: the offseason day runs the CPU trade generator (trade AI slice 2).

interface Entry {
  sim: number;
  draft: DraftReadinessProvider;
  scale: RookieOptions['scaleProvider'];
  date: string;
  /** This connection's `total_changes()`, captured AFTER the preview rollback (the preview itself moves it). */
  changes: number;
  /** `PRAGMA data_version`: moves only when ANOTHER connection commits to the same file. */
  dataVersion: number;
  result: OffseasonDayPreflight;
}

/**
 * One entry per connection. Keyed on the better-sqlite3 connection object, so reopening or restoring
 * a save (a new connection) can never see an old entry, and a closed connection's entry is collected.
 */
const cache = new WeakMap<Connection, Entry>();

const totalChanges = (conn: Connection) => conn.prepare('SELECT total_changes()').pluck().get() as number;
const dataVersion = (conn: Connection) => conn.pragma('data_version', { simple: true }) as number;

/** Only success and deterministic domain blockers are stored; busy and SQLite failures are re-asked next time. */
function cacheable(r: OffseasonDayPreflight): boolean {
  return r.ok || (!r.retryable && !r.infrastructure);
}

/**
 * `preflightOffseasonDay`, memoized per save connection for readiness views (`GET /api/offseason`
 * and the views rebuilt after each offseason POST). Advisory only: `POST /api/offseason/advance` and
 * every mutation run uncached with their own authoritative checks.
 *
 * Hit when (sim version, draft + scale provider identity, currentDate, total_changes, data_version)
 * all match. `total_changes()` catches this connection's writes (including rolled-back ones, which
 * only over-invalidate); `data_version` catches other connections' commits. Never read or populated
 * inside an ambient transaction: rolling that back would restore the state without moving either
 * counter, leaving a stale entry.
 */
export function cachedPreflightOffseasonDay(save: SaveHandle, draft: DraftReadinessProvider, rookies: RookieOptions = {}): OffseasonDayPreflight {
  const conn = save.sqlite;
  if (conn.inTransaction) return preflightOffseasonDay(save, draft, rookies);
  const date = save.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()?.d ?? '';
  const changes = totalChanges(conn);
  const before = dataVersion(conn);
  const hit = cache.get(conn);
  if (hit && hit.sim === PREFLIGHT_SIM_VERSION && hit.draft === draft && hit.scale === rookies.scaleProvider
    && hit.date === date && hit.changes === changes && hit.dataVersion === before) return hit.result;

  const result = preflightOffseasonDay(save, draft, rookies);
  const after = dataVersion(conn);
  // Another connection committed during the probe: the result may describe either state, so keep nothing.
  if (after === before && cacheable(result)) {
    cache.set(conn, { sim: PREFLIGHT_SIM_VERSION, draft, scale: rookies.scaleProvider, date, changes: totalChanges(conn), dataVersion: after, result });
  } else {
    cache.delete(conn);
  }
  return result;
}
