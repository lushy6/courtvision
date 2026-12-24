import { existsSync, readFileSync } from 'node:fs';
import type { DraftPick, DraftSwapRule, SwapProtection } from '@nba/cba';
import type { LeagueFile, DraftPickRecord, UnmodelledPick } from '@nba/league-import';
import { assertPickSourceManifest, PickSourceValidationError, type PickSourceDiagnostic } from '@nba/league-import/picks';
import { saveMeta, swapRight, draftPick, pickProtection, team, type SaveHandle } from '@nba/schema';
import { pickInventoryState } from './pickInventory.js';
import { recordedFrozenPicks, recordedPickFlags } from '../offseason/frozenPickRecords.js';
import { fullPickSet } from './picks.js';
import { savedSettings } from './settingsMemo.js';
import { SaveReader } from './readModel.js';

/** Portable source evidence, including conditions the CBA pick model cannot yet express. */
export interface PickSource {
  version: 1;
  season: number;
  asOf: string;
  records: DraftPickRecord[];
  conditions: UnmodelledPick[];
  /** Explicit precedence for stored swap_right rows. Missing overlapping priorities stay pending. */
  swapPriorities?: Record<string, number>;
  /**
   * Ruling U15 (2F3): sourced "protected -> no exchange" terms for stored swap_right rows, keyed by row id.
   * Additive source evidence (no schema change); any other form is rejected by the manifest validator.
   */
  swapProtections?: Record<string, SwapProtection>;
}

/** The single builder for an exchange rule from a stored swap_right row and its saved source terms. */
export function swapRuleFromRow(row: typeof swapRight.$inferSelect, source: PickSource | null): DraftSwapRule {
  const protection = source?.swapProtections?.[row.id];
  return {
    id: row.id, holderTeamId: row.holderTeamId, pickIds: row.pool,
    preference: row.kind === 'FAVORABLE' ? 'MOST_FAVORABLE' : 'LEAST_FAVORABLE',
    priority: source?.swapPriorities?.[row.id] ?? 0,
    ...(protection ? { protection } : {}),
  };
}

export function capturePickSource(league: LeagueFile): PickSource | null {
  if (!league.picks) return null;
  assertPickSourceManifest(league.picks);
  return { version: 1, season: league.meta.season, asOf: league.picks.asOf, records: league.picks.records, conditions: league.picks.unmodelled };
}

export type PickSourceReadiness = { ready: true; source: PickSource; diagnostics: [] }
  | { ready: false; source: null; diagnostics: readonly PickSourceDiagnostic[] };

// savedSettings is immutable and changes identity after a committed settings update or rollback.
// Rights/trade/CPU readers share the capability result rather than repeatedly walking every clause.
const readinessMemo = new WeakMap<object, PickSourceReadiness>();

/** Invalid saved evidence stays intact in settings, but cannot authorize rights or outright trades. */
export function pickSourceReadiness(save: SaveHandle): PickSourceReadiness {
  const settings = savedSettings(save);
  const cached = readinessMemo.get(settings);
  if (cached) return cached;
  const result = inspectPickSource(settings.pickSource as PickSource | undefined);
  readinessMemo.set(settings, result);
  return result;
}

function inspectPickSource(value: PickSource | undefined): PickSourceReadiness {
  if (value?.version !== 1 || !Array.isArray(value.records) || !Array.isArray(value.conditions)) return {
    ready: false, source: null, diagnostics: [{ code: 'INVALID_VALUE', path: 'pickSource', message: 'Stored pick-source evidence is missing or malformed; restore reviewed source evidence before resolving or trading rights.' }],
  };
  try {
    assertPickSourceManifest(value, 'saved');
    return { ready: true, source: value, diagnostics: [] };
  } catch (error) {
    if (!(error instanceof PickSourceValidationError)) throw error;
    return { ready: false, source: null, diagnostics: error.diagnostics };
  }
}

