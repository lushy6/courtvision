import { NATIVE_PROVENANCE } from '../contracts/extensionProducerAuthority.js';
import { projectProducerHistoryAt, writeNativeHistoryPairInTransaction } from '../contracts/extensionHistoryProducer.js';
import { createHash } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import Fastify from 'fastify';
import { buildLeagueCalendar, deriveLeagueFinancials, projectedRookieScaleFromSecondary2026For } from '@nba/cba';
import { ATTRIBUTE_KEYS, contract, contractYear, draftPick, expenseLedger, facility, freeAgent, game, injury, leagueCalendar, leagueFinancials, openSaveDb, owner, person, player, playerAttributes, playerSeasonStats, rosterSlot, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { cleanup, financialsRowFor, fixture, insertFinancials, runDraft, tempPath, testRookieScale, track } from '../draft/testFixture.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { importTrustedExtensionEvidence } from '../contracts/extensionEvidence.js';
import { submitExtensionOffer } from '../contracts/extensionOfferService.js';
import { readExtensions, previewExtension } from '../contracts/extensionReadService.js';
import { evaluateExtensionWillingness } from '../contracts/extensionDecisions.js';
import { reconcileAcceptedExtensionsInTransaction } from '../contracts/extensionSettlement.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { ensureProjectedRookieScale, seasonFinancials } from '../save/financials.js';
import { readNamespace } from '../save/namespaceStore.js';
import { SaveReader } from '../save/readModel.js';
import { advanceOffseason } from './calendar.js';
import { advance } from '../season/loop.js';
import { registerOffseasonRoutes } from './routes.js';
import { rolloverReadiness, startNextSeason } from './rollover.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';
import { offseasonReadiness } from './service.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { expiringContracts } from './qualifyingOffers.js';

afterEach(cleanup);
// Published historical anchors followed by the exact persisted fictional 2027 cap.
// New saves anchor the GAME projection on the secondary-sourced, user-approved 2026 table.
const chain = [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: 170_000_000 }];
function ready(path = ':memory:', beforeLastDay?: (s: SaveHandle) => void) {
  const s = fixture({ path, financials: 'scale', secondRound: 'published' });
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
      s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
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
  beforeLastDay?.(s);
  advanceOffseason(s, draftReadiness, 'day');
  s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  // Historical game must survive unchanged, including its score and stable id.
  s.db.insert(game).values({ id: '2026-old', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: 'T00', awayTeamId: 'T15',
    homeScore: 101, awayScore: 99, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  s.db.insert(playerSeasonStats).values({ playerId: 'vet-T05-0', season: 2026, teamId: 'T05', seasonType: 'REGULAR_SEASON', gp: 82, gs: 50, secondsDs: 999_000,
    pts: 1001, fgm: 401, fga: 900, fg3m: 80, fg3a: 220, ftm: 119, fta: 150, orb: 90, drb: 250, ast: 180, stl: 50, blk: 20, tov: 100, pf: 150, plusMinus: 99 }).run();
  return s;
}
function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}
const input = { season: 2026 };
describe('bounded annual rollover against real draft readiness', { timeout: 60_000 }, () => {
  it('charges saved facility upkeep once per ending season, with preview/rollback/reopen/restore proof', () => {
    const path = tempPath(); let s = ready(path);
    s.db.update(person).set({ birthDate: '2006-01-01' }).run();
    ensureFranchiseOwners(s);
    s.db.update(owner).set({ cashReserves: 50_000_000 }).where(eq(owner.teamId, 'T05')).run();
    // The committed upkeep value is authority, rather than a newly looked-up tier price.
    s.db.insert(facility).values({ id: 'saved-practice', teamId: 'T05', type: 'PRACTICE_FACILITY', tier: 3, annualUpkeep: 1_234_567, upgradeInProgress: false }).run();
    const before = snapshot(s);
    expect(s.sqlite.prepare("SELECT id FROM cba_evidence WHERE kind='EXTENSION_WINDOWS' AND season=2027").all()).toEqual([]);
    expect(rolloverReadiness(s).canStartNextSeason).toBe(true); expect(snapshot(s)).toBe(before);
    s.sqlite.exec("CREATE TRIGGER fail_upkeep_roll BEFORE INSERT ON inbox_message WHEN NEW.id='rollover-2026' BEGIN SELECT RAISE(ABORT, 'upkeep rollback injection'); END");
    expect(() => startNextSeason(s, input)).toThrow('upkeep rollback injection'); expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_upkeep_roll');
    const backup = tempPath(); s.sqlite.prepare('VACUUM INTO ?').run(backup);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(s.sqlite.prepare("SELECT id,source_kind FROM cba_evidence WHERE kind='EXTENSION_WINDOWS' AND season=2027").get()).toEqual({id:'rule-calendar:extension-windows:v1:2027',source_kind:'RULE_CALENDAR'});
    expect(s.db.select().from(owner).where(eq(owner.teamId, 'T05')).get()?.cashReserves).toBe(48_765_433);
    expect(s.db.select().from(expenseLedger).where(eq(expenseLedger.teamId, 'T05')).all()).toContainEqual(expect.objectContaining({ category: 'FACILITY_UPKEEP', amount: 1_234_567, season: 2026 }));
    const after = snapshot(s); s.close(); s = track(openSaveDb(path));
    expect(startNextSeason(s, input).applied).toBe(false); expect(snapshot(s)).toBe(after);
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    expect(startNextSeason(s, input).applied).toBe(true); expect(snapshot(s)).toBe(after);
  });
  it('previews user retirement shortfalls as an undermanned warning (ruling 2026-11-14 (c)); the preview writes nothing, even after reopen', () => {
    const path = tempPath(); let s = ready(path);
    s.db.update(person).set({ birthDate: '2006-01-01' }).run();
    s.db.update(person).set({ birthDate: '1980-01-01' }).where(eq(person.id, 'vet-T05-0')).run();
    const before = snapshot(s);
    const preview = rolloverReadiness(s);
    expect(preview.blockers.filter(b => b.entityId === 'T05')).toEqual([]);
    expect(preview.warnings).toContainEqual(expect.objectContaining({ code: 'ROSTER_UNDERMANNED_ROLLOVER_WARNING', entityId: 'T05', detail: expect.stringContaining('Sign free agents to reach 14') }));
    expect(snapshot(s)).toBe(before);
    s.close(); s = track(openSaveDb(path));
    expect(rolloverReadiness(s)).toEqual(preview);
    expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s, input).applied).toBe(true);
  });
  it('retires before CPU fill, excludes a stale retired FA, and preserves history across rollback/reopen/replay', () => {
    const path = tempPath(); let s = ready(path);
    s.db.update(person).set({ birthDate: '2006-01-01' }).run();
    const retiring = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'T06')).all().find(r => r.playerId.startsWith('vet-'))!.playerId;
    s.db.update(person).set({ birthDate: '1980-01-01' }).where(eq(person.id, retiring)).run();
    s.db.insert(freeAgent).values({ id: 'stale-retiring-fa', playerId: retiring, season: 2027, type: 'UFA', birdLevel: 'NONE' }).run();
    s.db.insert(person).values({ id: 'healthy-fill', firstName: 'Healthy', lastName: 'Fill', birthDate: '2006-01-01', nationality: [], kind: 'PLAYER' }).run();
    s.db.insert(player).values({ personId: 'healthy-fill', positions: ['SF'], yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    s.db.insert(freeAgent).values({ id: 'healthy-fill-fa', playerId: 'healthy-fill', season: 2027, type: 'UFA', birdLevel: 'NONE' }).run();
    const years = s.db.select().from(contractYear).where(eq(contractYear.contractId, `c-${retiring}`)).all();
    const before = snapshot(s);
    const preview = rolloverReadiness(s);
    expect(preview.canStartNextSeason).toBe(true);
    expect(preview.rolloverActions?.fills).toContainEqual(expect.objectContaining({ teamId: 'T06' }));
    expect(preview.rolloverActions?.fills.some(f => f.playerId === retiring)).toBe(false);
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec("CREATE TRIGGER fail_retire_roll BEFORE INSERT ON league_calendar WHEN NEW.season=2027 BEGIN SELECT RAISE(ABORT, 'retirement rollback injection'); END");
    expect(() => startNextSeason(s, input)).toThrow('retirement rollback injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_retire_roll');
    const backup = tempPath(); s.sqlite.prepare('VACUUM INTO ?').run(backup);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(s.db.select().from(player).where(eq(player.personId, retiring)).get()?.retiredSeason).toBe(2026);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'T06')).all()).toHaveLength(14);
    expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, `c-${retiring}`)).all()).toEqual(years);
    const after = snapshot(s); s.close(); s = track(openSaveDb(path));
    expect(startNextSeason(s, input).applied).toBe(false); expect(snapshot(s)).toBe(after);
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    expect(rolloverReadiness(s)).toEqual(preview);
    expect(startNextSeason(s, input).applied).toBe(true); expect(snapshot(s)).toBe(after);
  });
  it.each(['stretchCap', 'maxSalary', 'taxRatesStandard', 'taxRatesRepeater'] as const)('blocks lossy persisted financial authority: %s', field => {
    const s = ready();
    expect(rolloverReadiness(s).canStartNextSeason).toBe(true);
    // Deliberately corrupt fixture authority, not a new financial model or sourced input.
    writeOffseasonSettings(s, o => {
      const projection = o.financials![2027]!;
      const lf = { ...projection.lf };
      if (field === 'stretchCap') lf.stretchCap += 1;
      else if (field === 'maxSalary') lf.maxSalary = { ...lf.maxSalary, yos0to6: lf.maxSalary.yos0to6 + 0.5 };
      else lf[field] = [...lf[field], 99] as unknown as typeof lf[typeof field];
      return { ...o, financials: { ...o.financials, 2027: { ...projection, lf } } };
    });
    expect(seasonFinancials(s, 2027).ok).toBe(true);
    const before = snapshot(s);
    expect(rolloverReadiness(s).blockers).toContainEqual(expect.objectContaining({ code: 'FINANCIALS_NOT_PERSISTABLE' }));
    expect(snapshot(s)).toBe(before);
    expect(() => startNextSeason(s, input)).toThrow(/FINANCIALS_NOT_PERSISTABLE/);
    expect(snapshot(s)).toBe(before);
  });
  it('rechecks financial round-trip after another writer, reopen and restore; corrected authority stays atomic', () => {
    const path = tempPath(); let a = ready(path);
    const b = track(openSaveDb(path));
    expect(rolloverReadiness(a).canStartNextSeason).toBe(true);
    const original = offseasonSettings(b).financials![2027]!;
    writeOffseasonSettings(b, o => ({ ...o, financials: { ...o.financials,
      2027: { ...original, lf: { ...original.lf, stretchCap: original.lf.stretchCap + 1 } } } }));
    const before = snapshot(a);
    const backup = tempPath(); a.sqlite.prepare('VACUUM INTO ?').run(backup);
    expect(() => startNextSeason(a, input)).toThrow(/FINANCIALS_NOT_PERSISTABLE/);
    expect(snapshot(a)).toBe(before);
    a.close(); b.close(); a = track(openSaveDb(path));
    expect(() => startNextSeason(a, input)).toThrow(/FINANCIALS_NOT_PERSISTABLE/);
    expect(snapshot(a)).toBe(before);
    const correct = (s: SaveHandle) => writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: original } }));
    correct(a);
    const corrected = snapshot(a);
    a.sqlite.exec("CREATE TRIGGER fail_financial_roll BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'financial rollover injection'); END");
    expect(() => startNextSeason(a, input)).toThrow('financial rollover injection');
    expect(snapshot(a)).toBe(corrected);
    a.sqlite.exec('DROP TRIGGER fail_financial_roll');
    expect(startNextSeason(a, input).applied).toBe(true);
    expect(seasonFinancials(a, 2027)).toMatchObject({ ok: true, lf: original.lf });
    const after = snapshot(a);
    expect(startNextSeason(a, input).applied).toBe(false);
    expect(snapshot(a)).toBe(after);
    a.close(); copyFileSync(backup, path);
    const restored = track(openSaveDb(path));
    expect(() => startNextSeason(restored, input)).toThrow(/FINANCIALS_NOT_PERSISTABLE/);
    expect(snapshot(restored)).toBe(before);
    correct(restored);
    expect(startNextSeason(restored, input).applied).toBe(true);
    expect(snapshot(restored)).toBe(after);
  });
  it.each([
    { teamId: 'T06' },
    { baseSalary: -1 },
    { capHit: -1 },
    { taxHit: -1 },
    { guaranteeAmount: -1 },
    { likelyBonus: -1 },
    { unlikelyBonus: -1 },
    { leagueReimbursement: -1 },
    { baseSalary: 1.5 },
    { capHit: Number.MAX_SAFE_INTEGER + 1 },
  ])('blocks inconsistent live contract terms %j without writes', change => {
    const s = ready();
    expect(rolloverReadiness(s).canStartNextSeason).toBe(true);
    s.db.update(contractYear).set(change).where(eq(contractYear.id, 'c-vet-T05-0-2027')).run();
    const before = snapshot(s);
    expect(rolloverReadiness(s).blockers).toContainEqual(expect.objectContaining({ code: 'CONTRACT_YEAR_INVALID', entityId: 'c-vet-T05-0-2027' }));
    expect(snapshot(s)).toBe(before);
    expect(() => startNextSeason(s, input)).toThrow(/ROLLOVER_BLOCKED|CONTRACT_YEAR_INVALID/);
    expect(snapshot(s)).toBe(before);
  });
  it('rechecks another connection\'s changed contract and retains the blocker after reopen and restore', () => {
    const path = tempPath(); let a = ready(path);
    const b = track(openSaveDb(path));
    expect(rolloverReadiness(a).canStartNextSeason).toBe(true);
    b.db.update(contractYear).set({ teamId: 'T06' }).where(eq(contractYear.id, 'c-vet-T05-0-2027')).run();
    const before = snapshot(a);
    const backup = tempPath(); a.sqlite.prepare('VACUUM INTO ?').run(backup);
    expect(() => startNextSeason(a, input)).toThrow(/CONTRACT_YEAR_INVALID/);
    expect(snapshot(a)).toBe(before);
    a.close(); b.close(); a = track(openSaveDb(path));
    expect(() => startNextSeason(a, input)).toThrow(/CONTRACT_YEAR_INVALID/);
    expect(snapshot(a)).toBe(before);
    a.db.update(contractYear).set({ teamId: 'T05' }).where(eq(contractYear.id, 'c-vet-T05-0-2027')).run();
    expect(startNextSeason(a, input).applied).toBe(true);
    const after = snapshot(a);
    expect(startNextSeason(a, input).applied).toBe(false);
    expect(snapshot(a)).toBe(after);
    a.close(); copyFileSync(backup, path);
    const restored = track(openSaveDb(path));
    expect(() => startNextSeason(restored, input)).toThrow(/CONTRACT_YEAR_INVALID/);
    expect(snapshot(restored)).toBe(before);
    restored.db.update(contractYear).set({ teamId: 'T05' }).where(eq(contractYear.id, 'c-vet-T05-0-2027')).run();
    expect(startNextSeason(restored, input).applied).toBe(true);
    expect(snapshot(restored)).toBe(after);
  });
  it('counts two-ways in the aggregate offseason maximum from B', () => {
    const s = ready();
    const c = s.db.select().from(contract).where(eq(contract.teamId, 'T05')).get()!;
    const y = s.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all().find(y => y.season === 2027)!;
    // Distinct people: readiness counts distinct players (U4), so cloning one player's contract would count once.
    for (let i = 0; i < 8; i++) {
      const id = `extra-tw-player-${i}`;
      s.db.insert(person).values({ id, firstName: 'Two', lastName: id, nationality: [], kind: 'PLAYER' }).run();
      s.db.insert(player).values({ personId: id, positions: ['SG'], yos: 1, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
      s.db.insert(contract).values({ ...c, id: `extra-tw-${i}`, playerId: id, type: 'TWO_WAY' }).run();
      s.db.insert(contractYear).values({ ...y, id: `extra-tw-year-${i}`, contractId: `extra-tw-${i}` }).run();
    }
    expect(offseasonReadiness(s, draftReadiness(s, 2027)).blockers).toContainEqual(expect.objectContaining({ code: 'ROSTER_OVER_OFFSEASON_MAX', entityId: 'T05' }));
  });
  it('copies exact financial and GAME scale authority, preserves history and replays without writes', () => {
    const s = ready();
    const canonical = offseasonSettings(s).rookieScaleProjections![2027]!;
    const scale = projectedRookieScaleFromSecondary2026For(2027, offseasonSettings(s).financials![2027]!.lf, { franchiseStartSeason: 2026, capChain: chain })!;
    // A's bridge enriches the canonical record but keeps D's original source envelope intact.
    writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: { ...o.financials![2027]!, gameScale: scale } },
      rookieScaleProjections: { ...o.rookieScaleProjections, 2027: canonical } }));
    const fin = seasonFinancials(s, 2027); expect(fin.ok).toBe(true);
    const old = Object.fromEntries(['season', 'game', 'player_season_stats', 'contract', 'contract_year', 'draft_pick', 'lottery_result', 'playoff_series', 'transaction_ledger'].map(t => [t, s.sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
    const projection = offseasonSettings(s).financials;
    expect(rolloverReadiness(s).canStartNextSeason).toBe(true);
    expect(startNextSeason(s, input)).toMatchObject({ season: 2026, nextSeason: 2027, applied: true, gamesScheduled: 1200 });
    expect(seasonFinancials(s, 2027)).toMatchObject({ ok: true, source: 'LEAGUE_FINANCIALS', lf: fin.ok ? fin.lf : null, rookieScale: fin.ok ? fin.rookieScale : null });
    expect(offseasonSettings(s).financials).toEqual(projection);
    expect(offseasonSettings(s).rookieScaleProjections![2027]).toEqual(canonical);
    expect(JSON.stringify(offseasonSettings(s).financials![2027]!.gameScale)).toBe(JSON.stringify(scale));
    for (const [t, rows] of Object.entries(old)) expect(s.sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().slice(0, rows.length), t).toEqual(rows);
    expect(s.db.select().from(season).all()).toHaveLength(2);
    expect(s.db.select().from(leagueCalendar).where(eq(leagueCalendar.season, 2027)).get()).toBeDefined();
    expect(s.db.select().from(saveMeta).get()).toMatchObject({ currentDate: buildLeagueCalendar(2027).keyDates.trainingCampOpen, settings: { unrelated: { keep: true } } });
    const games = s.db.select().from(game).where(eq(game.season, 2027)).all();
    expect(new Set(games.map(g => g.id)).size).toBe(1200);
    expect(games.filter(g => g.isCupGame)).toHaveLength(60);
    expect(s.db.select().from(saveMeta).get()!.settings).toMatchObject({ scheduleSource: { kind: 'GENERATED_CUP', season: 2027, cupKnockout: 'PENDING' } });
    const after = snapshot(s);
    expect(startNextSeason(s, input).applied).toBe(false); expect(snapshot(s)).toBe(after);
    expect(s.sqlite.pragma('foreign_key_check')).toEqual([]);
  });
  it('advances existing player service and seeded offseason development exactly once, without aging new rookies', () => {
    const s = ready();
    const pid = 'vet-T05-0';
    s.db.update(person).set({ birthDate: '2006-01-01' }).where(eq(person.id, pid)).run();
    s.db.insert(playerAttributes).values({ playerId: pid, attrKey: 'speed', current: 40, potential: 90, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
    s.db.update(player).set({ injuryStatus: 'OUT' }).where(eq(player.personId, pid)).run();
    s.db.insert(injury).values({ id: 'old-injury', playerId: pid, class: 'MINOR', bodyPart: 'ankle', dateOccurred: '2027-05-01', expectedReturn: '2027-06-01', earlyReturnOverride: false }).run();
    const rookie = s.db.select().from(player).all().find(p => p.draftYear === 2027)!;
    const rookieBefore = s.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, rookie.personId)).all();
    startNextSeason(s, input);
    expect(s.db.select().from(player).where(eq(player.personId, pid)).get()!.yos).toBe(6);
    expect(s.db.select().from(player).where(eq(player.personId, pid)).get()!.injuryStatus).toBe('HEALTHY');
    expect(s.db.select().from(injury).get()!.actualReturn).toBe('2027-10-05');
    expect(s.db.select().from(player).where(eq(player.personId, rookie.personId)).get()!.yos).toBe(0);
    expect(s.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, rookie.personId)).all()).toEqual(rookieBefore);
    expect(s.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, pid)).get()!.current).toBeGreaterThan(40);
    expect(readNamespace(s, 'seasonOpeningRatings')).toMatchObject({
      season: 2027, overall: { [pid]: new SaveReader(s).ratings([pid]).get(pid)!.overall },
    });
    const after = snapshot(s); startNextSeason(s, input); expect(snapshot(s)).toBe(after);
  });
  it('develops a player with no birth date using the A1 median-age-for-YOS fallback', () => {
    const s = ready();
    const pid = 'vet-T05-0';
    expect(s.db.select().from(person).where(eq(person.id, pid)).get()!.birthDate).toBeNull();
    // A same-YOS peer with a known birth date sets the fallback age (21 on 2027-10-04).
    s.db.update(person).set({ birthDate: '2006-01-01' }).where(eq(person.id, 'vet-T06-0')).run();
    s.db.insert(playerAttributes).values({ playerId: pid, attrKey: 'speed', current: 40, potential: 90, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
    startNextSeason(s, input);
    expect(s.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, pid)).get()!.current).toBeGreaterThan(40);
  });
  it.each(['draft', 'option', 'qo', 'financials', 'roster', 'date', 'slots'])('blocks changed %s inside the mutation without writing', kind => {
    const s = ready(); expect(rolloverReadiness(s).canStartNextSeason).toBe(true);
    if (kind === 'draft') s.db.update(draftPick).set({ resolvedPlayerId: null }).where(eq(draftPick.id, 'r1-T00')).run();
    if (kind === 'option') s.db.update(contractYear).set({ optionType: 'ROOKIE_TEAM_OPTION', optionExercised: null }).where(eq(contractYear.id, 'c-vet-T05-0-2027')).run();
    if (kind === 'qo') writeOffseasonSettings(s, o => ({ ...o, qoHeld: { 2027: ['pending-right'] } }));
    if (kind === 'financials') writeOffseasonSettings(s, o => ({ ...o, financials: {} }));
    if (kind === 'roster') s.db.update(contract).set({ terminatedDate: '2027-09-01' }).where(eq(contract.id, 'c-vet-T05-0')).run();
    if (kind === 'slots') s.db.delete(rosterSlot).where(eq(rosterSlot.id, 'slot-vet-T05-0')).run();
    if (kind === 'date') s.db.update(saveMeta).set({ currentDate: '2027-08-01' }).run();
    const before = snapshot(s); expect(() => startNextSeason(s, input)).toThrow(); expect(snapshot(s)).toBe(before);
  });
  it.each(['game', 'inbox_message', 'save_meta'])('rolls back all writes on injected %s failure, including after reopen', table => {
    const path = tempPath(); let s = ready(path);
    s.db.update(person).set({ birthDate: '2006-01-01' }).where(eq(person.id, 'vet-T05-0')).run();
    s.db.insert(playerAttributes).values({ playerId: 'vet-T05-0', attrKey: 'speed', current: 40, potential: 90, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
    const before = snapshot(s);
    s.sqlite.exec(`CREATE TRIGGER fail_roll BEFORE ${table === 'save_meta' ? 'UPDATE' : 'INSERT'} ON ${table} BEGIN SELECT RAISE(ABORT, 'rollover injection'); END`);
    expect(() => startNextSeason(s, input)).toThrow('rollover injection'); expect(snapshot(s)).toBe(before);
    s.close(); s = track(openSaveDb(path)); expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_roll'); expect(startNextSeason(s, input).applied).toBe(true);
  });
  it('serializes two disk connections, reports busy, reopens and restores deterministic pre-rollover state', () => {
    const path = tempPath(); let a = ready(path); const backup = tempPath(); a.sqlite.prepare('VACUUM INTO ?').run(backup);
    const b = track(openSaveDb(path)); b.sqlite.pragma('busy_timeout=1');
    a.sqlite.exec('BEGIN IMMEDIATE');
    try { expect(() => startNextSeason(b, input)).toThrow(/busy/i); } finally { a.sqlite.exec('ROLLBACK'); }
    expect(startNextSeason(a, input).applied).toBe(true); expect(startNextSeason(b, input).applied).toBe(false);
    const after = snapshot(a); a.close(); b.close(); a = track(openSaveDb(path)); expect(snapshot(a)).toBe(after); a.close();
    copyFileSync(backup, path); const restored = track(openSaveDb(path)); expect(startNextSeason(restored, input).applied).toBe(true); expect(snapshot(restored)).toBe(after);
  });
  it('uses the real draft service even if the route was given a permissive display provider; races HTTP duplicates', async () => {
    const s = ready(); const app = Fastify(); registerOffseasonRoutes(app, s, { draftReadiness: (_s, year) => ({ year, complete: true, unresolvedPickIds: [] }) });
    try {
      const readBefore = snapshot(s);
      expect((await app.inject({ method: 'GET', url: '/api/offseason/rollover' })).json().canStartNextSeason).toBe(true);
      expect(snapshot(s)).toBe(readBefore);
      expect((await app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: { season: '2026' } })).statusCode).toBe(400);
      expect(snapshot(s)).toBe(readBefore);
      const pick = s.db.select().from(draftPick).where(eq(draftPick.id, 'r1-T00')).get()!;
      s.db.update(draftPick).set({ resolvedPlayerId: null }).where(eq(draftPick.id, pick.id)).run();
      const before = snapshot(s);
      expect((await app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: input })).statusCode).toBe(409); expect(snapshot(s)).toBe(before);
      s.db.update(draftPick).set({ resolvedPlayerId: pick.resolvedPlayerId }).where(eq(draftPick.id, pick.id)).run();
      const responses = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: input })));
      expect(responses.map(r => r.statusCode)).toEqual([200, 200]); expect(responses.filter(r => r.json().result.applied)).toHaveLength(1);
    } finally { await app.close(); }
  });
});

