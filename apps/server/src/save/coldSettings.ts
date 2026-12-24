import type { SaveHandle } from '@nba/schema';

/**
 * GATE-8 season-scale storage (a performance GAME convention with no effect on any result).
 *
 * Every `save_meta.settings` write rewrites the whole row in SQLite, and the row used to keep every season's
 * offseason receipts, regular-season/close books and franchise museum entries — about 3.5 MB more per season,
 * so each day of a late campaign cost several times what it did in the first season. The season-keyed maps
 * below keep only the current season in the row; earlier seasons' entries move, unchanged and in order,
 * to one `save_namespace` row per season (`archive:<namespace>.<map>:<season>`), the GATE-8 side table.
 *
 * Exactness. Readers of these maps use `mergedColdNamespace` (via `offseasonSettings` / `franchiseHistory`):
 * archived seasons ascending, then the row's entries (a row entry wins and keeps its archived position), so
 * they see the same members as before. Only `updateSettingsNamespace` writes these namespaces; it splits the
 * caller's copy-on-write result back into row and archive, rewriting an archived season only when one of its
 * entries actually changed (identity against the archive's frozen value). Archive rows commit or roll back
 * with the same transaction. The cached archive is keyed like the settings memo: a connection-local TEMP
 * generation stamped by TEMP triggers on archive rows, plus `PRAGMA data_version` for other connections.
 * Generic `savedSettings` readers and raw row writers never see archived entries, so they cannot re-inflate it.
 */
export const COLD_MAPS = {
  offseason: ['events', 'lastRegularSeasonGameBooks', 'seasonCloseBooks', 'offers', 'offerSheetProposals', 'cpuAttempts', 'qualifyingOffers', 'qoPlayerResponses'],
  franchiseHistory: ['seasons', 'milestones'],
} as const satisfies Record<string, readonly string[]>;
export type ColdNamespace = keyof typeof COLD_MAPS;
export const isColdNamespace = (key: string): key is ColdNamespace => Object.hasOwn(COLD_MAPS, key);

type Doc = Readonly<Record<string, unknown>>;
const PREFIX = 'archive:';
const GEN = 'nba_cold_archive_gen';
const TRIGGERS = ['nba_cold_archive_ins', 'nba_cold_archive_upd', 'nba_cold_archive_del'] as const;
/** Season of a season-prefixed key (`2029`, `2029:BOS`, `2029:QO:...`); NaN keeps a key in the row. */
/** Large maps that leave the row even for the current season: they are written a few times per season (closing books, museum entries). */
const ARCHIVE_CURRENT = new Set(['offseason.lastRegularSeasonGameBooks', 'offseason.seasonCloseBooks', 'franchiseHistory.seasons']);
const EMBEDDED_YEAR_MAPS = new Set(['offers', 'offerSheetProposals', 'cpuAttempts', 'qualifyingOffers', 'qoPlayerResponses']);
const seasonOf = (key: string, map = '') => {
  if (EMBEDDED_YEAR_MAPS.has(map)) { const hit = /(?:^|[-:])(20\d{2})(?=[-:]|$)/.exec(key); return hit ? Number(hit[1]) : NaN; }
  return /^\d{4}(?::|$)/.test(key) ? Number(key.slice(0, 4)) : NaN;
};
const bucketKey = (ns: string, map: string, season: number) => `${PREFIX}${ns}.${map}:${season}`;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

interface State {
  ok: boolean;
  probe?: { get(): unknown };
  all?: { all(): unknown[] };
  put?: { run(key: string, doc: string): unknown };
  del?: { run(key: string): unknown };
  season?: { get(): unknown };
  key: string | null;
  /** `<ns>.<map>` → season → frozen bucket (stored order). */
  buckets: Map<string, Map<number, Doc>>;
  raw: Map<string, { raw: string; value: Doc }>;
  merged: WeakMap<object, { key: string; value: Doc }>;
  /** Per map: merged archive + row entries, reused while neither the archive nor that row map changed. */
  mapCache: Map<string, { key: string; row: unknown; value: Doc }>;
  /** Earlier archive states by key (a rolled-back preview restores an earlier generation whose content is still in memory). */
  recent: Map<string, { buckets: State['buckets']; raw: State['raw']; merged: State['merged']; mapCache: State['mapCache'] }>;
}
const states = new WeakMap<object, State>();
let generation = 0;

