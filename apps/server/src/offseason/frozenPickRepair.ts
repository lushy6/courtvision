import { createHash } from 'node:crypto';
import { evaluateFrozenPickLifecycle } from '@nba/cba';
import { draftPick, inboxMessage, saveMeta, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { and, eq, gte, isNotNull } from 'drizzle-orm';
import { savedApronHistory } from './apronHistory.js';
import { savedFrozenPickAssessments } from './frozenPickRecords.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { savedMetaColumnsIfAny, savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Ruling U16 (Task 2H): legacy UNFROZEN receipts written before Task 2A could unfreeze a pick on missing
 * apron history (counted as "below"). This module re-audits every recorded unfreeze against the evidence
 * that existed for that decision, and repairs it APPEND-ONLY:
 *
 * - The original assessment receipt is never edited. A superseding record goes to
 *   `offseason.frozenPickRepairs['pick@season']` and `recordedFrozenPicks` replays it after its season.
 * - SUPPORTED (three proven below seasons, or otherwise unreachable 2-of-4): kept; recorded as audited.
 * - UNSUPPORTED and the asset is untouched since: re-frozen with its original trigger, so the normal
 *   lifecycle re-evaluates it at the next close with real evidence. Missing years stay unknown.
 * - UNSUPPORTED and the asset was traded after the unfreeze (still unresolved): the trade and current owner
 *   stand, the pick is re-frozen going forward (no further trade/swap) and an INFORMATIONAL diagnostic is kept.
 * - UNSUPPORTED and the pick is already selected/resolved/extinguished: nothing is rewritten; INFORMATIONAL
 *   diagnostic only.
 * These actions are the FINAL user ruling (U16, 2026-11-13): nothing waits on a manual ruling or blocks progression.
 *
 * Until a repair is applied, consumers treat an unsupported, unresolved pick as frozen
 * (`legacyUnfreezeRestrictedPickIds`), so no trade, swap or assignment can rely on the bad unfreeze.
 * Writes happen only at transaction boundaries: the season close and the explicit repair command.
 */

export type LegacyUnfreezeVerdict = 'SUPPORTED' | 'UNSUPPORTED';
export type LegacyAssetState = 'UNTOUCHED' | 'MOVED_AFTER_UNFREEZE' | 'RESOLVED';
export type LegacyRepairAction = 'KEEP' | 'REFREEZE' | 'REFREEZE_CONFLICT' | 'SURFACE_ONLY';

export interface LegacyUnfreezeFinding {
  pickId: string;
  teamId: string;
  draftYear: number;
  triggerSeason: number;
  /** Season whose close recorded the unfreeze (its receipt stays as written). */
  unfrozenSeason: number;
  unfrozenOn: string;
  verdict: LegacyUnfreezeVerdict;
  reason: string;
  unknownSeasons: number[];
  seasonsBelow: number[];
  assetState: LegacyAssetState;
  action: LegacyRepairAction;
  /** INFORMATIONAL for a moved or resolved asset (final U16 ruling: no manual ruling needed); NONE otherwise. */
  diagnostic: 'NONE' | 'INFORMATIONAL';
}

export interface FrozenPickRepairRecord extends LegacyUnfreezeFinding {
  version: 1;
  repairedOn: string;
  /** Replay position: applied after this season's assessment. */
  appliedAfterSeason: number;
}

export interface LegacyUnfreezeAudit {
  /** Unrepaired findings only (already repaired picks are in `repaired`). */
  findings: LegacyUnfreezeFinding[];
  repaired: FrozenPickRepairRecord[];
  /** sha256 of the canonical findings: the repair command's expectedVersion. */
  version: string;
}

/** Append-only store keyed `${pickId}@${unfrozenSeason}`: a later legitimate unfreeze never overwrites a repair. */
export const repairKey = (pickId: string, unfrozenSeason: number) => `${pickId}@${unfrozenSeason}`;

export function savedFrozenPickRepairs(save: SaveHandle): Record<string, FrozenPickRepairRecord> {
  return ((offseasonSettings(save) as { frozenPickRepairs?: Record<string, FrozenPickRepairRecord> }).frozenPickRepairs ?? {});
}

function assetState(save: SaveHandle, pickId: string, unfrozenOn: string): LegacyAssetState {
  const row = save.db.select().from(draftPick).where(eq(draftPick.id, pickId)).get();
  if (!row || row.extinguished || row.conveyed !== null || row.resolvedPickNumber !== null || row.resolvedPlayerId !== null) return 'RESOLVED';
  const moved = save.db.select({ id: tradeAsset.id }).from(tradeAsset).innerJoin(trade, eq(trade.id, tradeAsset.tradeId))
    .where(and(eq(tradeAsset.refId, pickId), isNotNull(tradeAsset.tradeId), gte(trade.date, unfrozenOn))).get();
  return moved ? 'MOVED_AFTER_UNFREEZE' : 'UNTOUCHED';
}

/** No-write audit of every recorded, not yet repaired unfreeze. Deterministic (season, then pick id). */
export function auditLegacyUnfreezes(save: SaveHandle): LegacyUnfreezeAudit {
  const repairs = savedFrozenPickRepairs(save);
  const triggers = new Map<string, number>();
  const findings: LegacyUnfreezeFinding[] = [];
  for (const a of savedFrozenPickAssessments(save)) {
    for (const f of a.frozenPicks) triggers.set(f.pickId, a.season);
    for (const u of [...a.unfrozenPicks].sort((x, y) => x.pickId.localeCompare(y.pickId))) {
      const trigger = triggers.get(u.pickId);
      if (trigger === undefined || repairs[repairKey(u.pickId, a.season)]) continue;
      // Evidence as of the decision: only the window seasons up to the closing season count.
      const ev = evaluateFrozenPickLifecycle(savedApronHistory(save, u.teamId), trigger, a.season);
      const verdict: LegacyUnfreezeVerdict = ev.outcome === 'UNFROZEN' ?'SUPPORTED' : 'UNSUPPORTED';
      const state = assetState(save, u.pickId, a.date);
      const action: LegacyRepairAction = verdict === 'SUPPORTED' ? 'KEEP'
        : state === 'UNTOUCHED' ? 'REFREEZE' : state === 'MOVED_AFTER_UNFREEZE' ? 'REFREEZE_CONFLICT' : 'SURFACE_ONLY';
      findings.push({
        pickId: u.pickId, teamId: u.teamId, draftYear: u.draftYear, triggerSeason: trigger, unfrozenSeason: a.season, unfrozenOn: a.date,
        verdict, reason: verdict === 'SUPPORTED' ? ev.reason
          : `Recorded unfreeze at the ${a.season} close is not supported by saved apron history (${ev.outcome}: ${ev.reason})`,
        unknownSeasons: ev.unknownSeasons, seasonsBelow: ev.seasonsBelow, assetState: state, action,
        diagnostic: action === 'REFREEZE_CONFLICT' || action === 'SURFACE_ONLY' ? 'INFORMATIONAL' : 'NONE',
      });
    }
  }
  const version = createHash('sha256').update(JSON.stringify(findings)).digest('hex');
  return { findings, repaired: Object.values(repairs).sort((x, y) => x.pickId.localeCompare(y.pickId) || x.unfrozenSeason - y.unfrozenSeason), version };
}

/** Pick ids whose unrepaired legacy unfreeze is unsupported and that are still live: consumers treat them as frozen. */
export function legacyUnfreezeRestrictedPickIds(save: SaveHandle): ReadonlySet<string> {
  return new Set(auditLegacyUnfreezes(save).findings.filter((f) => f.verdict === 'UNSUPPORTED' && f.assetState !== 'RESOLVED').map((f) => f.pickId));
}

/**
 * Apply every pending finding inside the caller's transaction (season close or the repair command).
 * Idempotent: repaired picks are not audited again. Returns the records written.
 */
export function applyLegacyUnfreezeRepairInTransaction(save: SaveHandle, date: string): FrozenPickRepairRecord[] {
  if (!save.sqlite.inTransaction) throw new Error('Legacy frozen-pick repair requires a transaction boundary.');
  const { findings } = auditLegacyUnfreezes(save);
  if (!findings.length) return [];
  const latest = savedFrozenPickAssessments(save).at(-1)!.season;
  const userTeamId = savedMetaColumnsIfAny(save)?.userTeamId ?? null;
  const records: FrozenPickRepairRecord[] = [];
  const events: OffseasonEvent[] = [];
  for (const f of findings) {
    if (f.action === 'REFREEZE' || f.action === 'REFREEZE_CONFLICT') {
      // Restriction only: ownership/history are untouched; the lifecycle re-evaluates with real evidence.
      save.db.update(draftPick).set({ frozenTriggerSeason: f.triggerSeason, frozenPermanent: false, penaltyMoveToEnd: false }).where(eq(draftPick.id, f.pickId)).run();
    }
    records.push({ ...f, version: 1, repairedOn: date, appliedAfterSeason: latest });
    if (f.verdict === 'UNSUPPORTED') {
      events.push({ id: `${latest}:LEGACY_UNFREEZE_REPAIR:${f.pickId}`, season: latest, date, kind: 'LEGACY_UNFREEZE_REPAIR', entityId: f.teamId,
        summary: `${f.teamId}'s ${f.draftYear} first-round pick: the ${f.unfrozenSeason} unfreeze lacked proven apron history (${f.action}).` });
      const owner = save.db.select({ o: draftPick.currentOwnerId }).from(draftPick).where(eq(draftPick.id, f.pickId)).get()?.o;
      if (userTeamId && (f.teamId === userTeamId || owner === userTeamId)) {
        save.db.insert(inboxMessage).values({ id: `legacy-unfreeze-${f.pickId}`, date, category: 'LEAGUE', from: 'League office',
          subject: `${f.draftYear} first-round pick: unfreeze record corrected`,
          body: `${f.reason}. ${f.action === 'SURFACE_ONLY' ? 'The pick has already been used, so nothing was changed.'
            : `The pick is frozen again until the Second Apron evaluation can prove an outcome${f.action === 'REFREEZE_CONFLICT' ? '; it was traded after the unfreeze, and that trade and its current owner stand' : ''}.`}`,
          actions: [], read: false, resolved: false }).run();
      }
    }
  }
  writeOffseasonSettings(save, (off) => ({ ...off, frozenPickRepairs: { ...savedFrozenPickRepairs(save), ...Object.fromEntries(records.map((r) => [repairKey(r.pickId, r.unfrozenSeason), r])) } }));
  recordEvents(save, events);
  return records;
}

export class FrozenPickRepairError extends Error {
  constructor(readonly statusCode: 400 | 409 | 503, readonly code: 'INVALID_REQUEST' | 'STALE_VERSION' | 'SAVE_BUSY', message: string) {
    super(message);
    this.name = 'FrozenPickRepairError';
  }
}

/** The canonical repair command: one IMMEDIATE transaction, guarded by the preview's version. */
export function repairLegacyUnfreezes(save: SaveHandle, raw: unknown): { applied: FrozenPickRepairRecord[]; audit: LegacyUnfreezeAudit } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FrozenPickRepairError(400, 'INVALID_REQUEST', 'The body must be a JSON object.');
  const { expectedVersion, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) throw new FrozenPickRepairError(400, 'INVALID_REQUEST', `Unknown field(s): ${Object.keys(rest).join(', ')}.`);
  if (typeof expectedVersion !== 'string' || !/^[0-9a-f]{64}$/.test(expectedVersion)) throw new FrozenPickRepairError(400, 'INVALID_REQUEST', 'expectedVersion must be the version returned by the audit preview.');
  try {
    return save.sqlite.transaction(() => {
      const before = auditLegacyUnfreezes(save);
      if (before.version !== expectedVersion) throw new FrozenPickRepairError(409, 'STALE_VERSION', 'The frozen-pick evidence changed since the preview. Reload and try again.');
      const date = savedMetaColumns(save).currentDate;
      const applied = applyLegacyUnfreezeRepairInTransaction(save, date);
      return { applied, audit: auditLegacyUnfreezes(save) };
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new FrozenPickRepairError(503, 'SAVE_BUSY', 'The save is busy with another change. Nothing was changed; try again.');
    throw error;
  }
}