const EXT_SOURCE = 'SYNTHETIC TEST SOURCE: rollover extension settlement fixture, not real League facts.';
/**
 * Accepted extension through the real path inside the rollover-ready world: a T05 vet whose contract ends 2026 gets a
 * flat 2027-2028 extension submitted on 2027-06-20 and accepted by the real offseason day loop on 2027-06-21.
 * `minimumYos` sets the cited MINIMUM_SALARY cell's YOS (and the imported pre-start forecast that must match it).
 */
function extendedReady(opts: { path?: string; minimumYos?: number; rookie?: boolean; percent?: boolean; noMinimum?: boolean } = {}) {
  let ids: { contractId: string; playerId: string; yos: number; high: number } | undefined;
  const s = ready(opts.path, s => {
    const incoming = offseasonSettings(s).financials![2027]!;
    s.db.update(person).set({ birthDate: '2001-01-01' }).run();
    s.db.insert(leagueFinancials).values({ ...financialsRowFor(2026, testRookieScale()), cap: 164_961_000, isProjection: false }).run();
    // Explicit TEST-ONLY authority for every extension year, including unsigned retained rights.
    for (const year of [2028, 2029, 2030, 2031]) insertFinancials(s, year, testRookieScale());
    // Offers respond before the day loop's projection writer. Seed its canonical authority first.
    if (!opts.percent) s.sqlite.transaction(() => ensureProjectedRookieScale(s, 2027))();
    const vets = s.sqlite.prepare("SELECT c.id,c.player_id FROM contract c WHERE c.id LIKE 'c-vet-%' ORDER BY c.id").all() as { id: string; player_id: string }[];
    vets.forEach((v, i) => { for (const k of ATTRIBUTE_KEYS) s.db.insert(playerAttributes).values({ playerId: v.player_id, attrKey: k, current: 40 + (i * 7) % 35, potential: 60 + (i * 7) % 35, lastDelta: 0, updatedAt: '2027-06-20', dataQuality: 'GENERATED' }).run(); });
    const c = vets.find(v => v.id.startsWith('c-vet-T05-'))!;
    s.db.delete(contractYear).where(and(eq(contractYear.contractId, c.id), eq(contractYear.season, 2027))).run();
    if (opts.rookie) {
      s.sqlite.prepare("UPDATE contract SET type='ROOKIE_SCALE',mechanism='ROOKIE_EXCEPTION' WHERE id=?").run(c.id);
      s.sqlite.prepare("UPDATE contract_year SET option_type='ROOKIE_TEAM_OPTION',option_exercised=1 WHERE contract_id=? AND season=2026").run(c.id);
      s.sqlite.prepare('UPDATE player SET yos=3 WHERE person_id=?').run(c.player_id);
      s.db.update(saveMeta).set({currentDate:'2026-10-15'}).run();
      s.db.update(season).set({phase:'TRAINING_CAMP_PRESEASON'}).where(eq(season.season,2026)).run();
    }
    const yos = s.db.select().from(player).where(eq(player.personId, c.player_id)).get()!.yos;
    const minYos = opts.minimumYos ?? yos + 1;
    const through = extensionClock(opts.rookie ? '2026-10-15' : '2027-06-20').evidenceAsOf, seasons = opts.rookie ? [2023,2024,2025,2026] : [2024, 2025, 2026];
    const yr = (season: number) => ({ season, baseSalary: 3_000_000, capHit: 3_000_000, taxHit: 3_000_000, guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
    const threshold = evaluateExtensionWillingness(s, { playerId: c.player_id, contractId: c.id, salaries: [1], clock: extensionClock(opts.rookie ? '2026-10-16' : '2027-06-21') }).draw.threshold;
    const sourceYear = (season:number) => ({...yr(season),...(opts.rookie && season >= 2025 ? {optionType:'ROOKIE_TEAM_OPTION',optionExercised:true} : {})});
    const average = Math.max(3_000_000, Math.ceil(threshold * 1.1 / 1000) * 1000), high = Math.ceil(threshold * 1.05 / 1000) * 1000;
    const row = (id: string, kind: string, payload: unknown, subjectId: string = c.player_id, contractId: string | null = c.id, season: number | null = null) => ({ id, kind, subjectId, contractId, season, effectiveAt: through, supersedesId: null, status: 'KNOWN', payload, reason: null });
    if (opts.percent) writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: { ...financialsRowFor(2027, testRookieScale()), cap: 171_234_567, isProjection: true } as any } }));
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:rollover-ext', content: EXT_SOURCE, digest: createHash('sha256').update(EXT_SOURCE).digest('hex') }, recordedAt: through, accolades: [], evidence: [
      row('H', 'CONTRACT_HISTORY', { playerId: c.player_id, teamId: 'T05', originalExecutedOn: opts.rookie ? '2023-07-01' : '2024-07-01', originalTermSeasons: seasons, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: opts.rookie ? {kind:'EXERCISED',season:2026,decidedAt:'2025-10-01T16:01:00.000Z',ref:'fixture:rookie-option'} : { kind: 'NO_OPTION' }, firstContractTeamId: 'T05', firstContractSeason: seasons[0], movements: [], completionBird: 'FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [], coverage: { firstSeason: seasons[0], through, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: seasons.map(sourceYear) }),
      row('S', 'SERVICE_HISTORY', { playerId: c.player_id, yosAtSigning: opts.rookie ? 3 : 2, yosAtExtensionStart: minYos, completionBird: 'FULL_BIRD', firstSeason: seasons[0], through, creditPolicyRef: 'fixture:service' }),
      row('AVG', 'ESTIMATED_AVERAGE', { season: 2026, amount: average }, 'LEAGUE', null, 2026),
      row('WIN', 'EXTENSION_WINDOWS', { offseasonStartAt: '2026-07-01T04:00:00.000Z', regularSeasonStartAt: '2026-10-20T23:00:00.000Z', rookieExtensionOpenAt: '2026-07-01T16:01:00.000Z', rookieExtensionCloseAt: '2026-10-19T22:00:00.000Z', lastCompletedRegularSeason: 2025, calendarVersion: 'fixture:calendar' }, 'LEAGUE', null, 2026),
      ...(opts.noMinimum ? [] : [row('MIN', 'MINIMUM_SALARY', { contractFirstSeason: seasons[0], payableSeason: 2027, contractYear: 2027-seasons[0]!+1, yos: minYos, amount: 2_000_000, scaleRef: 'fixture:minimum' }, c.player_id, c.id, 2027)]),
      ...(opts.percent ? [row('COV', 'AWARD_HISTORY_COVERAGE', { playerId: c.player_id, completeSeasons: [2024, 2025] }, c.player_id, null)] : []),
    ] } as any);
    const terms = { playerId: c.player_id, contractId: c.id, expectedVersion: readExtensions(s).stateVersion, firstSeason: 2027, ...(opts.percent ? { clause: { kind: 'CAP_PERCENT_ROOKIE', higherBasisPoints: 3000 }, relativeBasisPoints: [10000, 10800, 11550, 12300, 13050] } : { salaries: [high, high] }) };
    expect(previewExtension(s, terms).blockers).toEqual([]);
    submitExtensionOffer(s, { ...terms, idempotencyKey: 'rollover-ext' });
    if (opts.rookie) {
      const finals = s.sqlite.prepare("SELECT id,winner_team_id FROM playoff_series WHERE round='FINALS'").all() as {id:string;winner_team_id:string|null}[];
      s.sqlite.prepare("UPDATE playoff_series SET winner_team_id=NULL WHERE round='FINALS'").run();
      expect(advance(s,'day').daysAdvanced).toBe(1);
      for (const f of finals) s.sqlite.prepare('UPDATE playoff_series SET winner_team_id=? WHERE id=?').run(f.winner_team_id,f.id);
      s.db.update(saveMeta).set({currentDate:'2027-06-20'}).run();
      s.db.update(season).set({phase:'POST_FINALS_PRE_DRAFT'}).where(eq(season.season,2026)).run();
    }
    writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: incoming } }));
    ids = { contractId: c.id, playerId: c.player_id, yos, high };
  });
  expect((s.sqlite.prepare('SELECT status FROM extension_offer').get() as { status: string }).status).toBe('ACCEPTED');
  expect((s.sqlite.prepare('SELECT resolution_state r FROM contract_extension').get() as { r: string }).r).toBe('PENDING_START_YEAR');
  return { s, ...ids! };
}
const extRows = (s: SaveHandle, contractId: string) => s.sqlite.prepare('SELECT id,season,team_id,base_salary,cap_hit,guarantee_amount FROM contract_year WHERE contract_id=? AND season>=2027 ORDER BY season').all(contractId) as Record<string, unknown>[];

