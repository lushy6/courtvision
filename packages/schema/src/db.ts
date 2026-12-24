import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { createBackup } from './backup.js';
import { schemaDdl, tableDdl } from './ddl.js';
import { allTables, moraleEventLog, rivalryLedger, agencyRelationEvent, saveNamespace, schema, teamApronHistory, cbaEvidence, playerAccolade, extensionOffer, contractExtension, contractTradeRestriction, extensionDecision, EXTENSION_AUTHORITY_DDL, seasonAwardRun, SEASON_AWARD_RUN_DDL, ACTIVE_LIST_DDL, ACTIVE_LIST_SCHEMA_VERSION, ACTIVE_LIST_TABLES } from './tables/index.js';

/** Bump when the table definitions change; each bump needs a step in `MIGRATIONS`. */
export const SCHEMA_VERSION = 12;

export type SaveSchema = typeof schema;
export type SaveDb = BetterSQLite3Database<SaveSchema>;

export interface SaveHandle {
  /** Drizzle query builder bound to the save schema. */
  db: SaveDb;
  /** Underlying better-sqlite3 connection (pragmas, raw SQL, transactions). */
  sqlite: Database.Database;
  close(): void;
}

export type SaveErrorCode = 'CORRUPT_SAVE' | 'SAVE_TOO_NEW' | 'DUPLICATE_NAME';

export class SaveError extends Error {
  readonly code: SaveErrorCode;
  constructor(code: SaveErrorCode, message: string) {
    super(message);
    this.name = 'SaveError';
    this.code = code;
  }
}

export class CorruptSaveError extends SaveError {
  constructor(message = 'Corrupt or unreadable save file') {
    super('CORRUPT_SAVE', message);
    this.name = 'CorruptSaveError';
  }
}

export class SaveTooNewError extends SaveError {
  constructor(message = `Save schema is newer than this build (v${SCHEMA_VERSION})`) {
    super('SAVE_TOO_NEW', message);
    this.name = 'SaveTooNewError';
  }
}

/** An import (or other copy-in) would land on a save name that already exists. */
export class SaveExistsError extends SaveError {
  constructor(message = 'A save with that name already exists') {
    super('DUPLICATE_NAME', message);
    this.name = 'SaveExistsError';
  }
}

/**
 * Checks an existing save file before using it.
 * Verifies SQLite header, quick_check (or integrity_check on demand), and schema user_version.
 * Never modifies, writes to, truncates, or deletes the target file.
 */
