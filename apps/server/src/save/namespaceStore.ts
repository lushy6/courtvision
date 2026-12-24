import type { SaveHandle } from '@nba/schema';
import { savedSettingsIfAny } from './settingsMemo.js';

/**
 * GATE-8: small hook documents (`teamChemistry`, `starTradeDemands`) live in `save_namespace`, not in
 * the >1 MB `save_meta.settings` document, so a weekly write no longer re-serializes and re-parses every
 * offseason ledger. Saves written before v10 keep the copy in settings; it is read only while the
 * namespace row is absent (the first write moves it). Readers keep validating whatever they get.
 *
 * The parse memo is keyed by the exact stored text, so rollback, reopen and other connections are exact.
 */
export type NamespaceKey = 'teamChemistry' | 'starTradeDemands' | 'mediaFeed' | 'rolloverFill' | 'draftTradeOffers' | 'coachingAdjustments' | 'coachDevelopment' | 'seasonOpeningRatings' | 'cpuExtensionGenerationV1' | 'publicStatsSource' | 'allStar' | `realGameBox:${string}`;
interface Stmts { get: { get(key: string): unknown }; legacy: { get(needle: string, path: string): unknown }; put: { run(key: string, doc: string): unknown } }
const stmts = new WeakMap<SaveHandle['sqlite'], Stmts>();
const memo = new WeakMap<SaveHandle['sqlite'], Map<string, { raw: string; value: unknown }>>();
const legacyMemo = new WeakMap<SaveHandle['sqlite'], { settings: unknown; rows: Map<string, unknown> }>();
function prepared(save: SaveHandle): Stmts {
  let s = stmts.get(save.sqlite);
  if (!s) {
    s = { get: save.sqlite.prepare('SELECT doc FROM save_namespace WHERE key=?'),
      legacy: save.sqlite.prepare('SELECT CASE WHEN instr(settings,?)>0 THEN json_quote(json_extract(settings,?)) END AS doc FROM save_meta LIMIT 1'),
      put: save.sqlite.prepare('INSERT INTO save_namespace(key,doc) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET doc=excluded.doc') };
    stmts.set(save.sqlite, s);
  }
  return s;
}
function legacyRow(save: SaveHandle, key: NamespaceKey): unknown {
  // Settings identity already includes rollback-safe generations and external data_version.
  // Keep the original SQL extraction semantics, but scan the large legacy document only once.
  const settings = savedSettingsIfAny(save);
  let hit = legacyMemo.get(save.sqlite);
  if (!hit || hit.settings !== settings) {
    hit = { settings, rows: new Map() };
    legacyMemo.set(save.sqlite, hit);
  }
  if (!hit.rows.has(key)) hit.rows.set(key, prepared(save).legacy.get(`"${key}"`, `$.${key}`));
  return hit.rows.get(key);
}
function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]); }
  return v;
}
/** Shared, deep-frozen document (treat copy-on-write); undefined when never recorded. */
export function readNamespace(save: SaveHandle, key: NamespaceKey): unknown {
  // Pre-v10 copy: substring probe first (keys are fixed literals), then extract only that member in SQLite,
  // so a missing row never re-parses the whole settings document in JS.
  const row = (prepared(save).get.get(key) ?? (key.startsWith('realGameBox:') ? undefined : legacyRow(save, key))) as { doc: string | null } | undefined;
  if (!row || row.doc === null) return undefined;
  let m = memo.get(save.sqlite);
  if (!m) { m = new Map(); memo.set(save.sqlite, m); }
  const hit = m.get(key);
  if (hit && hit.raw === row.doc) return hit.value;
  let value: unknown;
  try { value = deepFreeze(JSON.parse(row.doc)); } catch { value = undefined; }
  m.set(key, { raw: row.doc, value });
  return value;
}
export function writeNamespace(save: SaveHandle, key: NamespaceKey, value: unknown): void {
  prepared(save).put.run(key, JSON.stringify(value));
}

/**
 * Lazy migration of large, rarely-written settings namespaces out of the multi-MB `save_meta.settings` row
 * (every settings write rewrites the whole row). Idempotent; call inside a write transaction or standalone.
 * A key still present in the row with no namespace row is copied across, then removed from the row. Raw
 * readers of the row never see these keys again; `readNamespace` keeps reading the legacy copy until moved.
 */
/** `beforeWrite` runs only when a legacy save will actually be rewritten (e.g. to take a verified backup first). */
export function migrateLargeNamespaces(save: SaveHandle, keys: readonly NamespaceKey[], beforeWrite?: () => void): void {
  const settings = savedSettingsIfAny(save);
  if (!settings || !keys.some(k => Object.hasOwn(settings, k))) return;
  beforeWrite?.();
  save.sqlite.transaction(() => {
    const fresh = savedSettingsIfAny(save);
    if (!fresh) return;
    const rest: Record<string, unknown> = { ...fresh };
    let moved = false;
    for (const key of keys) {
      if (!Object.hasOwn(fresh, key)) continue;
      if (!prepared(save).get.get(key)) writeNamespace(save, key, fresh[key]);
      delete rest[key];
      moved = true;
    }
    if (moved) save.sqlite.prepare('UPDATE save_meta SET settings = ?').run(JSON.stringify(rest));
  }).immediate();
}