describe('accepted extension settlement at the real rollover (U1/U2, G2-G4)', { timeout: 120_000 }, () => {
  it('U9: an accepted extension with no cited minimum settles at the real rollover from the locked minimum table, never blocking it', () => {
    const w = extendedReady({ noMinimum: true }); const s = w.s;
    expect(rolloverReadiness(s).blockers).toEqual([]);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(s.sqlite.prepare('SELECT resolution_state FROM contract_extension').get()).toEqual({ resolution_state: 'RESOLVED' });
    expect(extRows(s, w.contractId).map(r => r.base_salary)).toEqual([w.high, w.high]);
    expect(readAcceptedCommitments(s).blockers).toEqual([]);
  });
  it('rookie percentage actual rollover locks cap, materializes exact ratios and survives reopen/retry', () => {
    const path = tempPath(), w = extendedReady({ path, rookie: true, percent: true }); let s = w.s;
    const accepted = readAcceptedCommitments(s).commitments[0]!;
    expect(accepted.schedule[0]!.baseSalary).toBe(51_370_370);
    // Labelled trusted fourth-season evidence; natural season producers remain Task 1C5.
    const at = extensionClock('2027-06-20').evidenceAsOf;
    importTrustedExtensionEvidence(s, { version: 1, source: { ref: 'fixture:rollover-rookie-award', content: EXT_SOURCE, digest: createHash('sha256').update(EXT_SOURCE).digest('hex') }, recordedAt: at,
      evidence: [{ id: 'COV4', kind: 'AWARD_HISTORY_COVERAGE', subjectId: w.playerId, contractId: null, season: null, effectiveAt: at, supersedesId: 'COV', status: 'KNOWN', payload: { playerId: w.playerId, completeSeasons: [2024, 2025, 2026] }, reason: null }],
      accolades: [{ id: 'MVP4', playerId: w.playerId, season: 2026, type: 'MVP', awardedAt: at, recognition: 'OFFICIAL_FINAL', evidenceId: 'COV4', eligibility: { kind: 'OFFICIAL_FINAL_AWARD' }, supersedesId: null }] } as any);
    expect(expiringContracts(s, 2026).some(e => e.c.id === w.contractId)).toBe(false);
    const before = snapshot(s);
    expect(rolloverReadiness(s).blockers).toEqual([]); expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s, input).applied).toBe(true);
    const e = s.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string, any>;
    expect(e).toMatchObject({ kind: 'ROOKIE', resolution_state: 'RESOLVED' });
    // 30% of the locked 170m cap, then floor each uneven ratio; the 2m minimum never clamps.
    expect(extRows(s, w.contractId)).toEqual([51_000_000, 55_080_000, 58_905_000, 62_730_000, 66_555_000].map((salary, i) => ({ id: `${e.id}:year:${2027 + i}`, season: 2027 + i, team_id: 'T05', base_salary: salary, cap_hit: salary, guarantee_amount: salary })));
    expect(s.db.select().from(leagueFinancials).where(eq(leagueFinancials.season, 2027)).get()!.cap).toBe(170_000_000);
    expect(s.db.select().from(player).where(eq(player.personId, w.playerId)).get()!.yos).toBe(4);
    expect(readAcceptedCommitments(s).blockers).toEqual([]);
    expect(s.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(w.playerId)).toEqual({ n: 0 });
    expect(offseasonSettings(s).qualifyingOffers?.[`2027:${w.playerId}`]).toBeUndefined();
    const after = snapshot(s); s.close(); s = track(openSaveDb(path));
    expect(snapshot(s)).toBe(after); expect(startNextSeason(s, input).applied).toBe(false);
    expect(s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, 2027))()).toMatchObject([{ outcome: 'ALREADY_RESOLVED' }]);
    expect(snapshot(s)).toBe(after);
  });

  it('rookie percentage missing fourth-season coverage blocks real readiness and rolls back every rollover write', () => {
    const { s, playerId, contractId } = extendedReady({ rookie: true, percent: true });
    const before = snapshot(s), preview = rolloverReadiness(s);
    expect(preview.canStartNextSeason).toBe(false);
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_ACTIVATION_UNRESOLVED', entityId: playerId, detail: expect.stringContaining('EXTENSION_AWARD_EVIDENCE_REQUIRED') }));
    expect(snapshot(s)).toBe(before);
    expect(() => startNextSeason(s, input)).toThrow(/EXTENSION_ACTIVATION_UNRESOLVED/);
    expect(snapshot(s)).toBe(before);
    expect(extRows(s, contractId)).toEqual([]);
    expect(s.sqlite.prepare('SELECT count(*) n FROM free_agent WHERE player_id=?').get(playerId)).toEqual({ n: 0 });
    expect(expiringContracts(s, 2026).some(e => e.c.id === contractId)).toBe(false);
  });

  it.each(['ROOKIE_SCALE','STANDARD','ROOKIE_PERCENT'] as const)('a delayed %s offer cannot remain pending or accept across actual rollover YOS mutation',kind=>{
    const percent=kind==='ROOKIE_PERCENT',type=percent?'ROOKIE_SCALE':kind;
    const s=ready(),rookie=type==='ROOKIE_SCALE';
    const c=s.sqlite.prepare("SELECT id,player_id FROM contract WHERE id LIKE 'c-vet-T05-%' ORDER BY id LIMIT 1").get() as {id:string;player_id:string};
    // Negative-path arrangement: submit at a valid, official 2026 signing noon, then deliberately defer
    // the response past ordinary expiry to the rollover. This does not establish natural reachability
    // of a new pre-rollover offer with incoming-cap-year projection-only signing financials.
    s.db.insert(leagueFinancials).values({...financialsRowFor(2026,[]),cap:164_961_000,isProjection:false}).run();
    s.sqlite.prepare("UPDATE contract SET type=?,mechanism=? WHERE id=?").run(type,rookie?'ROOKIE_EXCEPTION':'CAP_ROOM',c.id);
    s.sqlite.prepare('DELETE FROM contract_year WHERE contract_id=? AND season=2027').run(c.id);
    if(rookie)s.sqlite.prepare("UPDATE contract_year SET option_type='ROOKIE_TEAM_OPTION',option_exercised=1 WHERE contract_id=?").run(c.id);
    s.sqlite.prepare('UPDATE player SET yos=3 WHERE person_id=?').run(c.player_id);
    s.db.update(saveMeta).set({currentDate:'2026-10-14'}).run();
    const at=extensionClock('2026-10-14').evidenceAsOf,seasons=rookie?[2023,2024,2025,2026]:[2024,2025,2026];
    const yr=(season:number)=>({season,baseSalary:3_000_000,capHit:3_000_000,taxHit:3_000_000,guaranteeType:'FULL',guaranteeAmount:3_000_000,optionType:rookie && season>=2025?'ROOKIE_TEAM_OPTION':'NONE',optionExercised:rookie && season>=2025?true:null,likelyBonus:0,unlikelyBonus:0});
    const row=(id:string,kind:string,payload:unknown,subjectId=c.player_id,contractId:string|null=c.id,season:number|null=null)=>({id,kind,payload,subjectId,contractId,season,effectiveAt:at,supersedesId:null,status:'KNOWN',reason:null});
    importTrustedExtensionEvidence(s,{version:1,source:{ref:'fixture:pending-rollover',content:EXT_SOURCE,digest:createHash('sha256').update(EXT_SOURCE).digest('hex')},recordedAt:at,accolades:[],evidence:[
      row('PRH','CONTRACT_HISTORY',{playerId:c.player_id,teamId:'T05',originalExecutedOn:`${seasons[0]}-07-01`,originalTermSeasons:seasons,latestExtension:null,latestRenegotiation:null,etoExercised:false,optionResolution:rookie?{kind:'EXERCISED',season:2026,decidedAt:'2025-10-01T16:01:00.000Z',ref:'fixture:option'}:{kind:'NO_OPTION'},firstContractTeamId:'T05',firstContractSeason:seasons[0],movements:[],completionBird:'FULL_BIRD',isCurrentUnterminatedContract:true,priorSeasonOpeners:[],coverage:{firstSeason:seasons[0],through:at,originalTerm:true,latestExtendedTerm:true,movements:true,renegotiations:true,options:true},termYears:seasons.map(yr)}),
      row('PRS','SERVICE_HISTORY',{playerId:c.player_id,yosAtSigning:3,yosAtExtensionStart:4,completionBird:'FULL_BIRD',firstSeason:seasons[0],through:at,creditPolicyRef:'fixture:service'}),
      row('PRA','ESTIMATED_AVERAGE',{season:2026,amount:10_000_000},'LEAGUE',null,2026),
      row('PRW','EXTENSION_WINDOWS',{offseasonStartAt:'2026-07-01T04:00:00.000Z',regularSeasonStartAt:'2026-10-20T23:00:00.000Z',rookieExtensionOpenAt:'2026-07-06T16:01:00.000Z',rookieExtensionCloseAt:'2026-10-19T22:00:00.000Z',lastCompletedRegularSeason:2025,calendarVersion:'fixture:window'},'LEAGUE',null,2026),
      row('PRM','MINIMUM_SALARY',{contractFirstSeason:seasons[0],payableSeason:2027,contractYear:2027-seasons[0]!+1,yos:4,amount:2_000_000,scaleRef:'fixture:minimum'},c.player_id,c.id,2027),
      ...(percent?[row('PRCOV','AWARD_HISTORY_COVERAGE',{playerId:c.player_id,completeSeasons:[2024,2025]},c.player_id,null)]:[])
    ] as any});
    const terms={playerId:c.player_id,contractId:c.id,expectedVersion:readExtensions(s).stateVersion,firstSeason:2027,...(percent?{clause:{kind:'CAP_PERCENT_ROOKIE',higherBasisPoints:3000},relativeBasisPoints:[10000,10800,11550,12300]}:{salaries:[3_000_000]})};
    if (percent) {
      const before = snapshot(s);
      const missing = previewExtension(s, terms);
      expect(missing.legal).toBe(false);
      expect(missing.blockers).toContainEqual(expect.objectContaining({ code: 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' }));
      expect(snapshot(s)).toBe(before);
      for (const year of [2028, 2029, 2030]) insertFinancials(s, year, testRookieScale());
      terms.expectedVersion = readExtensions(s).stateVersion;
    }
    expect(previewExtension(s,terms).blockers).toEqual([]);
    const {offer}=submitExtensionOffer(s,{...terms,idempotencyKey:'pending-rollover'});
    if(percent)expect(JSON.parse(s.sqlite.prepare('SELECT proposal FROM extension_offer WHERE id=?').pluck().get(offer.id) as string).data.kind).toBe('ROOKIE_PERCENT_PROPOSAL');
    // Preserve a valid next-season roster in the ready-world negative fixture. This unreceipted
    // mutation can never authorize acceptance; the real annual writer must invalidate service.
    s.db.insert(contractYear).values({id:'pending-rollover-year',contractId:c.id,teamId:'T05',...yr(2027),guaranteeType:'FULL',optionType:'NONE',optionExercised:null,isReimbursedMin:false}).run();
    s.sqlite.prepare("UPDATE extension_offer SET respond_on='2027-10-05T16:01:00.000Z',expires_at='2027-10-10T16:01:00.000Z' WHERE id=?").run(offer.id);
    s.db.update(saveMeta).set({currentDate:'2027-10-04'}).run();
    const before=snapshot(s);expect(rolloverReadiness(s).blockers).toEqual([]);expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s,input).applied).toBe(true);
    const result=s.sqlite.prepare('SELECT status,response_snapshot FROM extension_offer WHERE id=?').get(offer.id) as {status:string;response_snapshot:string};
    expect(result.status).toBe('VOID');expect(JSON.parse(result.response_snapshot).data.reasons.join(' ')).toContain('EXTENSION_SERVICE_CREDIT_REQUIRED');
    expect(s.sqlite.prepare('SELECT count(*) n FROM contract_extension').get()).toEqual({n:0});
    expect(s.sqlite.prepare("SELECT count(*) n FROM extension_offer WHERE status='PENDING'").get()).toEqual({n:0});
    expect(s.sqlite.prepare("SELECT count(*) n FROM contract_year WHERE id LIKE '%:year:%'").get()).toEqual({n:0});
  });
  it('rookie HTTP-equivalent submit and actual day acceptance settle through actual rollover, reopen and retry',()=>{
    const path=tempPath(),w=extendedReady({path,rookie:true});let s=w.s;
    const before=snapshot(s);expect(rolloverReadiness(s).blockers).toEqual([]);expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s,input).applied).toBe(true);
    const accepted=s.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string,any>;
    expect(accepted).toMatchObject({kind:'ROOKIE',resolution_state:'RESOLVED'});
    expect(extRows(s,w.contractId)).toHaveLength(2);
    expect(readAcceptedCommitments(s).blockers).toEqual([]);
    expect(s.db.select().from(player).where(eq(player.personId,w.playerId)).get()!.yos).toBe(4);
    const after=snapshot(s);s.close();s=track(openSaveDb(path));
    expect(snapshot(s)).toBe(after);expect(startNextSeason(s,input).applied).toBe(false);
    expect(snapshot(s)).toBe(after);
  });
  it('malformed accepted obligations remain readiness blockers before CPU fill rather than throwing', () => {
    const { s } = extendedReady();
    s.sqlite.prepare("UPDATE contract_extension SET resolution_state='RESOLVED'").run();
    const before = snapshot(s);
    expect(rolloverReadiness(s).blockers).toContainEqual(expect.objectContaining({ code: 'EXTENSION_COMMITMENT_INVALID' }));
    expect(snapshot(s)).toBe(before);
  });

  it('immutable settlement permits real rollover after financial and YOS authority behind the agreement changes', () => {
    const w = extendedReady(), s = w.s;
    const fin = seasonFinancials(s, 2027);
    if (!fin.ok) throw new Error('Expected incoming financial authority');
    expect(s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, 2027, { rollover: { endingSeason: 2026, lockedFinancials: fin } }))()).toMatchObject([{ outcome: 'RESOLVED' }]);
    const before = { e: s.sqlite.prepare('SELECT * FROM contract_extension').get(), rows: extRows(s, w.contractId) };
    writeOffseasonSettings(s, o => ({ ...o, financials: { ...o.financials, 2027: { ...o.financials![2027]!, lf: { ...fin.lf, tax: fin.lf.tax + 1 } } } }));
    const changed = seasonFinancials(s, 2027);
    if (!changed.ok) throw new Error('Expected changed incoming authority source');
    expect(s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, 2027, { rollover: { endingSeason: 2026, lockedFinancials: changed } }))()).toMatchObject([{ outcome: 'ALREADY_RESOLVED', diagnostics: [] }]);
    s.db.update(player).set({ yos: w.yos + 10 }).where(eq(player.personId, w.playerId)).run();
    expect(rolloverReadiness(s).blockers).toEqual([]);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect({ e: s.sqlite.prepare('SELECT * FROM contract_extension').get(), rows: extRows(s, w.contractId) }).toEqual(before);
    // A later rollover readiness pass must not reopen the settled first-year authority either.
    s.db.update(saveMeta).set({ currentDate: '2028-10-04' }).run();
    expect(rolloverReadiness(s).blockers.filter(b => b.code.startsWith('EXTENSION_'))).toEqual([]);
    expect(s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, 2028, { rollover: { endingSeason: 2027 } }))()).toMatchObject([{ outcome: 'ALREADY_RESOLVED', diagnostics: [] }]);
    expect({ e: s.sqlite.prepare('SELECT * FROM contract_extension').get(), rows: extRows(s, w.contractId) }).toEqual(before);
  });

  it('readiness counts duplicate contract identities once per player while retaining integrity blockers', () => {
    const s = ready();
    const c = s.db.select().from(contract).where(eq(contract.teamId, 'T10')).get()!;
    const y = s.db.select().from(contractYear).where(and(eq(contractYear.contractId, c.id), eq(contractYear.season, 2027))).get()!;
    s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
    for (let i = 0; i < 8; i++) {
      s.db.insert(contract).values({ ...c, id: `H-duplicate-${i}` }).run();
      s.db.insert(contractYear).values({ ...y, id: `H-duplicate-year-${i}`, contractId: `H-duplicate-${i}` }).run();
    }
    const r = rolloverReadiness(s);
    expect(r.blockers.filter(b => b.code === 'ROSTER_NOT_SEASON_READY' && b.entityId === 'T10')).toEqual([]);
    expect(r.blockers.filter(b => b.code === 'ROSTER_OVER_OFFSEASON_MAX' && b.entityId === 'T10')).toEqual([]);
    const name = s.db.select().from(person).where(eq(person.id, c.playerId)).get()!;
    expect(r.blockers).toContainEqual(expect.objectContaining({
      code: 'ROSTER_CONTRACT_MISMATCH', entityId: c.playerId,
      detail: `${name.firstName} ${name.lastName} has a roster spot that does not match their next-season contract.`,
    }));
  });

  it('submit -> real advance -> ACCEPTED -> real startNextSeason settles once with zero commitment blockers', () => {
    const path = tempPath();
    const w = extendedReady({ path });
    let s = w.s;
    const before = snapshot(s);
    const preview = rolloverReadiness(s);
    expect(preview.blockers).toEqual([]);
    expect(preview.canStartNextSeason).toBe(true);
    expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s, input).applied).toBe(true);
    const e = s.sqlite.prepare('SELECT * FROM contract_extension').get() as Record<string, any>;
    expect(e.resolution_state).toBe('RESOLVED');
    expect(JSON.parse(e.resolved_schedule)).toEqual(JSON.parse(e.agreed_terms).data.agreedYears);
    expect(extRows(s, w.contractId)).toEqual([2027, 2028].map(season => ({ id: `${e.id}:year:${season}`, season, team_id: 'T05', base_salary: w.high, cap_hit: w.high, guarantee_amount: w.high })));
    expect(readAcceptedCommitments(s).blockers).toEqual([]);
    // U2: the YOS used for settlement is exactly the value the rollover wrote.
    expect(s.db.select().from(player).where(eq(player.personId, w.playerId)).get()!.yos).toBe(w.yos + 1);
    const after = snapshot(s); s.close(); s = track(openSaveDb(path));
    expect(startNextSeason(s, input).applied).toBe(false);
    expect(s.sqlite.transaction(() => reconcileAcceptedExtensionsInTransaction(s, 2027))()).toMatchObject([{ outcome: 'ALREADY_RESOLVED' }]);
    expect(snapshot(s)).toBe(after);
  });

  it('a cited minimum cell whose YOS differs from the rollover YOS stays unresolved: gate blocker, no misleading mismatch, no writes', () => {
    const w = extendedReady({ minimumYos: 5 });
    const s = w.s;
    expect(w.yos + 1).not.toBe(5);
    const before = snapshot(s);
    const preview = rolloverReadiness(s);
    const gate = preview.blockers.filter(b => b.code === 'EXTENSION_ACTIVATION_UNRESOLVED');
    expect(gate).toHaveLength(1);
    expect(gate[0]).toMatchObject({ entityId: w.playerId, detail: expect.stringContaining('EXTENSION_START_YEAR_MINIMUM_MISMATCH') });
    expect(preview.blockers.filter(b => b.code === 'ROSTER_CONTRACT_MISMATCH' && b.entityId === w.playerId)).toEqual([]);
    expect(preview.canStartNextSeason).toBe(false);
    expect(snapshot(s)).toBe(before);
    let thrown: unknown;
    try { startNextSeason(s, input); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ code: 'ROLLOVER_BLOCKED', message: expect.stringContaining('EXTENSION_ACTIVATION_UNRESOLVED') });
    expect(snapshot(s)).toBe(before);
    expect(extRows(s, w.contractId)).toEqual([]);
  });
});