export function verifySave(path: string, opts: { full?: boolean | undefined } = {}): { userVersion: number } {
  if (!existsSync(path)) {
    throw new CorruptSaveError(`Save file does not exist: ${path}`);
  }
  const stat = statSync(path);
  if (stat.size < 100) {
    throw new CorruptSaveError('File is too small to be a SQLite database');
  }
  const fd = openSync(path, 'r');
  const header = Buffer.alloc(16);
  try {
    readSync(fd, header, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  if (header.toString('utf8') !== 'SQLite format 3\0') {
    throw new CorruptSaveError('File is not a SQLite database');
  }

  let db: Database.Database | undefined;
  try {
    // Even a read-only open of a WAL-mode file creates `-wal`/`-shm` beside it, so the check runs on an
    // in-memory copy and the file is only ever read. Only when a non-empty `-wal` already exists (its
    // committed pages are part of the database) is the file itself opened read-only.
    const wal = `${path}-wal`;
    if (existsSync(wal) && statSync(wal).size > 0) {
      db = new Database(path, { readonly: true, fileMustExist: true });
    } else {
      const bytes = readFileSync(path);
      // Header bytes 18/19 = 2 mark WAL mode, which an in-memory database can't open; the copy uses rollback mode.
      if (bytes[18] === 2) bytes[18] = 1;
      if (bytes[19] === 2) bytes[19] = 1;
      db = new Database(bytes, { readonly: true });
    }
    const pragma = opts.full ? 'integrity_check' : 'quick_check';
    const checkResult = db.pragma(pragma, { simple: true }) as string;
    if (checkResult !== 'ok') {
      throw new CorruptSaveError(`SQLite ${pragma} failed: ${checkResult}`);
    }
    const version = db.pragma('user_version', { simple: true }) as number;
    if (version > SCHEMA_VERSION) {
      throw new SaveTooNewError(`Save schema v${version} is newer than this build (v${SCHEMA_VERSION})`);
    }
    return { userVersion: version };
  } catch (error) {
    if (error instanceof SaveError) throw error;
    throw new CorruptSaveError(error instanceof Error ? error.message : String(error));
  } finally {
    db?.close();
  }
}

/** DDL for the current schema version (useful for inspection / committing as SQL). */
export function createSchemaSql(): string {
  return schemaDdl(allTables) + EXTENSION_AUTHORITY_DDL + SEASON_AWARD_RUN_DDL + ACTIVE_LIST_DDL;
}

/** Task 4A additive step: active-list evidence, receipts and conversion tables (IF NOT EXISTS throughout). */
function migrateActiveLists(sqlite: Database.Database): void {
  for (const table of ACTIVE_LIST_TABLES) sqlite.exec(tableDdl(table).join('\n'));
  sqlite.exec(ACTIVE_LIST_DDL);
  // Legacy saves get no coverage row: imported two-way usage stays UNKNOWN (fail closed).
}

/** Ordered migration steps; index i migrates user_version i → i+1. */
const MIGRATIONS: readonly ((sqlite: Database.Database) => void)[] = [
  (sqlite) => sqlite.exec(createSchemaSql()),
  (sqlite) => {
    const columns = new Set((sqlite.pragma('table_info("player")') as { name: string }[]).map((column) => column.name));
    if (!columns.has('source_overall')) sqlite.exec('ALTER TABLE "player" ADD COLUMN "source_overall" INTEGER');
    if (!columns.has('overall_offset')) sqlite.exec('ALTER TABLE "player" ADD COLUMN "overall_offset" INTEGER');
  },
  (sqlite) => {
    sqlite.exec(tableDdl(teamApronHistory).join('\n'));
    backfillApronHistoryV3(sqlite);
  },
  (sqlite) => {
    const hasTable = (name: string) =>
      Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    if (hasTable('morale_state')) {
      const moraleCols = new Set((sqlite.pragma('table_info("morale_state")') as { name: string }[]).map((column) => column.name));
      if (!moraleCols.has('reasons')) sqlite.exec('ALTER TABLE "morale_state" ADD COLUMN "reasons" TEXT');
      sqlite.exec(`
        DELETE FROM "morale_state" WHERE rowid NOT IN (
          SELECT MAX(rowid) FROM "morale_state" GROUP BY "player_id"
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "morale_state_player_id_idx" ON "morale_state" ("player_id");
      `);
    }
    if (hasTable('trade_request')) {
      const trCols = new Set((sqlite.pragma('table_info("trade_request")') as { name: string }[]).map((column) => column.name));
      if (!trCols.has('reasons')) sqlite.exec('ALTER TABLE "trade_request" ADD COLUMN "reasons" TEXT');
    }
    sqlite.exec(tableDdl(moraleEventLog).join('\n'));
  },
  (sqlite) => {
    for (const table of [cbaEvidence, playerAccolade, extensionOffer, contractExtension, contractTradeRestriction, extensionDecision]) {
      sqlite.exec(tableDdl(table).join('\n'));
    }
    sqlite.exec(EXTENSION_AUTHORITY_DDL);
    // Legacy history stays absent/UNKNOWN: no favorable facts are inferred.
  },
  (sqlite) => {
    sqlite.exec(tableDdl(seasonAwardRun).join('\n'));
    sqlite.exec(SEASON_AWARD_RUN_DDL);
  },
  // v6 → v7: Task 4A active lists (strictly additive).
  migrateActiveLists,
  // v7 → v8: state-only rivalry receipts; CREATE TABLE/INDEX only, no inferred history.
  (sqlite) => sqlite.exec(tableDdl(rivalryLedger).join('\n')),
  // v8 → v9 (P11-1): agency relationship receipts; CREATE TABLE/INDEX only.
  (sqlite) => sqlite.exec(tableDdl(agencyRelationEvent).join('\n')),
  // v9 → v10 (GATE-8): narrow hook documents; CREATE TABLE only. Legacy settings copies stay readable as fallback.
  (sqlite) => sqlite.exec(tableDdl(saveNamespace).join('\n')),
  // v10 → v11 (plan 1A): dated 10-day terms. Nullable; imported deals keep null (no invented dates).
  (sqlite) => {
    const columns = new Set((sqlite.pragma('table_info("contract")') as { name: string }[]).map((column) => column.name));
    if (columns.size && !columns.has('term_end')) sqlite.exec('ALTER TABLE "contract" ADD COLUMN "term_end" TEXT');
  },
  (sqlite) => {
    const columns = new Set((sqlite.pragma('table_info("person")') as { name: string }[]).map((column) => column.name));
    if (columns.size && !columns.has('college')) sqlite.exec('ALTER TABLE "person" ADD COLUMN "college" TEXT');
  },
];

interface V2SavedAssessment {
  status?: unknown;
  date?: unknown;
  teams?: Record<string, { salary?: unknown; taxBill?: unknown }>;
}

/**
 * v2 → v3: rebuild apron history from season-tax assessments already saved by v2 (Phase 4), so the
 * repeater count, which now reads this table, is unchanged for those saves. Only ASSESSED seasons whose
 * closing-books record holds the season's apron lines are copied; nothing is guessed, and any other
 * season stays absent ("not in the tax, not above an apron").
 */
function backfillApronHistoryV3(sqlite: Database.Database): void {
  const hasMeta = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'save_meta'").get();
  if (!hasMeta) return;
  const row = sqlite.prepare('SELECT settings FROM save_meta LIMIT 1').get() as { settings: string } | undefined;
  if (!row) return;
  let off: { seasonTaxAssessments?: Record<string, V2SavedAssessment>; seasonCloseBooks?: Record<string, { financials?: { lf?: Record<string, unknown> } }> };
  try {
    off = ((JSON.parse(row.settings) as { offseason?: typeof off }).offseason ?? {});
  } catch {
    return;
  }
  const insert = sqlite.prepare(
    'INSERT OR IGNORE INTO "team_apron_history" ("team_id", "season", "status", "team_salary", "tax_line", "apron1", "apron2", "measured_date") ' +
      'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM "team" WHERE "id" = ?)',
  );
  const isMoney = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
  for (const [key, a] of Object.entries(off.seasonTaxAssessments ?? {})) {
    const season = Number(key);
    const lf = off.seasonCloseBooks?.[key]?.financials?.lf;
    if (!Number.isInteger(season) || a?.status !== 'ASSESSED' || typeof a.date !== 'string' || !lf) continue;
    const { tax, apron1, apron2 } = lf;
    if (!isMoney(tax) || !isMoney(apron1) || !isMoney(apron2)) continue;
    for (const [teamId, t] of Object.entries(a.teams ?? {})) {
      if (!isMoney(t?.salary) || !isMoney(t.taxBill)) continue;
      // Same strict "above" lines as @nba/cba seasonApronStatus; TAX follows the saved bill, as the v2 repeater did.
      const status = t.salary > apron2 ? 'SECOND_APRON' : t.salary > apron1 ? 'FIRST_APRON' : t.taxBill > 0 ? 'TAX' : 'NONE';
      insert.run(teamId, season, status, t.salary, tax, apron1, apron2, a.date, teamId);
    }
  }
}

/**
 * Additive performance indexes, ensured on every writable open (idempotent; no schema version bump).
 * P9-A: the world tick's last-10-games window scans this in order with no temp sort.
 */
export const PERF_INDEX_DDL = `CREATE INDEX IF NOT EXISTS "player_game_log_recent_idx" ON "player_game_log" ("season", "player_id", "game_id" DESC, "seconds_played_ds", "started");`;
/** O6: declined options are a tiny slice of contract_year; a partial covering index avoids a full history scan. */
export const DECLINED_OPTION_INDEX_DDL = `CREATE INDEX IF NOT EXISTS "contract_year_declined_idx" ON "contract_year" ("season", "contract_id") WHERE "option_exercised" = 0;`;

function ensurePerfIndexes(sqlite: Database.Database): void {
  const has = (t: string) => sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (has('player_game_log')) sqlite.exec(PERF_INDEX_DDL);
  if (has('contract_year')) sqlite.exec(DECLINED_OPTION_INDEX_DDL);
}

/** Apply every pending migration in one transaction. Returns the resulting version. */
export function migrate(sqlite: Database.Database): number {
  const current = sqlite.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new SaveTooNewError(`Save schema v${current} is newer than this build (v${SCHEMA_VERSION})`);
  }
  if (current === SCHEMA_VERSION) {
    if (!sqlite.readonly) ensurePerfIndexes(sqlite);
    return current;
  }
  const run = sqlite.transaction(() => {
    for (let v = current; v < SCHEMA_VERSION; v++) {
      const step = MIGRATIONS[v];
      if (!step) throw new Error(`Missing migration step ${v} → ${v + 1}`);
      step(sqlite);
    }
    ensurePerfIndexes(sqlite);
    sqlite.pragma(`user_version = ${SCHEMA_VERSION}`);
  });
  run();
  return SCHEMA_VERSION;
}

/** Create the full schema on an empty database (alias of `migrate` from v0). */
export function createSchema(sqlite: Database.Database): void {
  migrate(sqlite);
}

export interface OpenSaveOptions {
  /** Apply pending migrations on open (default true). */
  migrate?: boolean | undefined;
  readonly?: boolean | undefined;
  /** Run full integrity_check instead of quick_check (default false). */
  integrityCheck?: boolean | undefined;
  /** Skip open-time integrity and version checks. */
  skipChecks?: boolean | undefined;
  /** Optional backups directory (defaults to sibling 'backups' folder). */
  backupsDir?: string | undefined;
  /** Whether to create a backup before applying pending migrations (default true). */
  backupBeforeMigrate?: boolean | undefined;
}

/**
 * Open (or create) a save file. Use ':memory:' for tests.
 * Sets §3.3 pragmas: foreign keys ON, WAL + synchronous=NORMAL for file saves.
 *
 * A `Buffer` source is a `sqlite.serialize()` image opened as a private, writable in-memory copy (no file,
 * so no file checks, backup or WAL); it goes through the same pragmas and migrations as any other open.
 */
export function openSaveDb(source: string | Buffer, opts: OpenSaveOptions = {}): SaveHandle {
  const path = typeof source === 'string' ? source : ':memory:';
  if (path !== ':memory:' && !opts.skipChecks && existsSync(path)) {
    const { userVersion } = verifySave(path, { full: opts.integrityCheck });
    if (userVersion < SCHEMA_VERSION && (opts.migrate ?? true) && !opts.readonly && (opts.backupBeforeMigrate ?? true)) {
      createBackup({ savePath: path, backupsDir: opts.backupsDir, schemaVersion: userVersion });
    }
  }
  // Serialized WAL images contain all pages, but their header still requests a WAL file.
  // SQLite cannot attach a WAL to a deserialized memory database. Normalize only the private
  // image (SQLite deserialize contract, header bytes 18/19); never change the caller's buffer.
  const image = typeof source === 'string' ? source : Buffer.from(source);
  if (typeof image !== 'string' && image.length > 19 && image[18] === 2 && image[19] === 2) {
    image[18] = 1;
    image[19] = 1;
  }
  const sqlite = new Database(image, { readonly: opts.readonly ?? false });
  try {
    sqlite.pragma('foreign_keys = ON');
    if (path !== ':memory:' && !opts.readonly) {
      sqlite.pragma('journal_mode = WAL');
      sqlite.pragma('synchronous = NORMAL');
      // O1: larger page cache, in-memory temp tables. No mmap: Windows refuses to overwrite or replace a mapped
      // save file (restore/backup paths), and the B2 profile showed no gain from it.
      sqlite.pragma('cache_size = -65536');
      sqlite.pragma('temp_store = MEMORY');
    }
    if (opts.migrate ?? true) {
      if (opts.readonly) throw new Error('Cannot migrate a save opened read-only');
      migrate(sqlite);
    }
    const db = drizzle(sqlite, { schema });
    return { db, sqlite, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