export function savedPickSource(save: SaveHandle): PickSource | null {
  return pickSourceReadiness(save).source;
}

const signature = (p: DraftPick) => JSON.stringify({ id: p.id, draftYear: p.draftYear, round: p.round, originalOwnerId: p.originalOwnerId, currentOwnerId: p.currentOwnerId, protection: p.protection ?? null, ifProtected: p.ifProtected ?? null, frozen: !!p.frozen });

/**
 * Older saves get evidence only if their entire pick inventory still matches that source.
 *
 * Frozen-pick lifecycle state (B8) is supported: a pick's freeze, drop-to-#30 or unfreeze flags are
 * accepted when the saved `frozenPickAssessments` replay to exactly those flags, and a pick record the
 * lifecycle inserted (the Y + 8 asset) is not counted against the source window. Any other
 * `penaltyMoveToEnd` / `frozenPermanent` flag, or a flag that disagrees with its record, is an
 * unsupported imported or edited state and still refuses.
 */
export function hydratePickSource(save: SaveHandle, path: string): boolean {
  const meta = save.db.select().from(saveMeta).get()!;
  if (meta.settings.pickSource !== undefined || !existsSync(path)) return false;
  const league = JSON.parse(readFileSync(path, 'utf8')) as LeagueFile;
  const source = capturePickSource(league);
  if (!source) return false;
  const expected = fullPickSet(source.records, league.teams.map((t) => t.id), source.season + 1, source.season + 7);
  // Legacy source files contain no structured exchanges.
  if (save.db.select().from(swapRight).all().length) return false;
  const lifecycle = recordedFrozenPicks(save);
  for (const row of save.db.select().from(draftPick).all()) {
    const rec = lifecycle.get(row.id);
    if (!rec) {
      // Legacy source files cannot describe imposed pick penalties.
      if (row.penaltyMoveToEnd || row.frozenPermanent) return false;
      continue;
    }
    const flags = recordedPickFlags(rec);
    if (row.frozenTriggerSeason !== flags.frozenTriggerSeason || row.frozenPermanent !== flags.frozenPermanent || row.penaltyMoveToEnd !== flags.penaltyMoveToEnd) return false;
  }
  // Window growth is game-generated evidence, not part of the imported footprint. Only exact,
  // unmodified insertion receipts can be excluded; arbitrary extras/changed ownership still refuse.
  const generated = pickInventoryState(save)?.generated ?? {};
  const generatedIds = new Set<string>();
  const protectedIds = new Set(save.db.select().from(pickProtection).all().map(p => p.pickId));
  for (const row of save.db.select().from(draftPick).all()) {
    const receipt = generated[row.id];
    if (!receipt) continue;
    if (row.draftYear <= source.season + 7 || row.id !== `${row.draftYear}-R${row.round}-${row.originalOwnerId}` ||
      receipt.currentOwnerId !== receipt.originalOwnerId || protectedIds.has(row.id) || JSON.stringify(row) !== JSON.stringify(receipt)) return false;
    generatedIds.add(row.id);
  }
  // A deleted generated asset is not evidence that it never existed.
  if (Object.keys(generated).some(id => !generatedIds.has(id))) return false;
  const actual = new SaveReader(save).allPicks().filter((p) => !lifecycle.get(p.id)?.created && !generatedIds.has(p.id));
  const teams = save.db.select({ id: team.id }).from(team).all();
  if (teams.length !== league.teams.length || teams.some((t) => !league.teams.some((x) => x.id === t.id))) return false;
  const want = new Map(expected.map((p) => [p.id, p]));
  // A lifecycle-recorded pick's frozen flag is game state, not source evidence: compare everything else.
  const byId = new Map(actual.map((p) => [p.id, signature(lifecycle.has(p.id) ? { ...p, frozen: !!want.get(p.id)?.frozen } : p)]));
  if (actual.length !== expected.length || expected.some((p) => byId.get(p.id) !== signature(p))) return false;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: source } }).run();
  return true;
}
