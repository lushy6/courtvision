import { contract, contractYear, draftPick, lotteryResult, openSaveDb, person, pickProtection, player, playoffSeries, rosterSlot, saveMeta, season, swapRight, team } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { writeFileSync } from 'node:fs';
import { addDays } from '@nba/core';
import { buildLeagueCalendar, deriveLeagueFinancials } from '@nba/cba';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancialsRow, runDraft, tempPath, testRookieScale, track } from '../draft/testFixture.js';
import { ensurePickInventory, pickInventoryState, progressPickInventory } from './pickInventory.js';
import { hydratePickSource } from './pickSource.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { draftReadiness, ensureDraftClass } from '../draft/service.js';
import { selectProspect } from '../draft/select.js';
import { draftRoomView } from '../draft/room.js';
import { resolveFirstRoundRights } from '../season/pickRights.js';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { rolloverReadiness, startNextSeason } from '../offseason/rollover.js';
import { writeOffseasonSettings } from '../offseason/store.js';
import { inspect, validateTradeProposal } from '../transactions/tradeService.js';
import { nextTradableDraftYear } from './pickHorizon.js';

afterEach(cleanup);
function seeded(path = ':memory:') {
  const s = fixture({ path, financials: 'scale', secondRound: 'published' });
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', records: [], conditions: [] } } }).run();
  for (let y = 2028; y <= 2033; y++) for (const t of s.db.select().from(team).all()) for (const round of [1, 2]) {
    s.db.insert(draftPick).values({ id: `${y}-R${round}-${t.id}`, draftYear: y, round, originalOwnerId: t.id, currentOwnerId: t.id,
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  }
  return s;
}
const rows = (s: ReturnType<typeof seeded>) => s.db.select().from(draftPick).all();
describe('rolling future-pick inventory', () => {
  it.each(['missing protection value', 'incomplete affected-team note'] as const)('refuses %s before generating inventory or changing original evidence', invalid => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    const meta = s.db.select().from(saveMeta).get()!;
    const source = { version: 1, season: 2026, asOf: '2026-10-01', records: [] as Record<string, unknown>[], conditions: [] as Record<string, unknown>[] };
    let location: string;
    if (invalid === 'missing protection value') {
      source.records.push({ id: '2033-R1-T00', draftYear: 2033, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T01',
        protection: { kind: 'TOP_N' }, conditionText: 'Synthetic protected entitlement', source: 'Synthetic test evidence' });
      location = 'pickSource.records[0].protection.n';
    } else {
      source.conditions.push({ kind: 'CONDITION', draftYear: 2033, round: 1, originalOwnerId: 'T00',
        conditionText: 'Synthetic incomplete affected-team clause', source: 'Synthetic test evidence' });
      location = 'pickSource.conditions[0].involvedTeamIds';
    }
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: source } }).run();
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    let error: unknown;
    try { ensurePickInventory(s); } catch (failure) { error = failure; }
    expect(error).toMatchObject({ name: 'PickInventoryError', code: 'PICK_INVENTORY_SOURCE_REQUIRED', message: expect.stringContaining(location) });
    expect(rows(s)).toEqual(before);
    expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
    progressPickInventory(s);
    expect(rows(s)).toEqual(before);
    expect(s.db.select().from(saveMeta).get()!.settings.pickSource).toEqual(source);
    expect(pickInventoryState(s)?.horizons[2028]).toMatchObject({ status: 'BLOCKED', code: 'PICK_INVENTORY_SOURCE_REQUIRED', detail: expect.stringContaining(location) });
    const changes = s.sqlite.prepare('SELECT total_changes() n').get();
    progressPickInventory(s);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes);
  });

  it('persists only diagnostic paths and a count, never raw source values, in the durable blocker detail', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    const meta = s.db.select().from(saveMeta).get()!;
    const marker = 'RAW-INPUT-MARKER-'.repeat(20);
    const source = { version: 1, season: 2026, asOf: '2026-10-01', conditions: [], records: [
      { id: '2033-R1-T00', draftYear: 2033, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T01', protection: { kind: marker },
        conditionText: 'Synthetic protected entitlement', source: 'Synthetic test evidence' },
      { id: '2033-R1-T02', draftYear: 2033, round: 7, originalOwnerId: 'T02', currentOwnerId: 'T03',
        conditionText: 'Synthetic invalid round', source: 'Synthetic test evidence' },
    ] };
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: source } }).run();
    let error: unknown;
    try { ensurePickInventory(s); } catch (failure) { error = failure; }
    expect(error).toMatchObject({ code: 'PICK_INVENTORY_SOURCE_REQUIRED' });
    expect((error as Error).message).not.toContain('RAW-INPUT-MARKER');
    progressPickInventory(s);
    const detail = pickInventoryState(s)!.horizons[2028]!.detail!;
    expect(detail).toMatch(/\b[2-9]\d* diagnostics?\b/);
    expect(detail).toContain('pickSource.records[0].protection');
    expect(detail).toContain('pickSource.records[1].round');
    expect(detail).not.toContain('RAW-INPUT-MARKER');
    expect(detail).not.toContain('7');
    expect(s.db.select().from(saveMeta).get()!.settings.pickSource).toEqual(source);
  });

  it('bounds raw unknown-field key text in the durable blocker detail', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    const meta = s.db.select().from(saveMeta).get()!;
    const rawKey = 'RAW-KEY-MARKER-'.repeat(30);
    const source = { version: 1, season: 2026, asOf: '2026-10-01', conditions: [], records: [
      { id: '2033-R1-T00', draftYear: 2033, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T01', [rawKey]: 1,
        conditionText: 'Synthetic entitlement', source: 'Synthetic test evidence' },
    ] };
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: source } }).run();
    expect(() => ensurePickInventory(s)).toThrow(expect.objectContaining({ code: 'PICK_INVENTORY_SOURCE_REQUIRED' }));
    progressPickInventory(s);
    const detail = pickInventoryState(s)!.horizons[2028]!.detail!;
    expect(detail).toContain('pickSource.records[0]');
    expect(detail).not.toContain('RAW-KEY-MARKER-RAW-KEY-MARKER-RAW-KEY-MARKER');
    expect(detail.length).toBeLessThanOrEqual(1200);
  });

  it('shares the existing trade horizon across draft opening, cap-year change and October rollover', () => {
    expect(nextTradableDraftYear(2026, '2027-06-19', 'POST_FINALS_PRE_DRAFT')).toBe(2027);
    expect(nextTradableDraftYear(2026, '2027-06-24', 'DRAFT')).toBe(2028);
    expect(nextTradableDraftYear(2026, '2027-06-30', 'PRE_FREE_AGENCY')).toBe(2028);
    expect(nextTradableDraftYear(2026, '2027-07-01', 'MORATORIUM')).toBe(2028);
    expect(nextTradableDraftYear(2027, '2027-10-05', 'TRAINING_CAMP_PRESEASON')).toBe(2028);
  });
  it('extends all saved teams and both rounds through draft and two rolled season windows, retry and reopen', () => {
    const path = tempPath(); let s = seeded(path);
    expect(ensurePickInventory(s)).toBe(0);
    s.db.update(season).set({ phase: 'DRAFT' }).run();
    expect(ensurePickInventory(s)).toBe(60);
    for (const [year, date] of [[2027, '2027-10-05'], [2028, '2028-10-05']] as const) {
      s.db.insert(season).values({ season: year, phase: 'TRAINING_CAMP_PRESEASON' }).run();
      s.db.update(saveMeta).set({ currentDate: date }).run();
      ensurePickInventory(s);
    }
    for (let y = 2029; y <= 2035; y++) for (const t of s.db.select().from(team).all()) for (const round of [1, 2]) {
      expect(rows(s).filter(p => p.draftYear === y && p.round === round && p.originalOwnerId === t.id)).toHaveLength(1);
    }
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    expect(ensurePickInventory(s)).toBe(0);
    s.close(); s = track(openSaveDb(path));
    expect(ensurePickInventory(s)).toBe(0); expect(rows(s)).toEqual(before);
    expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
  });
  it('preserves noncanonical frozen, owed, chained and extinguished tuples without creating canonical replacements', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    const existing = { id: 'legacy-owed', draftYear: 2034, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T01',
      frozenTriggerSeason: 2026, frozenPermanent: true, penaltyMoveToEnd: true, extinguished: true, chainParentId: 'r1-T00' };
    s.db.insert(draftPick).values(existing).run();
    s.db.insert(pickProtection).values({ id: 'legacy-prot', pickId: existing.id, seq: 0, year: 2034, kind: 'TOP_N', rangeMin: 1, rangeMax: 4, fallback: 'EXTINGUISH' }).run();
    const before = rows(s).find(p => p.id === existing.id);
    expect(ensurePickInventory(s)).toBe(59);
    expect(rows(s).find(p => p.id === existing.id)).toEqual(before);
    expect(rows(s).some(p => p.id === '2034-R1-T00')).toBe(false);
  });
  it('refuses missing source obligations and duplicate tuples without partial additions', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.delete(draftPick).where(eq(draftPick.id, '2033-R1-T00')).run();
    const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/2033.*source/i); expect(rows(s)).toEqual(before);
  });
  it('refuses alternate-ID duplicate tuple claims and missing source-conditioned future assets', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    const old = rows(s).find(p => p.id === '2033-R1-T00')!;
    s.db.insert(draftPick).values({ ...old, id: 'duplicate-source-row' }).run();
    expect(() => ensurePickInventory(s)).toThrow(/multiple saved tuple claims/);
    s.db.delete(draftPick).where(eq(draftPick.id, 'duplicate-source-row')).run();
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', records: [], conditions: [
      { draftYear: 2034, round: 1, originalOwnerId: 'T00', involvedTeamIds: ['T00', 'T01'], kind: 'POOL', conditionText: 'Unresolved ownership', source: 'Synthetic inventory test evidence' },
    ] } } }).run();
    const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/2034-R1-T00.*source/); expect(rows(s)).toEqual(before);
  });
  it('does not invent a second-round rollover target even when the corresponding first already exists', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.insert(draftPick).values({ id: '2034-R1-T00', draftYear: 2034, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T00',
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, pickSource: { version: 1, season: 2026, asOf: '2026-10-01', conditions: [], records: [
      { id: '2033-R2-T00', draftYear: 2033, round: 2, originalOwnerId: 'T00', currentOwnerId: 'T01', protection: { kind: 'TOP_N', n: 4 }, ifProtected: { kind: 'ROLLOVER' }, conditionText: 'Synthetic second-round rollover', source: 'Synthetic inventory test evidence' },
    ] } } }).run();
    const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/2034-R2-T00.*source/); expect(rows(s)).toEqual(before);
  });
  it('records actionable source refusal once per boundary and never mutates from the status reader', () => {
    const s = fixture(); const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/Hydrate the original league pick source/);
    progressPickInventory(s);
    expect(pickInventoryState(s)?.horizons[2027]).toMatchObject({ status: 'BLOCKED', code: 'PICK_INVENTORY_SOURCE_REQUIRED' });
    const changes = s.sqlite.prepare('SELECT total_changes() n').get();
    progressPickInventory(s); pickInventoryState(s);
    expect(s.sqlite.prepare('SELECT total_changes() n').get()).toEqual(changes); expect(rows(s)).toEqual(before);
  });
  it('refuses growth when an exchange references a missing noncanonical asset whose original tuple is unknown', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.insert(draftPick).values({ id: '2034-R1-T01', draftYear: 2034, round: 1, originalOwnerId: 'T01', currentOwnerId: 'T01',
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    s.db.insert(swapRight).values({ id: 'unknown-pool', holderTeamId: 'T00', counterpartyTeamId: 'T01', draftYear: 2034, round: 1,
      kind: 'FAVORABLE', pool: ['missing-legacy-asset', '2034-R1-T01'] }).run();
    const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/missing.*exchange.*source/i); expect(rows(s)).toEqual(before);
  });
  it('extends at the actual calendar draft opening before any selection, and rolls the boundary back on a late failure', () => {
    const s = seeded(), cal = buildLeagueCalendar(2026);
    insertFinancialsRow(s, 2026, testRookieScale());
    s.db.update(saveMeta).set({ currentDate: addDays(cal.keyDates.draftNight1, -1) }).run();
    expect(rows(s).some(p => p.draftYear === 2034)).toBe(false);
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    s.sqlite.exec("CREATE TRIGGER fail_boundary BEFORE INSERT ON draft_pick WHEN NEW.draft_year=2034 BEGIN SELECT RAISE(ABORT, 'draft boundary failure'); END");
    expect(() => advanceOffseason(s, draftReadiness, 'day')).toThrow('draft boundary failure');
    expect(rows(s)).toEqual(before); expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
    s.sqlite.exec('DROP TRIGGER fail_boundary');
    advanceOffseason(s, draftReadiness, 'day');
    expect(rows(s).filter(p => p.draftYear === 2034)).toHaveLength(60);
    expect(rows(s).filter(p => p.draftYear === 2027 && p.resolvedPlayerId !== null)).toHaveLength(0);
  });
  it('hydrates legacy source only when generated extras have exact persisted insertion provenance', () => {
    const s = seeded();
    for (const p of rows(s).filter(p => p.draftYear === 2027)) s.db.update(draftPick).set({ id: `2027-R${p.round}-${p.originalOwnerId}`, currentOwnerId: p.originalOwnerId }).where(eq(draftPick.id, p.id)).run();
    s.db.update(season).set({ phase: 'DRAFT' }).run(); ensurePickInventory(s);
    const sourcePath = `${tempPath()}.json`;
    writeFileSync(sourcePath, JSON.stringify({ meta: { season: 2026 }, teams: s.db.select().from(team).all(), picks: { asOf: '2026-10-01', records: [], unmodelled: [] } }));
    const meta = s.db.select().from(saveMeta).get()!; const { pickSource: ignored, ...settings } = meta.settings;
    s.db.update(saveMeta).set({ settings }).run();
    expect(hydratePickSource(s, sourcePath)).toBe(true);
    s.db.update(saveMeta).set({ settings }).run();
    s.db.update(draftPick).set({ currentOwnerId: 'T01' }).where(eq(draftPick.id, '2034-R1-T00')).run();
    expect(hydratePickSource(s, sourcePath)).toBe(false);
  });
  it('exposes generated far-horizon assets to real trade/Stepien reads and rejects consecutive-first disposal without read writes', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run(); ensurePickInventory(s);
    insertFinancialsRow(s, 2026, testRookieScale());
    const proposal = { teams: ['T05', 'T06'], assets: [
      { kind: 'PICK', pickId: '2034-R1-T05', from: 'T05', to: 'T06' },
      { kind: 'PICK', pickId: '2033-R1-T05', from: 'T05', to: 'T06' },
    ] } as const;
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    const inspected = inspect(s, { teams: [...proposal.teams], assets: [...proposal.assets] });
    expect(inspected.ctx.nextDraftYear).toBe(2028);
    expect(inspected.ctx.picks['2034-R1-T05']).toMatchObject({ currentOwnerId: 'T05', draftYear: 2034 });
    expect(validateTradeProposal(s, proposal).validation.violations.map(v => v.code)).toContain('STEPIEN_VIOLATION');
    expect(rows(s)).toEqual(before); expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
  });
  it('materializes a generated future asset through the real rights resolver and draft selection consumes its saved owner', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run(); ensurePickInventory(s);
    // Arrange the later completed season as the draft fixture does; no simulated-season claim.
    s.db.insert(season).values({ season: 2033, phase: 'POST_FINALS_PRE_DRAFT' }).run();
    s.db.update(saveMeta).set({ currentDate: '2034-06-20' }).run();
    ensureDraftClass(s, 2034);
    s.db.insert(lotteryResult).values({ season: 2033, seeds: [], combos: [], draws: [], finalOrder: [], tieBreaks: [] }).run();
    s.db.insert(playoffSeries).values({ id: '2033-FINALS', season: 2033, round: 'FINALS', conference: null, highSeedTeamId: 'T29',
      lowSeedTeamId: 'T14', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'T29' }).run();
    for (const [i, t] of s.db.select().from(team).all().entries()) s.db.update(draftPick).set({ resolvedPickNumber: i + 1 }).where(eq(draftPick.id, `2034-R1-${t.id}`)).run();
    s.db.update(draftPick).set({ currentOwnerId: 'T05' }).where(eq(draftPick.id, '2034-R1-T00')).run();
    expect(resolveFirstRoundRights(s)).toBe(true);
    const room = draftRoomView(s);
    expect(room.onClock).toMatchObject({ pickId: '2034-R1-T00', teamId: 'T05' });
    const made = selectProspect(s, { pickId: '2034-R1-T00', prospectId: room.available[0]!.id });
    expect(made).toMatchObject({ pickId: '2034-R1-T00', teamId: 'T05' });
    expect(rows(s).find(p => p.id === '2034-R1-T00')?.resolvedPlayerId).toBe(made.playerId);
  });
  it('extends at a real readiness-verified season rollover and preserves atomic rollback, retry and reopen', () => {
    const path = tempPath(); let s = seeded(path);
    runDraft(s);
    for (const r of draftRights(s, 2027).rights.filter(r => r.isUser && r.round === 1)) retainDraftRights(s, { playerId: r.playerId });
    resolveCpuRookieRights(s, 2027);
    expect(draftReadiness(s, 2027).complete).toBe(true);
    const divisions = ['ATLANTIC', 'CENTRAL', 'SOUTHEAST', 'NORTHWEST', 'PACIFIC', 'SOUTHWEST'] as const;
    for (const [i, t] of s.db.select().from(team).all().entries()) {
      s.db.update(team).set({ division: divisions[Math.floor(i / 5)]! }).where(eq(team.id, t.id)).run();
      const n = s.db.select().from(contract).where(eq(contract.teamId, t.id)).all().length;
      for (let j = n; j < 14; j++) {
        const id = `vet-${t.id}-${j}`;
        s.db.insert(person).values({ id, firstName: 'Known', lastName: id, birthDate: '2000-01-01', nationality: [], kind: 'PLAYER' }).run();
        s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
        s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId: t.id, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
          tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
        for (const year of [2026, 2027]) s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId: t.id, season: year, baseSalary: 3_000_000,
          capHit: 3_000_000, taxHit: 3_000_000, guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
        s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: t.id, slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
      }
    }
    const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf } } }));
    advanceOffseason(s, draftReadiness, 'day');
    s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
    s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).run();
    expect(rolloverReadiness(s).blockers).toEqual([]);
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    s.sqlite.exec("CREATE TRIGGER fail_rollover_inventory BEFORE INSERT ON inbox_message WHEN NEW.id='rollover-2026' BEGIN SELECT RAISE(ABORT, 'late inventory rollover failure'); END");
    expect(() => startNextSeason(s, { season: 2026 })).toThrow('late inventory rollover failure');
    expect(rows(s)).toEqual(before); expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
    s.sqlite.exec('DROP TRIGGER fail_rollover_inventory');
    expect(startNextSeason(s, { season: 2026 }).applied).toBe(true);
    expect(rows(s).filter(p => p.draftYear === 2034)).toHaveLength(60);
    const after = rows(s), receipt = pickInventoryState(s);
    s.close(); s = track(openSaveDb(path));
    expect(startNextSeason(s, { season: 2026 }).applied).toBe(false);
    expect(rows(s)).toEqual(after); expect(pickInventoryState(s)).toEqual(receipt);
  }, 60_000);
  it('refuses a mismatched canonical ID even when a valid alternate-ID tuple exists, without picks or provenance writes', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.insert(draftPick).values({ id: 'legacy-2034-own', draftYear: 2034, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T00',
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    s.db.insert(draftPick).values({ id: '2034-R1-T00', draftYear: 2040, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T00',
      frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    const before = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    expect(() => ensurePickInventory(s)).toThrow(/collision/i);
    expect(rows(s)).toEqual(before);
    expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
    expect(pickInventoryState(s)).toBeUndefined();
  });
  it('refuses canonical-ID collisions and rolls back writes when provenance persistence fails', () => {
    const s = seeded(); s.db.update(season).set({ phase: 'DRAFT' }).run();
    s.db.insert(draftPick).values({ id: '2034-R1-T00', draftYear: 2040, round: 1, originalOwnerId: 'T00', currentOwnerId: 'T00', frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    const before = rows(s);
    expect(() => ensurePickInventory(s)).toThrow(/collision/i); expect(rows(s)).toEqual(before);
    s.db.delete(draftPick).where(eq(draftPick.id, '2034-R1-T00')).run();
    const clean = rows(s), settings = s.db.select().from(saveMeta).get()!.settings;
    s.sqlite.exec("CREATE TRIGGER fail_inventory BEFORE UPDATE ON save_meta BEGIN SELECT RAISE(ABORT, 'inventory provenance failure'); END");
    expect(() => ensurePickInventory(s)).toThrow('inventory provenance failure');
    expect(rows(s)).toEqual(clean); expect(s.db.select().from(saveMeta).get()!.settings).toEqual(settings);
  });
});