function install(save: SaveHandle): void {
  save.sqlite.function('nba_cold_archive_next', { deterministic: false }, () => ++generation);
  const when = (row: 'NEW' | 'OLD') => `WHEN substr(${row}.key, 1, ${PREFIX.length}) = '${PREFIX}'`;
  save.sqlite.exec([
    `DROP TABLE IF EXISTS temp.${GEN};`,
    `CREATE TEMP TABLE ${GEN} AS SELECT nba_cold_archive_next() AS v;`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${TRIGGERS[0]} AFTER INSERT ON main.save_namespace ${when('NEW')} BEGIN UPDATE temp.${GEN} SET v = nba_cold_archive_next(); END;`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${TRIGGERS[1]} AFTER UPDATE ON main.save_namespace ${when('NEW')} BEGIN UPDATE temp.${GEN} SET v = nba_cold_archive_next(); END;`,
    `CREATE TEMP TRIGGER IF NOT EXISTS ${TRIGGERS[2]} AFTER DELETE ON main.save_namespace ${when('OLD')} BEGIN UPDATE temp.${GEN} SET v = nba_cold_archive_next(); END;`,
  ].join('\n'));
}

function stateFor(save: SaveHandle): State {
  let s = states.get(save.sqlite);
  if (s) return s;
  s = { ok: false, key: null, buckets: new Map(), raw: new Map(), merged: new WeakMap(), mapCache: new Map(), recent: new Map() };
  states.set(save.sqlite, s);
  const hasTable = save.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'save_namespace'").get();
  if (!hasTable) return s; // pre-v10 save opened without migration: nothing can be archived
  install(save);
  s.ok = true;
  s.probe = save.sqlite.prepare(`SELECT (SELECT data_version FROM pragma_data_version()) || ':' || g.v || ':'
    || (SELECT count(*) FROM sqlite_temp_master WHERE type = 'trigger' AND name IN ('${TRIGGERS.join("','")}'))
    FROM temp.${GEN} g`).pluck();
  s.all = save.sqlite.prepare(`SELECT key, doc FROM save_namespace WHERE key >= '${PREFIX}' AND key < 'archive;' ORDER BY key`);
  s.put = save.sqlite.prepare('INSERT INTO save_namespace(key,doc) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET doc=excluded.doc');
  s.del = save.sqlite.prepare('DELETE FROM save_namespace WHERE key=?');
  s.season = save.sqlite.prepare('SELECT MAX(season) FROM season').pluck();
  return s;
}

function currentKey(save: SaveHandle, s: State): string {
  let probe: string | undefined;
  try { probe = s.probe!.get() as string | undefined; } catch { probe = undefined; }
  if (probe === undefined || !probe.endsWith(`:${TRIGGERS.length}`)) {
    install(save); // TEMP bookkeeping rolled back with the transaction that created it
    probe = s.probe!.get() as string;
  }
  return probe;
}

function load(save: SaveHandle): State {
  const s = stateFor(save);
  if (!s.ok) return s;
  const key = currentKey(save, s);
  if (key === s.key) return s;
  const prior = s.recent.get(key);
  if (prior) { s.buckets = prior.buckets; s.raw = prior.raw; s.merged = prior.merged; s.mapCache = prior.mapCache; s.key = key; return s; }
  const buckets = new Map<string, Map<number, Doc>>(), raw = new Map<string, { raw: string; value: Doc }>();
  for (const row of s.all!.all() as { key: string; doc: string }[]) {
    const hit = s.raw.get(row.key);
    const value = hit && hit.raw === row.doc ? hit.value : deepFreeze(JSON.parse(row.doc) as Doc);
    raw.set(row.key, { raw: row.doc, value });
    const at = row.key.lastIndexOf(':');
    const map = row.key.slice(PREFIX.length, at), season = Number(row.key.slice(at + 1));
    let seasons = buckets.get(map);
    if (!seasons) buckets.set(map, seasons = new Map());
    seasons.set(season, value);
  }
  s.buckets = buckets; s.raw = raw; s.key = key; s.merged = new WeakMap(); s.mapCache = new Map();
  s.recent.delete(key); s.recent.set(key, { buckets, raw, merged: s.merged, mapCache: s.mapCache });
  if (s.recent.size > 6) s.recent.delete(s.recent.keys().next().value!);
  return s;
}

