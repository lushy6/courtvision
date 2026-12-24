import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deriveLeagueFinancials, projectedRookieScaleFor, projectedRookieScaleFromSecondary2026For, ROOKIE_SCALE_2026_SECONDARY_SHA256 } from '@nba/cba';
import { contract, contractYear, inboxMessage, leagueFinancials, openSaveDb, playoffSeries, saveMeta, season, transactionLedger, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFinancials } from '../draft/financials.js';
import { draftRights, signRookieScale } from '../draft/rookies.js';
import { cleanup as cleanupDraft, fixture as draftFixture, runDraft } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { ensureCapProjection } from '../offseason/financials.js';
import { offseasonContext } from '../offseason/options.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { ensureProjectedRookieScale, readProjectedRookieScale, seasonFinancials } from './financials.js';
import { createSaveFromLeague } from './newSave.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const save of saves.splice(0)) if (save.sqlite.open) save.close(); cleanupDraft(); });
function fixture(path = ':memory:') {
  const save = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Scale bridge', saveSeed: 27, userTeamId: 'BOS' });
  saves.push(save);
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ currentDate: '2027-06-10', settings: { ...meta.settings, unrelated: { keep: true } } }).run();
  save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
    highSeedTeamId: 'BOS', lowSeedTeamId: 'LAL', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
    gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'BOS' }).run();
  return save;
}
const changes = (save: SaveHandle) => save.sqlite.prepare('SELECT total_changes() n').get();
const settings = (save: SaveHandle) => save.db.select().from(saveMeta).get()!.settings;
const actualContracts = (save: SaveHandle) => ({ contracts: save.db.select().from(contract).all(), years: save.db.select().from(contractYear).all() });
function cap(save: SaveHandle) { save.sqlite.transaction(() => ensureCapProjection(save, offseasonContext(save))).immediate(); }
function ensure(save: SaveHandle, year = 2027) { return save.sqlite.transaction(() => ensureProjectedRookieScale(save, year)).immediate(); }
function replaceProjection(save: SaveHandle, projection: unknown) {
  const all = settings(save), off = all.offseason as Record<string, unknown>;
  save.db.update(saveMeta).set({ settings: { ...all, offseason: { ...off, rookieScaleProjections: { 2027: projection } } } }).run();
}

