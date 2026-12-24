import { getTableColumns } from 'drizzle-orm';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { isColdNamespace, mergedColdNamespace, splitColdNamespace } from './coldSettings.js';

/**
 * Parsed `save_meta.settings` memo (work-queue Item 10, lane offseason-perf; a performance GAME
 * convention with no effect on any result).
 *
 * `settings` holds every season's offseason ledgers (events, offers, QO tenders, sheet proposals) plus
 * the imported public-stats source, so it is over a megabyte and grows each offseason. The offseason
 * calendar's hot loops (CPU offer sheets, QO acceptance, held-RFA checks, cap and rookie-scale reads)
 * read it about a thousand times per free-agency day; re-parsing it on every read made one late
 * offseason day cost several seconds, and the cost grew with every season played.
 *
 * Exactness. The memo is keyed by a generation stored in a one-row, connection-local TEMP table (never
 * written to the save file; the save's schema is unchanged). A TEMP trigger stamps a fresh,
 * process-unique generation there on every INSERT/DELETE or settings UPDATE of `save_meta` through this
 * connection. TEMP tables are transactional, so any rollback (ROLLBACK, ROLLBACK TO a savepoint, a
 * thrown `transaction()`) restores the earlier generation together with the earlier content, and a
 * generation is never reused, so it can only ever pair with its own content. Commits from other
 * connections change `PRAGMA data_version`, which is part of the key. If the TEMP objects are missing
 * (created in a transaction that later rolled back), they are reinstalled and the document re-read.
 *
 * `total_changes()`: reads change nothing (the row is created by CREATE TABLE AS, which is not counted;
 * readiness caches key on this counter). A settings write counts one extra change, the trigger's.
 *
 * The cached value is deep-frozen and shared: every caller already treats settings copy-on-write; one
 * that mutated in place would now throw instead of silently corrupting later reads.
 */
interface Memo {
  probe: { get(): unknown };
  read: { get(): unknown };
  write: { run(settings: string): unknown };
  key: string | null;
  value: Readonly<Record<string, unknown>> | null;
  /** Recent states by key: a rolled-back preview restores an earlier key, whose content is still in memory. */
  recent: Map<string, Readonly<Record<string, unknown>> | null>;
}
const memos = new WeakMap<object, Memo>();
const metaReads = new WeakMap<SaveHandle['sqlite'], ReturnType<typeof prepareMetaRead>>();
function prepareMetaRead(save: SaveHandle) {
  const { settings: _skip, ...columns } = getTableColumns(saveMeta);
  // These metadata columns are SQLite text/integer values with identity decoders.
  const fields = Object.entries(columns).map(([key, column]) => `"${column.name}" AS "${key}"`).join(', ');
  return save.sqlite.prepare(`SELECT ${fields} FROM save_meta ORDER BY rowid LIMIT 1`);
}
function metaRead(save: SaveHandle) {
  let read = metaReads.get(save.sqlite);
  if (!read) { read = prepareMetaRead(save); metaReads.set(save.sqlite, read); }
  return read.get() as Omit<typeof saveMeta.$inferSelect, 'settings'> | undefined;
}
// Only JSON-normalized, immutable values enter this cache.
const encodedValues = new WeakMap<object, string>();
function jsonText(value: unknown): string {
  if (value && typeof value === 'object') {
    let text = encodedValues.get(value);
    if (text === undefined) { text = JSON.stringify(value); encodedValues.set(value, text); }
    return text;
  }
  return JSON.stringify(value);
}

