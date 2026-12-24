import { buildLeagueCalendar, deriveLeagueFinancials } from '@nba/cba';
import { draftPick, inboxMessage, openSaveDb, saveMeta, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { changes, cleanup, fixture, insertFinancialsRow, teamId, tempPath, track, USER } from '../draft/testFixture.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import { recordSeasonApronHistory } from './apronHistory.js';
import { evaluateSeasonFrozenPicks, savedFrozenPickAssessment, type SeasonFrozenPicksAssessment } from './frozenPicks.js';
import { recordedFrozenPicks } from './frozenPickRecords.js';
import {
  applyLegacyUnfreezeRepairInTransaction, auditLegacyUnfreezes, FrozenPickRepairError, legacyUnfreezeRestrictedPickIds,
  repairLegacyUnfreezes, repairKey, savedFrozenPickRepairs,
} from './frozenPickRepair.js';
import { writeOffseasonSettings } from './store.js';

afterEach(cleanup);

const pickId = '2034-R1-T05';
const endOf = (year: number) => buildLeagueCalendar(year).keyDates.regularSeasonEnd;
const lfFor = (year: number) => deriveLeagueFinancials(year, 170_000_000);
const pick = (save: SaveHandle) => save.db.select().from(draftPick).where(eq(draftPick.id, pickId)).get()!;

/** Real lifecycle close with an explicit fixture closing salary (same authority as tax assessment). */
function assessedYear(save: SaveHandle, year: number, above = false) {
  const lf = lfFor(year);
  return save.sqlite.transaction(() => {
    recordSeasonApronHistory(save, year, endOf(year), lf, [{ teamId: USER, salary: above ? lf.apron2 + 1 : lf.cap }]);
    return evaluateSeasonFrozenPicks(save, year, endOf(year), lf);
  }).immediate();
}
const historyOnly = (save: SaveHandle, year: number) => save.sqlite.transaction(() =>
  recordSeasonApronHistory(save, year, endOf(year), lfFor(year), [{ teamId: USER, salary: lfFor(year).cap }])).immediate();

/**
 * LEGACY FIXTURE (labelled): the pre-2A writer counted missing apron years as "below" and wrote this 2029
 * receipt plus the cleared flags. Real 2026 freeze and real 2027 history precede it; 2028 is unknown
 * unless `with2028` records it.
 */
function legacySave(opts: { with2028?: boolean; path?: string } = {}) {
  const save = fixture({ open: false, ...(opts.path ? { path: opts.path } : {}) });
  // Same trade-validation context as frozenPicks.test (verified 2026 inputs, end of the 2026 season).
  insertFinancialsRow(save, 2026, []);
  save.db.update(saveMeta).set({ currentDate: endOf(2026) }).run();
  assessedYear(save, 2026, true);
  assessedYear(save, 2027);
  if (opts.with2028) historyOnly(save, 2028);
  historyOnly(save, 2029);
  const legacy: SeasonFrozenPicksAssessment = { version: 1, season: 2029, date: endOf(2029), frozenPicks: [], penaltyPicks: [], unfrozenPicks: [{ pickId, teamId: USER, draftYear: 2034 }] };
  save.sqlite.transaction(() => {
    writeOffseasonSettings(save, (off) => ({ ...off, frozenPickAssessments: { ...(off.frozenPickAssessments as object), 2029: legacy } }));
    save.db.update(draftPick).set({ frozenTriggerSeason: null, frozenPermanent: false, penaltyMoveToEnd: false }).where(eq(draftPick.id, pickId)).run();
  }).immediate();
  return save;
}
const tradeIt = (save: SaveHandle) => validateTradeProposal(save, { teams: [USER, teamId(1)], assets: [{ kind: 'PICK' as const, pickId, from: USER, to: teamId(1) }] });
const frozenViolation = (save: SaveHandle) => tradeIt(save).validation.violations.some((v) => v.code === 'FROZEN_PICK' && v.assetId === pickId);

describe('U16 legacy unfreeze audit (no write) and consumer restriction', () => {
  it('flags an unfreeze made on missing history as UNSUPPORTED, writes nothing, and trade/CPU consumers treat the pick as frozen', () => {
    const save = legacySave();
    expect(recordedFrozenPicks(save).get(pickId)).toMatchObject({ state: 'UNFROZEN', decidedSeason: 2029 });
    const writes = changes(save);
    const audit = auditLegacyUnfreezes(save);
    expect(audit.findings).toEqual([expect.objectContaining({
      pickId, teamId: USER, triggerSeason: 2026, unfrozenSeason: 2029, verdict: 'UNSUPPORTED', unknownSeasons: [2028],
      assetState: 'UNTOUCHED', action: 'REFREEZE', diagnostic: 'NONE',
    })]);
    expect(audit.version).toMatch(/^[0-9a-f]{64}$/);
    expect(changes(save)).toBe(writes);
    expect(pick(save).frozenTriggerSeason).toBeNull();
    expect(legacyUnfreezeRestrictedPickIds(save).has(pickId)).toBe(true);
    expect(frozenViolation(save)).toBe(true);
  });

  it('a supported legacy unfreeze (three proven below seasons) is kept and not restricted', () => {
    const save = legacySave({ with2028: true });
    const audit = auditLegacyUnfreezes(save);
    expect(audit.findings).toEqual([expect.objectContaining({ pickId, verdict: 'SUPPORTED', action: 'KEEP', unknownSeasons: [] })]);
    expect(legacyUnfreezeRestrictedPickIds(save).size).toBe(0);
    expect(frozenViolation(save)).toBe(false);
  });
});

describe('U16 canonical repair command (append-only)', () => {
  it('re-freezes the untouched pick, keeps the original receipt, replays as FROZEN, is idempotent, survives reopen, and the next close re-evaluates with real evidence', () => {
    const path = tempPath();
    let save = legacySave({ path });
    const original = savedFrozenPickAssessment(save, 2029);
    const audit = auditLegacyUnfreezes(save);
    expect(() => repairLegacyUnfreezes(save, { expectedVersion: '0'.repeat(64) })).toThrow(FrozenPickRepairError);
    expect(() => repairLegacyUnfreezes(save, { expectedVersion: audit.version, force: true })).toThrow(/Unknown field/);
    expect(pick(save).frozenTriggerSeason).toBeNull();

    const out = repairLegacyUnfreezes(save, { expectedVersion: audit.version });
    expect(out.applied).toEqual([expect.objectContaining({ pickId, action: 'REFREEZE', unfrozenSeason: 2029, appliedAfterSeason: 2029, version: 1 })]);
    expect(out.audit.findings).toEqual([]);
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: 2026, frozenPermanent: false, penaltyMoveToEnd: false, currentOwnerId: USER });
    expect(savedFrozenPickAssessment(save, 2029)).toEqual(original);
    expect(recordedFrozenPicks(save).get(pickId)).toMatchObject({ state: 'FROZEN', triggerSeason: 2026 });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `legacy-unfreeze-${pickId}`)).all()).toHaveLength(1);
    expect(frozenViolation(save)).toBe(true);

    const writes = changes(save);
    const again = repairLegacyUnfreezes(save, { expectedVersion: out.audit.version });
    expect(again.applied).toEqual([]);
    expect(changes(save)).toBe(writes);

    save.close();
    save = track(openSaveDb(path));
    expect(pick(save).frozenTriggerSeason).toBe(2026);
    expect(Object.keys(savedFrozenPickRepairs(save))).toEqual([repairKey(pickId, 2029)]);

    // 2030 proven below: 2027, 2029, 2030 now make 2-of-4 impossible, so the real lifecycle unfreezes it.
    assessedYear(save, 2030);
    expect(pick(save).frozenTriggerSeason).toBeNull();
    expect(savedFrozenPickAssessment(save, 2030)?.unfrozenPicks).toContainEqual({ pickId, teamId: USER, draftYear: 2034 });
    // The legitimate unfreeze audits as SUPPORTED and does not overwrite the repair record.
    expect(auditLegacyUnfreezes(save).findings).toEqual([expect.objectContaining({ unfrozenSeason: 2030, verdict: 'SUPPORTED', action: 'KEEP' })]);
    expect(savedFrozenPickRepairs(save)[repairKey(pickId, 2029)]).toMatchObject({ action: 'REFREEZE' });
  });

  it('the season close applies the repair at its transaction boundary before evaluating', () => {
    const save = legacySave();
    const a = assessedYear(save, 2030, true);
    expect(savedFrozenPickRepairs(save)[repairKey(pickId, 2029)]).toMatchObject({ action: 'REFREEZE' });
    // Re-frozen, then evaluated in the same close: 2026 trigger, 2030 above + 2028 unknown keeps it frozen (not dropped, not unfrozen).
    expect(a?.unfrozenPicks).toEqual([]);
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: 2026, frozenPermanent: false });
  });

  it('a pick traded after the bad unfreeze keeps its trade and owner, is re-frozen, with an informational diagnostic', () => {
    const save = legacySave();
    save.sqlite.transaction(() => {
      // Dated after the 2029-30 close that recorded the unfreeze.
      save.db.insert(trade).values({ id: 'legacy-trade', date: '2030-07-01', season: 2030, teamIds: [USER, teamId(1)], matchingPlan: {}, createdTpeIds: [], hardCapsTriggered: [], consents: [], status: 'EXECUTED' }).run();
      save.db.insert(tradeAsset).values({ id: 'legacy-trade-pick', tradeId: 'legacy-trade', assetType: 'PICK', fromTeamId: USER, toTeamId: teamId(1), refId: pickId }).run();
      save.db.update(draftPick).set({ currentOwnerId: teamId(1) }).where(eq(draftPick.id, pickId)).run();
    }).immediate();
    const audit = auditLegacyUnfreezes(save);
    expect(audit.findings[0]).toMatchObject({ assetState: 'MOVED_AFTER_UNFREEZE', action: 'REFREEZE_CONFLICT', diagnostic: 'INFORMATIONAL' });
    repairLegacyUnfreezes(save, { expectedVersion: audit.version });
    expect(pick(save)).toMatchObject({ currentOwnerId: teamId(1), frozenTriggerSeason: 2026 });
    expect(save.db.select().from(trade).where(eq(trade.id, 'legacy-trade')).get()).toBeDefined();
  });

  it('a selected/resolved pick is never rewritten: informational diagnostic only, and not restricted', () => {
    const save = legacySave();
    save.db.update(draftPick).set({ resolvedPickNumber: 5, conveyed: false }).where(eq(draftPick.id, pickId)).run();
    const audit = auditLegacyUnfreezes(save);
    expect(audit.findings[0]).toMatchObject({ assetState: 'RESOLVED', action: 'SURFACE_ONLY', diagnostic: 'INFORMATIONAL' });
    expect(legacyUnfreezeRestrictedPickIds(save).size).toBe(0);
    repairLegacyUnfreezes(save, { expectedVersion: audit.version });
    expect(pick(save)).toMatchObject({ frozenTriggerSeason: null, resolvedPickNumber: 5 });
    expect(recordedFrozenPicks(save).get(pickId)!.state).toBe('UNFROZEN');
    expect(savedFrozenPickRepairs(save)[repairKey(pickId, 2029)]).toMatchObject({ action: 'SURFACE_ONLY', diagnostic: 'INFORMATIONAL' });
  });

  it('a late failure in the boundary transaction rolls the repair back completely', () => {
    const save = legacySave();
    const writes = changes(save);
    expect(() => save.sqlite.transaction(() => {
      expect(applyLegacyUnfreezeRepairInTransaction(save, endOf(2029))).toHaveLength(1);
      throw new Error('late failure');
    }).immediate()).toThrow('late failure');
    expect(pick(save).frozenTriggerSeason).toBeNull();
    expect(savedFrozenPickRepairs(save)).toEqual({});
    expect(auditLegacyUnfreezes(save).findings).toHaveLength(1);
    expect(changes(save)).toBeGreaterThanOrEqual(writes);
    expect(() => applyLegacyUnfreezeRepairInTransaction(save, endOf(2029))).toThrow(/transaction boundary/);
  });

  it('command errors carry the route status codes: 400 malformed, 409 stale (nothing written)', () => {
    const save = legacySave();
    const writes = changes(save);
    const code = (body: unknown) => { try { repairLegacyUnfreezes(save, body); return null; } catch (e) { return [(e as FrozenPickRepairError).statusCode, (e as FrozenPickRepairError).code]; } };
    expect(code({ expectedVersion: 'x' })).toEqual([400, 'INVALID_REQUEST']);
    expect(code([])).toEqual([400, 'INVALID_REQUEST']);
    expect(code({ expectedVersion: '1'.repeat(64) })).toEqual([409, 'STALE_VERSION']);
    expect(changes(save)).toBe(writes);
  });
});