describe('persisted GAME rookie scale common authority', () => {
  it('reads never manufacture a scale, and creation requires an existing write transaction', () => {
    const save = fixture(); cap(save);
    const before = settings(save), count = changes(save), contracts = actualContracts(save);
    expect(readProjectedRookieScale(save, 2027)).toBeNull();
    expect(resolveFinancials(save, 2027).ok).toBe(false);
    expect(() => ensureProjectedRookieScale(save, 2027)).toThrow(/transaction/i);
    expect(readProjectedRookieScale(save, 2026)).toBeNull();
    expect(ensure(save, 2026)).toEqual({ created: false, projection: null });
    expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    expect(actualContracts(save)).toEqual(contracts);
  });

  it('persists the full future-only GAME result, cap input sources and rounding once without touching actual salaries', () => {
    const save = fixture(); cap(save); const contracts = actualContracts(save);
    const result = ensure(save);
    const fin = seasonFinancials(save, 2027);
    if (!fin.ok) throw new Error('No financial authority');
    expect(result.created).toBe(true);
    // New saves use the user-approved re-anchor on the secondary-sourced 2026 table (2026-11-07).
    expect(result.projection).toMatchObject(projectedRookieScaleFromSecondary2026For(2027, fin.lf, { franchiseStartSeason: 2026,
      capChain: [{ season: 2026, cap: 164961000 }, { season: 2027, cap: fin.lf.cap }] })!);
    expect(result.projection!.provenance).toMatchObject({ algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', franchiseStartSeason: 2026,
      anchor: { kind: 'SECONDARY_USER_APPROVED', official: false, fixtureSha256: ROOKIE_SCALE_2026_SECONDARY_SHA256 }, capSources: [
      { season: 2026, cap: 164961000, projected: false }, { season: 2027, cap: fin.lf.cap, projected: true },
    ] });
    const before = settings(save), count = changes(save);
    expect(ensure(save)).toEqual({ created: false, projection: result.projection });
    expect(readProjectedRookieScale(save, 2027)).toEqual(result.projection);
    expect(seasonFinancials(save, 2027)).toMatchObject({ ok: true, rookieScale: result.projection!.scale, rookieScaleProjection: result.projection });
    expect(resolveFinancials(save, 2027)).toMatchObject({ ok: true, projected: true, rookieScale: result.projection!.scale });
    expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    expect(settings(save)).toMatchObject({ unrelated: { keep: true } }); expect(actualContracts(save)).toEqual(contracts);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'rookie-scale-projection-2027')).all()).toHaveLength(1);
  });

  it('fails closed on a missing cap link or conflicting historical cap instead of filling gaps', () => {
    const save = fixture();
    // Model a missing 2027 cap link: drop the season-start cap projection the save persisted at creation.
    const seeded = settings(save) as Record<string, any>;
    save.db.update(saveMeta).set({ settings: { ...seeded, offseason: { ...seeded.offseason, financials: {} } } }).run();
    expect(ensure(save)).toEqual({ created: false, projection: null });
    const all = settings(save);
    save.db.update(saveMeta).set({ settings: { ...all, offseason: { financials: { 2028: { version: 1, season: 2028,
      growth: 0.07, priorCap: 170000000, date: '2028-06-10', lf: deriveLeagueFinancials(2028, 180000000, { isProjection: true }) } } } } }).run();
    expect(ensure(save, 2028)).toEqual({ created: false, projection: null });
    cap(save);
    save.db.update(leagueFinancials).set({ cap: 164961001 }).where(eq(leagueFinancials.season, 2026)).run();
    const before = settings(save);
    expect(() => ensure(save)).toThrow(/conflict/i); expect(settings(save)).toEqual(before);
  });

  it('builds an explicit user signing from the persisted GAME scale and labels the ledger and inbox', () => {
    const save = draftFixture({ financials: 'none' });
    const all = settings(save);
    save.db.update(saveMeta).set({ settings: { ...all, offseason: { financials: { 2027: {
      version: 1, season: 2027, growth: 0.07, priorCap: 164961000, date: '2027-06-20',
      lf: deriveLeagueFinancials(2027, 176000000, { isProjection: true }),
    } } } } }).run();
    runDraft(save);
    const mine = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 1)!;
    expect(mine.terms).toBeNull();
    const projected = ensure(save).projection!;
    const terms = draftRights(save, 2027).rights.find(r => r.playerId === mine.playerId)!.terms!;
    expect(terms).toMatchObject({ projected: true, gameScale: true });
    expect(terms.salaries).toEqual(projected.scale[mine.number! - 1]!.map(n => Math.round(n * 1.2)));
    const signed = signRookieScale(save, { playerId: mine.playerId });
    expect(signed.terms).toEqual(terms);
    expect(save.db.select().from(transactionLedger).all().find(r => r.type === 'SIGN' && r.playerIds.includes(mine.playerId))).toMatchObject({ notes: expect.stringContaining('In-game projection from the secondary-sourced, user-approved 2026-27 rookie scale (not an official League/NBPA table)') });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `rookie-sign-${mine.playerId}`)).get()!.body).toContain('In-game projection');
    expect(readProjectedRookieScale(save, 2027)).toEqual(projected);
  });

  it('rejects corrupted saved scale/provenance and changed cap inputs without rewriting them', () => {
    const save = fixture(); cap(save); const good = ensure(save).projection!;
    for (const change of [
      (p: typeof good) => { p.scale[0]![0] = p.scale[0]![0]! + 1; },
      (p: typeof good) => { p.provenance.capChain[1]!.cap += 1; },
      (p: typeof good) => { p.provenance.algorithm = 'UNKNOWN' as typeof p.provenance.algorithm; },
    ]) {
      const bad = structuredClone(good); change(bad); replaceProjection(save, bad);
      const before = settings(save), count = changes(save);
      expect(() => readProjectedRookieScale(save, 2027)).toThrow(/projection|scale|provenance/i);
      expect(seasonFinancials(save, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
      expect(() => ensure(save)).toThrow(); expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    }
    replaceProjection(save, good);
    const all = settings(save), off = all.offseason as { financials: Record<string, { lf: { cap: number } }> };
    off.financials['2027']!.lf.cap += 1000;
    save.db.update(saveMeta).set({ settings: all }).run();
    expect(() => ensure(save)).toThrow(/conflict/i);
  });

  it('reads D gameScale compatibly, promotes it only on a write, preserves original provenance after reopen', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'nba-scale-legacy-')), 'save.sqlite');
    const save = fixture(path); cap(save);
    const fin = seasonFinancials(save, 2027);
    if (!fin.ok) throw new Error('Missing financial authority');
    const legacy = projectedRookieScaleFor(2027, fin.lf, { franchiseStartSeason: 2026, capChain: [
      { season: 2024, cap: 140588000 }, { season: 2025, cap: 154647000 }, { season: 2026, cap: 164961000 }, { season: 2027, cap: fin.lf.cap },
    ] })!;
    const all = settings(save), off = all.offseason as { financials: Record<string, object> };
    save.db.update(saveMeta).set({ settings: { ...all, offseason: { ...off, financials: {
      ...off.financials, 2027: { ...off.financials['2027'], gameScale: legacy },
    } } } }).run();
    const before = settings(save), count = changes(save);
    expect(seasonFinancials(save, 2027)).toMatchObject({ ok: true, rookieScale: legacy.scale });
    expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    const promoted = ensure(save).projection!;
    expect(settings(save)).toMatchObject({ offseason: { financials: { 2027: { gameScale: legacy } }, rookieScaleProjections: { 2027: promoted } } });
    // Model D's rollover copying financial authority into the next-season league row.
    const prior = save.db.select().from(leagueFinancials).where(eq(leagueFinancials.season, 2026)).get()!;
    const lf = fin.lf;
    save.db.insert(season).values({ season: 2027, phase: 'TRAINING_CAMP_PRESEASON' }).run();
    save.db.insert(leagueFinancials).values({ ...prior, season: 2027, cap: lf.cap, floor: lf.floor, tax: lf.tax,
      apron1: lf.apron1, apron2: lf.apron2, ntMle: lf.ntMLE, tpMle: lf.tpMLE, roomMle: lf.roomMLE, bae: lf.bae,
      taxBracketSize: lf.taxBracketSize, tradeBufferLow: lf.tradeBufferLow, tradeBreakHigh: lf.tradeBreakHigh,
      tradeCushion: lf.tradeCushion, roomCushion: lf.roomCushion, cashLimit: lf.cashLimit,
      minSalaryByYos: [...lf.minSalaryByYOS], twoWaySalary: lf.twoWaySalary, isProjection: true, rookieScale: promoted.scale }).run();
    expect(readProjectedRookieScale(save, 2027)).toEqual(promoted);
    save.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(readProjectedRookieScale(reopened, 2027)).toEqual(promoted);
    expect(ensure(reopened)).toEqual({ created: false, projection: promoted });
    const bad = structuredClone(legacy); bad.provenance.capChain[1]!.cap++;
    const current = settings(reopened), old = current.offseason as { financials: Record<string, object> };
    reopened.db.update(saveMeta).set({ settings: { ...current, offseason: { ...old, financials: {
      ...old.financials, 2027: { ...old.financials['2027'], gameScale: bad },
    } } } }).run();
    expect(seasonFinancials(reopened, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
  });

  it('creates at the offseason mutation boundary and rolls projection, event and inbox back with the day', () => {
    const save = fixture(); const before = settings(save), contracts = actualContracts(save);
    const draft = (_save: SaveHandle, year: number) => ({ year, complete: false, unresolvedPickIds: [] });
    save.sqlite.exec("CREATE TRIGGER fail_scale_inbox BEFORE INSERT ON inbox_message WHEN NEW.id='rookie-scale-projection-2027' BEGIN SELECT RAISE(ABORT,'scale inbox failed'); END");
    expect(() => advanceOffseason(save, draft, 'day')).toThrow(/scale inbox failed/);
    expect(settings(save)).toEqual(before); expect(actualContracts(save)).toEqual(contracts);
    expect(save.db.select().from(saveMeta).get()!.currentDate).toBe('2027-06-10');
    save.sqlite.exec('DROP TRIGGER fail_scale_inbox');
    expect(advanceOffseason(save, draft, 'day').daysAdvanced).toBe(1);
    expect(readProjectedRookieScale(save, 2027)?.kind).toBe('PROJECTED_GAME_SCALE');
    const committed = settings(save);
    save.db.update(saveMeta).set({ currentDate: '2027-06-24' }).run();
    expect(advanceOffseason(save, draft, 'day').stoppedReason).toBe('DRAFT_PENDING');
    expect(settings(save)).toEqual(committed);
  });

  it('reuses exact bytes after reopen/backup restore and refuses a held writer without partial persistence', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'nba-scale-bridge-')), 'save.sqlite');
    const save = fixture(path); cap(save);
    const other = openSaveDb(path); saves.push(other);
    other.sqlite.exec('BEGIN IMMEDIATE');
    expect(() => ensure(save)).toThrow(/locked|busy/i);
    other.sqlite.exec('ROLLBACK');
    expect(readProjectedRookieScale(save, 2027)).toBeNull();
    const projection = ensure(save).projection!;
    const backup = `${path}.backup`; save.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    // SQLite's own backup is used by the host; test an equivalent disk restore boundary.
    return save.sqlite.backup(backup).then(() => {
      save.close();
      const reopened = openSaveDb(path), restored = openSaveDb(backup); saves.push(reopened, restored);
      for (const s of [reopened, restored]) {
        const before = settings(s), count = changes(s);
        expect(readProjectedRookieScale(s, 2027)).toEqual(projection);
        expect(ensure(s)).toEqual({ created: false, projection }); expect(settings(s)).toEqual(before); expect(changes(s)).toEqual(count);
      }
    });
    // Fixture build + held-writer probe + reopen/backup restore exceed the default 15 s under full-suite load.
  }, 60_000);
});