/** Preserve JSON semantics while sharing unchanged children of the frozen saved namespace. */
function normalizeNamespace(value: Record<string, unknown>, previous: unknown): { namespace: Record<string, unknown>; encoded: string } {
  if (!value || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    return { namespace: JSON.parse(encoded), encoded };
  }
  const prototype = Object.getPrototypeOf(value);
  const keys = Object.keys(value);
  if ((prototype !== Object.prototype && prototype !== null) || 'toJSON' in value
    || keys.some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))) {
    const encoded = JSON.stringify(value);
    return { namespace: JSON.parse(encoded), encoded };
  }
  const prior = previous && typeof previous === 'object' ? previous as Record<string, unknown> : undefined;
  const entries: [string, unknown][] = [], fragments: string[] = [];
  for (const key of keys) {
    const child = value[key];
    if (prior && Object.hasOwn(prior, key) && child === prior[key]) {
      entries.push([key, child]);
      fragments.push(`${JSON.stringify(key)}:${jsonText(child)}`);
    } else {
      // The wrapper keeps the key passed to custom toJSON methods, plus omission/null rules.
      const fragment = JSON.stringify({ [key]: child });
      if (fragment === '{}') continue;
      entries.push([key, JSON.parse(fragment)[key]]);
      fragments.push(fragment.slice(1, -1));
    }
  }
  const namespace = Object.fromEntries(entries), encoded = `{${fragments.join(',')}}`;
  encodedValues.set(namespace, encoded);
  return { namespace, encoded };
}
let generation = 0;
let parses = 0;
/** Test/diagnostic counter: how many times this process has parsed a settings document. */
export function settingsParseCount(): number { return parses; }
const GEN = 'nba_settings_memo_gen';
const TRIGGERS = ['nba_settings_memo_ins', 'nba_settings_memo_upd', 'nba_settings_memo_del'] as const;
const EVENTS = ['INSERT', 'UPDATE OF settings', 'DELETE'] as const;

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

/** DDL only (DROP / CREATE TABLE AS / CREATE TRIGGER): none of it moves `total_changes()`. */
function install(save: SaveHandle): void {
  const db = save.sqlite;
  db.function('nba_settings_memo_next', { deterministic: false }, () => ++generation);
  db.exec([
    `DROP TABLE IF EXISTS temp.${GEN};`,
    `CREATE TEMP TABLE ${GEN} AS SELECT nba_settings_memo_next() AS v;`,
    ...TRIGGERS.map((name, i) => `CREATE TEMP TRIGGER IF NOT EXISTS ${name} AFTER ${EVENTS[i]} ON main.save_meta BEGIN UPDATE temp.${GEN} SET v = nba_settings_memo_next(); END;`),
  ].join('\n'));
}

function memoFor(save: SaveHandle): Memo {
  let memo = memos.get(save.sqlite);
  if (memo) return memo;
  install(save);
  memo = {
    probe: save.sqlite.prepare(`SELECT (SELECT data_version FROM pragma_data_version()) || ':' || g.v || ':'
      || (SELECT count(*) FROM sqlite_temp_master WHERE type = 'trigger' AND name IN ('${TRIGGERS.join("','")}'))
      FROM temp.${GEN} g`).pluck(),
    read: save.sqlite.prepare('SELECT settings FROM save_meta LIMIT 1').pluck(),
    write: save.sqlite.prepare('UPDATE save_meta SET settings = ?'),
    key: null, value: null, recent: new Map(),
  };
  memos.set(save.sqlite, memo);
  return memo;
}

function remember(memo: Memo): void {
  if (memo.key === null) return;
  memo.recent.delete(memo.key);
  memo.recent.set(memo.key, memo.value);
  if (memo.recent.size > 6) memo.recent.delete(memo.recent.keys().next().value!);
}

/** `dataVersion:generation:triggers`, or null when the TEMP bookkeeping is missing or incomplete. */
function currentKey(memo: Memo): string | null {
  let probe: string | undefined;
  try {
    probe = memo.probe.get() as string | undefined;
  } catch {
    probe = undefined; // the TEMP table was rolled back with the transaction that created it
  }
  return probe === undefined || !probe.endsWith(`:${TRIGGERS.length}`) ? null : probe;
}