/** The namespace as readers know it: archived seasons (ascending) merged in front of the row's entries. */
export function mergedColdNamespace(save: SaveHandle, ns: ColdNamespace, row: unknown): Doc | undefined {
  const s = load(save);
  const maps = COLD_MAPS[ns].filter(map => s.buckets.get(`${ns}.${map}`)?.size);
  if (!maps.length) return isPlain(row) ? row : undefined;
  const base: Doc = isPlain(row) ? row : {};
  const hit = s.merged.get(base);
  if (hit && hit.key === s.key) return hit.value;
  const out: Record<string, unknown> = { ...base };
  for (const map of maps) {
    const cached = s.mapCache.get(`${ns}.${map}`);
    if (cached && cached.key === s.key && cached.row === base[map]) { out[map] = cached.value; continue; }
    const merged: Record<string, unknown> = {};
    for (const season of [...s.buckets.get(`${ns}.${map}`)!.keys()].sort((a, b) => a - b)) Object.assign(merged, s.buckets.get(`${ns}.${map}`)!.get(season));
    if (isPlain(base[map])) Object.assign(merged, base[map]);
    out[map] = Object.freeze(merged);
    s.mapCache.set(`${ns}.${map}`, { key: s.key!, row: base[map], value: out[map] as Doc });
  }
  const value = Object.freeze(out);
  s.merged.set(base, { key: s.key!, value });
  return value;
}

/**
 * Split a caller's new merged namespace into the row value (returned) and archive rows (written here, inside
 * the caller's transaction). `prev` is the merged value the caller was given; `row` the stored row value.
 */
export function splitColdNamespace(save: SaveHandle, ns: ColdNamespace, prev: Doc | undefined, row: unknown, value: Record<string, unknown>): Record<string, unknown> {
  const s = load(save);
  if (!s.ok) return value;
  const current = s.season!.get() as number | null;
  const threshold = current === null ? -Infinity : current; // seasons before the current one are archived
  const out: Record<string, unknown> = { ...value };
  const rowDoc: Doc = isPlain(row) ? row : {};
  for (const map of COLD_MAPS[ns]) {
    const seasons = s.buckets.get(`${ns}.${map}`) ?? new Map<number, Doc>();
    const next = value[map];
    const limit = ARCHIVE_CURRENT.has(`${ns}.${map}`) ? threshold + 1 : threshold;
    const archivable = (key: string) => { const season = seasonOf(key, map); return seasons.has(season) || season < limit; };
    if (!Object.hasOwn(value, map) && !seasons.size) continue;
    if (next === prev?.[map] && isPlain(next) && !(isPlain(rowDoc[map]) && Object.keys(rowDoc[map] as Doc).some(archivable))) {
      out[map] = isPlain(rowDoc[map]) ? rowDoc[map] : {}; // unchanged: keep the row's own entries only
      continue;
    }
    if (!isPlain(next)) { // the map itself was removed or replaced by a non-map: drop its archive
      for (const season of seasons.keys()) s.del!.run(bucketKey(ns, map, season));
      continue;
    }
    const hot: Record<string, unknown> = {};
    const changed = new Map<number, Record<string, unknown>>();
    const bucketFor = (season: number) => {
      let b = changed.get(season);
      if (!b) changed.set(season, b = { ...seasons.get(season) });
      return b;
    };
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined || !archivable(k)) { if (v !== undefined) hot[k] = v; continue; }
      const season = seasonOf(k, map);
      if (seasons.get(season)?.[k] === v && Object.hasOwn(seasons.get(season)!, k)) continue;
      bucketFor(season)[k] = v;
    }
    for (const [season, bucket] of seasons) for (const k of Object.keys(bucket)) {
      if (next[k] === undefined) delete bucketFor(season)[k];
    }
    for (const [season, bucket] of changed) {
      if (Object.keys(bucket).length) s.put!.run(bucketKey(ns, map, season), JSON.stringify(bucket));
      else s.del!.run(bucketKey(ns, map, season));
    }
    out[map] = hot;
  }
  return out;
}
