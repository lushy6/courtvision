import { draftPick, pickProtection, saveMeta, season, swapRight, team, type SaveHandle } from '@nba/schema';
import { desc, eq } from 'drizzle-orm';
import type { PickSource } from './pickSource.js';
import { assertPickSourceManifest, PickSourceValidationError } from '@nba/league-import/picks';
import { nextTradableDraftYear } from './pickHorizon.js';
import { pickToRows } from './picks.js';
import { savedMetaRowIfAny, savedSettingsIfAny } from './settingsMemo.js';

type PickRow = typeof draftPick.$inferSelect;
export interface PickInventoryState {
  version: 1;
  /** Exact insertion receipts; these are generated inventory, never imported ownership evidence. */
  generated: Record<string, PickRow>;
  horizons: Record<number, { status: 'READY' | 'BLOCKED'; code?: string; detail?: string }>;
}
export class PickInventoryError extends Error {
  readonly statusCode = 409;
  constructor(readonly code: string, message: string) { super(message); this.name = 'PickInventoryError'; }
}
export function pickInventoryState(save: SaveHandle): PickInventoryState | undefined {
  const value = savedSettingsIfAny(save)?.pickInventory as PickInventoryState | undefined;
  return value?.version === 1 ? value : undefined;
}
const tuple = (year: number, round: number, original: string) => `${year}-R${round}-${original}`;
function clock(save: SaveHandle) {
  const meta = savedMetaRowIfAny(save);
  const current = save.db.select().from(season).orderBy(desc(season.season)).get();
  if (!meta || !current) throw new PickInventoryError('PICK_INVENTORY_SOURCE_REQUIRED', 'Pick inventory requires an active save season and imported source evidence.');
  return { meta, first: nextTradableDraftYear(current.season, meta.currentDate, current.phase) };
}