/** The whole saved settings document, or `undefined` without a `save_meta` row. Read-only: never mutate. */
export function savedSettingsIfAny(save: SaveHandle): Readonly<Record<string, unknown>> | undefined {
  const memo = memoFor(save);
  let key = currentKey(memo);
  if (key !== null && key === memo.key) return memo.value ?? undefined;
  if (key === null) {
    install(save);
    key = currentKey(memo);
  }
  if (key !== null && memo.recent.has(key)) {
    memo.value = memo.recent.get(key)!; memo.key = key;
    return memo.value ?? undefined;
  }
  const raw = memo.read.get() as string | undefined;
  parses++;
  memo.value = raw === undefined ? null : deepFreeze(JSON.parse(raw) as Record<string, unknown>);
  memo.key = key;
  remember(memo);
  return memo.value ?? undefined;
}

/** The whole saved settings document, parsed once per distinct state (read-only: never mutate). */
export function savedSettings(save: SaveHandle): Readonly<Record<string, unknown>> {
  const settings = savedSettingsIfAny(save);
  if (!settings) throw new Error('save_meta has no row');
  return settings;
}

/**
 * Publish an exact, JSON-normalized namespace write without reparsing/freezing unrelated history.
 * The immediate transaction keeps other connections from changing the document between our read,
 * write and generation stamp. Rollback restores the TEMP generation, invalidating this forward memo.
 */
export function updateSettingsNamespace(save: SaveHandle, key: string, update: (value: unknown) => Record<string, unknown>): void {
  save.sqlite.transaction(() => {
    const settings = savedSettings(save);
    // Season-archived maps: callers see (and return) the merged namespace; only the row part is stored here.
    const row = settings[key];
    let value: Record<string, unknown>;
    if (isColdNamespace(key)) {
      const merged = mergedColdNamespace(save, key, row);
      value = splitColdNamespace(save, key, merged, row, update(merged));
    } else value = update(row);
    const { namespace, encoded } = normalizeNamespace(value, row);
    if (encoded === jsonText(row)) return;
    const next = deepFreeze({ ...settings, [key]: namespace });
    // Reuse unchanged namespace text, avoiding SQLite's repeated full-document json_set parse.
    const document = `{${Object.keys(next).map(name => `${JSON.stringify(name)}:${name === key ? encoded : jsonText(next[name])}`).join(',')}}`;
    const memo = memoFor(save);
    memo.write.run(document);
    memo.value = next;
    memo.key = currentKey(memo);
    remember(memo);
  }).immediate();
}

/**
 * The `save_meta` row with `settings` served from the memo instead of re-parsed (GATE-8: per-day hooks read
 * the row every day; parsing the ~1 MB settings document each time dominated their cost). `settings` is the
 * shared deep-frozen document: spread it to write (`{ ...meta.settings, key }`), never mutate it.
 */
export function savedMetaRow(save: SaveHandle): Omit<typeof saveMeta.$inferSelect, 'settings'> & { settings: Readonly<Record<string, unknown>> } {
  const row = metaRead(save);
  if (!row) throw new Error('save_meta has no row');
  return { ...row, settings: savedSettings(save) };
}

/**
 * GATE-8: the `save_meta` columns without `settings`; clock-only readers need no settings document.
 */
export function savedMetaColumns(save: SaveHandle): Omit<typeof saveMeta.$inferSelect, 'settings'> {
  const row = metaRead(save);
  if (!row) throw new Error('save_meta has no row');
  return row;
}

/** `savedMetaRow` without a row: undefined instead of throwing (callers with their own not-ready error). */
export function savedMetaRowIfAny(save: SaveHandle): ReturnType<typeof savedMetaRow> | undefined {
  const row = metaRead(save);
  return row ? { ...row, settings: savedSettings(save) } : undefined;
}

/** `savedMetaColumns` without a row: undefined instead of throwing. */
export function savedMetaColumnsIfAny(save: SaveHandle): ReturnType<typeof savedMetaColumns> | undefined {
  return metaRead(save);
}