describe('1C5b2 native rollover service history', () => {
  it('re-certifies a native pair once after the actual U2 increment and leaves new draftees uncredited', () => {
    let rootDate = '';
    const s = ready(':memory:', x => {
      rootDate = x.db.select().from(saveMeta).get()!.currentDate;
      const noon = extensionClock(rootDate).evidenceAsOf, y = (season: number) => ({ season, baseSalary: 3_000_000, capHit: 3_000_000, taxHit: 3_000_000, guaranteeType: 'FULL' as const, guaranteeAmount: 3_000_000, optionType: 'NONE' as const, optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 });
      x.sqlite.transaction(() => writeNativeHistoryPairInTransaction(x, { contractId: 'c-vet-T05-0', event: 'NATIVE_SIGNING', eventId: 'fixture', eventDate: rootDate, predecessor: null,
        history: { playerId: 'vet-T05-0', teamId: 'T05', originalExecutedOn: '2026-07-06', originalTermSeasons: [2026, 2027], latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'NO_OPTION' },
          firstContractTeamId: 'T05', firstContractSeason: 2021, movements: [], completionBird: 'NOT_FULL_BIRD', isCurrentUnterminatedContract: true, priorSeasonOpeners: [],
          coverage: { firstSeason: 2021, through: noon, originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears: [y(2026), y(2027)], provenance: { ...NATIVE_PROVENANCE } },
        service: { playerId: 'vet-T05-0', yosAtSigning: 5, yosAtExtensionStart: null, completionBird: 'NOT_FULL_BIRD', firstSeason: 2021, through: noon, creditPolicyRef: 'fixture', provenance: { ...NATIVE_PROVENANCE } } })).immediate();
    });
    const rookie = draftRights(s, 2027).rights.find(r => r.contractId && r.round === 1)!;
    expect(projectProducerHistoryAt(s, 'c-vet-T05-0', extensionClock('2027-10-04').evidenceAsOf)).toMatchObject({ status: 'KNOWN' });
    expect(startNextSeason(s, input).applied).toBe(true);
    const camp = s.db.select().from(saveMeta).get()!.currentDate, noon = extensionClock(camp).evidenceAsOf;
    expect(s.db.select().from(player).where(eq(player.personId, 'vet-T05-0')).get()!.yos).toBe(6);
    const p = projectProducerHistoryAt(s, 'c-vet-T05-0', noon);
    expect(p).toMatchObject({ status: 'KNOWN', projected: false, service: { value: { yosAtSigning: 5, yosAtExtensionStart: null } } });
    if (p.status !== 'KNOWN') throw new Error('unreachable');
    expect(p.service.value.creditPolicyRef).toContain('GAME_SIMULATED_YOS_AUTHORITY_V1:2026:vet-T05-0:6');
    // A 2027 draftee earned no 2026 service: his native rookie pair stays valid and unchanged.
    expect(s.db.select().from(player).where(eq(player.personId, rookie.playerId)).get()!.yos).toBe(0);
    expect(projectProducerHistoryAt(s, rookie.contractId!, noon)).toMatchObject({ status: 'KNOWN', service: { value: { yosAtSigning: 0 } } });
    const rows = () => s.sqlite.prepare("SELECT count(*) FROM cba_evidence WHERE id LIKE '%NATIVE_SERVICE%'").pluck().get();
    expect(rows()).toBe(2);
    expect(startNextSeason(s, input).applied).toBe(false);
    expect(rows()).toBe(2);
  });
});