/** Mutation boundary only. Never call from GET/inspection. Nested callers retain atomic rollback. */
export function ensurePickInventory(save: SaveHandle): number {
  return save.sqlite.transaction(() => {
    const { meta, first } = clock(save);
    const source = meta.settings.pickSource as PickSource | undefined;
    if (source?.version !== 1 || !Number.isInteger(source.season) || !Array.isArray(source.records) || !Array.isArray(source.conditions)) {
      throw new PickInventoryError('PICK_INVENTORY_SOURCE_REQUIRED', 'Hydrate the original league pick source before extending future inventory; missing imported obligations cannot be inferred.');
    }
    try { assertPickSourceManifest(source, 'saved'); } catch (error) {
      if (!(error instanceof PickSourceValidationError)) throw error;
      // This text becomes a durable horizon detail: keep diagnostic paths and a count only, never the
      // validator message (it can echo raw source values). Full diagnostics stay in pickSourceReadiness.
      // Unknown-field paths embed raw source key text: cap each path so arbitrary keys cannot be persisted.
      const bound = (path: string) => (path.length > 64 ? `${path.slice(0, 48)}…(${path.length} chars)` : path);
      const paths = [...new Set(error.diagnostics.map(d => bound(d.path)))].sort();
      const shown = paths.slice(0, 10);
      throw new PickInventoryError('PICK_INVENTORY_SOURCE_REQUIRED', `Stored pick source is not ready: ${error.diagnostics.length} ${error.diagnostics.length === 1 ? 'diagnostic' : 'diagnostics'} at ${shown.join(', ')}${paths.length > shown.length ? ` and ${paths.length - shown.length} more path(s)` : ''}. Review pick-source readiness for details.`);
    }
    const existing = save.db.select().from(draftPick).all();
    const previous = pickInventoryState(save);
    const teams = save.db.select({ id: team.id }).from(team).all();
    const byId = new Map(existing.map(p => [p.id, p]));
    const byTuple = new Map<string, PickRow[]>();
    for (const p of existing) {
      const key = tuple(p.draftYear, p.round, p.originalOwnerId);
      byTuple.set(key, [...(byTuple.get(key) ?? []), p]);
    }
    const reserved = new Set<string>();
    const reserveProtection = (original: string, round: number, rows: ReturnType<typeof pickToRows>['protections']) => {
      for (const p of rows) {
        reserved.add(tuple(p.year, round, original));
        if (p.fallback === 'CONVERT_TO_SECONDS') for (const y of (p.fallbackTarget ?? '').split(',').filter(Boolean).map(Number)) reserved.add(tuple(y, 2, original));
      }
    };
    for (const record of source.records) {
      reserved.add(tuple(record.draftYear, record.round, record.originalOwnerId));
      reserveProtection(record.originalOwnerId, record.round, pickToRows(record).protections);
    }
    for (const p of save.db.select().from(pickProtection).all()) {
      const parent = byId.get(p.pickId);
      if (parent) reserveProtection(parent.originalOwnerId, parent.round, [p]);
    }
    for (const note of source.conditions) {
      for (const original of new Set([note.originalOwnerId, ...note.involvedTeamIds])) reserved.add(tuple(note.draftYear, note.round, original));
      if (note.modelledPickId) reserved.add(note.modelledPickId);
    }
    const swaps = save.db.select().from(swapRight).all();
    for (const swap of swaps) for (const id of swap.pool) reserved.add(id);
    const planned: ReturnType<typeof pickToRows>['pick'][] = [];
    for (let y = first; y <= first + 6; y++) for (const round of [1, 2] as const) for (const t of teams) {
      const id = tuple(y, round, t.id), claims = byTuple.get(id) ?? [];
      if (claims.length > 1) throw new PickInventoryError('PICK_INVENTORY_COLLISION', `${id} has multiple saved tuple claims (${claims.map(p => p.id).join(', ')}); resolve ownership before extending inventory.`);
      const canonical = byId.get(id);
      if (canonical && tuple(canonical.draftYear, canonical.round, canonical.originalOwnerId) !== id) throw new PickInventoryError('PICK_INVENTORY_COLLISION', `${id} ID collision refers to a different saved pick tuple; repair the conflicting record.`);
      if (claims.length) continue; // Includes noncanonical, frozen, owed, selected and extinguished rows.
      const unknownPool = swaps.find(s => s.draftYear === y && s.round === round && s.pool.some(id => !byId.has(id)));
      if (unknownPool) throw new PickInventoryError('PICK_INVENTORY_SOURCE_CONFLICT', `${id}: missing exchange asset in ${unknownPool.id}; restore its source and original tuple before generating inventory.`);
      if (y <= source.season + 7 || reserved.has(id)) throw new PickInventoryError('PICK_INVENTORY_SOURCE_CONFLICT', `${id} is missing within source evidence or a conditional obligation; restore the saved asset/source before extending inventory.`);
      // A previously generated row disappearing is corruption/consumption, never permission to recreate it.
      if (previous?.generated[id]) throw new PickInventoryError('PICK_INVENTORY_SOURCE_CONFLICT', `${id} has a generated receipt but no saved asset; restore its record rather than recreate ownership.`);
      planned.push(pickToRows({ id, draftYear: y, round, originalOwnerId: t.id, currentOwnerId: t.id }).pick);
    }
    if (!planned.length && previous?.horizons[first]?.status === 'READY') return 0;
    const generated = { ...previous?.generated };
    for (const p of planned) {
      save.db.insert(draftPick).values(p).run();
      generated[p.id] = save.db.select().from(draftPick).where(eq(draftPick.id, p.id)).get()!;
    }
    const state: PickInventoryState = { version: 1, generated, horizons: { ...previous?.horizons, [first]: { status: 'READY' } } };
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickInventory: state } }).run();
    return planned.length;
  }).immediate();
}

/** Production lifecycle compatibility: refusal is durable and discoverable, with no fabricated rows. */
export function progressPickInventory(save: SaveHandle): void {
  try { ensurePickInventory(save); } catch (error) {
    if (!(error instanceof PickInventoryError)) throw error;
    const { meta, first } = clock(save), previous = pickInventoryState(save);
    const result = { status: 'BLOCKED' as const, code: error.code, detail: error.message };
    if (JSON.stringify(previous?.horizons[first]) === JSON.stringify(result)) return;
    const state: PickInventoryState = { version: 1, generated: { ...previous?.generated }, horizons: { ...previous?.horizons, [first]: result } };
    save.db.update(saveMeta).set({ settings: { ...meta.settings, pickInventory: state } }).run();
  }
}
