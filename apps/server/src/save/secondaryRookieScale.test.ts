import { readFileSync } from 'node:fs';
import {
  deriveLeagueFinancials, projectedRookieScaleFor, projectedRookieScaleFromSecondary2026For, rookieScaleFor, ROOKIE_SCALE_2026_SECONDARY_SHA256,
} from '@nba/cba';
import { contract, contractYear, inboxMessage, openSaveDb, playoffSeries, saveMeta, season, transactionLedger, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFinancials } from '../draft/financials.js';
import { draftRights, signRookieScale } from '../draft/rookies.js';
import { cleanup as cleanupDraft, fixture as draftFixture, runDraft, tempPath, track } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { ensureCapProjection } from '../offseason/financials.js';
import { offseasonContext } from '../offseason/options.js';
import { rolloverReadiness } from '../offseason/rollover.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { inbox } from '../season/views.js';
import { ensureProjectedRookieScale, readProjectedRookieScale, seasonFinancials } from './financials.js';
import { createSaveFromLeague } from './newSave.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) if (s.sqlite.open) s.close(); cleanupDraft(); });

/** A disposable save from the real league file, moved to the day after a completed 2026-27 Finals. */
function realSave(path = ':memory:') {
  const save = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Secondary scale', saveSeed: 27, userTeamId: 'BOS' });
  saves.push(save);
  save.db.update(saveMeta).set({ currentDate: '2027-06-10' }).run();
  save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
    highSeedTeamId: 'BOS', lowSeedTeamId: 'LAL', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
    gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'BOS' }).run();
  return save;
}
const settings = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.settings;
const changes = (s: SaveHandle) => s.sqlite.prepare('SELECT total_changes() n').get();
const actual = (s: SaveHandle) => ({ contracts: s.db.select().from(contract).all(), years: s.db.select().from(contractYear).all() });
const cap = (s: SaveHandle) => s.sqlite.transaction(() => ensureCapProjection(s, offseasonContext(s))).immediate();
const ensure = (s: SaveHandle, year = 2027) => s.sqlite.transaction(() => ensureProjectedRookieScale(s, year)).immediate();
const projectedLf = (s: SaveHandle, year: number) => { const f = seasonFinancials(s, year); if (!f.ok) throw new Error('no financials'); return f.lf; };
const pendingDraft = (_s: SaveHandle, year: number) => ({ year, complete: false, unresolvedPickIds: [] });

/** Exactly what the pre-re-anchor build persisted for a 2026-start save. */
function v1Persisted(s: SaveHandle, year = 2027) {
  const lf = projectedLf(s, year);
  const capChain = [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 154_647_000 }, { season: 2026, cap: 164_961_000 }, { season: year, cap: lf.cap }];
  const result = projectedRookieScaleFor(year, lf, { franchiseStartSeason: 2026, capChain })!;
  return { ...result, provenance: { ...result.provenance, franchiseStartSeason: 2026, capSources: [
    { season: 2024, cap: 140_588_000, source: 'https://pr.nba.com/2024-25-nba-season-salary-cap/', projected: false },
    { season: 2025, cap: 154_647_000, source: 'https://pr.nba.com/nba-salary-cap-2025-26-season/', projected: false },
    { season: 2026, cap: 164_961_000, source: 'https://pr.nba.com/2026-27-salary-cap/', projected: false },
    { season: year, cap: lf.cap, projected: true, source: `save:settings.offseason.financials/${year}` },
  ] } };
}
function writeProjection(s: SaveHandle, year: number, projection: unknown) {
  const all = settings(s), off = all.offseason as Record<string, unknown>;
  s.db.update(saveMeta).set({ settings: { ...all, offseason: { ...off, rookieScaleProjections: { ...(off.rookieScaleProjections as object), [year]: projection } } } }).run();
}
function add2028Projection(s: SaveHandle) {
  const all = settings(s), off = all.offseason as { financials: Record<string, unknown> };
  s.db.update(saveMeta).set({ settings: { ...all, offseason: { ...off, financials: { ...off.financials, 2028: { version: 1, season: 2028, growth: 0.05,
    priorCap: projectedLf(s, 2027).cap, date: '2028-06-10', lf: deriveLeagueFinancials(2028, Math.round(projectedLf(s, 2027).cap * 1.05), { isProjection: true }) } } } } }).run();
}

describe('first playable rookie class: GAME projection anchored on the secondary-sourced, user-approved 2026 table', () => {
  it('a fresh real save signs its first draft into 2027 contracts and saves the scale only on the calendar write', () => {
    const save = realSave(); const contracts = actual(save);
    // The real 2026 draft predates the save; its first draft is 2027, so 2026 rookie rights do not exist.
    expect(save.db.select().from(season).all().map((r) => r.season)).toEqual([2026]);
    const before = settings(save), count = changes(save);
    // GET/open paths never create financials or a scale. Save creation persisted only the season-start 2027 cap
    // projection (user ruling 2026-11-18, option A); the scale still waits for the calendar write.
    expect(resolveFinancials(save, 2027)).toMatchObject({ ok: false });
    expect(readProjectedRookieScale(save, 2027)).toBeNull();
    expect(seasonFinancials(save, 2027)).toMatchObject({ ok: true, source: 'OFFSEASON_PROJECTION', projected: true });
    expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);

    expect(advanceOffseason(save, pendingDraft, 'day').daysAdvanced).toBe(1);
    const saved = readProjectedRookieScale(save, 2027)!;
    const lf = projectedLf(save, 2027);
    expect(saved).toEqual({ ...projectedRookieScaleFromSecondary2026For(2027, lf, { franchiseStartSeason: 2026,
      capChain: [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: lf.cap }] })!, provenance: expect.objectContaining({
      algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', franchiseStartSeason: 2026,
      anchor: expect.objectContaining({ kind: 'SECONDARY_USER_APPROVED', official: false, fixtureSha256: ROOKIE_SCALE_2026_SECONDARY_SHA256 }),
      capSources: [{ season: 2026, cap: 164_961_000, projected: false, source: 'https://pr.nba.com/2026-27-salary-cap/' },
        { season: 2027, cap: lf.cap, projected: true, source: 'save:settings.offseason.financials/2027' }] }) });
    expect(JSON.stringify(saved)).not.toMatch(/"OFFICIAL"|"official":true/);
    expect(resolveFinancials(save, 2027)).toMatchObject({ ok: true, projected: true, gameScale: true, rookieScale: saved.scale,
      scaleSource: { kind: 'PROJECTED_GAME_SCALE', anchor: 'SECONDARY_USER_APPROVED', algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1',
        label: expect.stringMatching(/secondary-sourced, user-approved 2026-27 rookie scale \(not an official League\/NBPA table\)/) } });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'rookie-scale-projection-2027')).get()!.body).toMatch(/secondary-sourced, user-approved/);
    // The rollover ROOKIE_SCALE_MISSING gate now sees a 30-row scale.
    expect(rolloverReadiness(save).blockers.map((b) => b.code)).not.toContain('ROOKIE_SCALE_MISSING');
    // Imported actual contracts are untouched.
    expect(actual(save)).toEqual(contracts);
    // Idempotent replay of the next day writes no second scale or inbox message.
    const once = settings(save).offseason as { rookieScaleProjections: object };
    expect(advanceOffseason(save, pendingDraft, 'day').daysAdvanced).toBe(1);
    expect((settings(save).offseason as { rookieScaleProjections: object }).rookieScaleProjections).toEqual(once.rookieScaleProjections);
    expect(save.db.select().from(inboxMessage).all().filter((m) => m.id === 'rookie-scale-projection-2027')).toHaveLength(1);
    const mailId = 'rookie-scale-projection-2027';
    const oldBody = 'Fictional-future GAME projection from the 2026-27 rookie scale.';
    save.db.update(inboxMessage).set({ body: oldBody, subject: '2027 projected GAME rookie scale available' }).where(eq(inboxMessage.id, mailId)).run();
    expect(inbox(save).find(m => m.id === mailId)).toMatchObject({
      subject: '2027 projected rookie scale available', body: 'In-game projection from the 2026-27 rookie scale.',
    });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, mailId)).get()!.body).toBe(oldBody);
  });

  it('rolls the scale back with the day on an injected failure, then persists once', () => {
    const save = realSave(); const before = settings(save);
    save.sqlite.exec("CREATE TRIGGER fail_secondary BEFORE INSERT ON inbox_message WHEN NEW.id='rookie-scale-projection-2027' BEGIN SELECT RAISE(ABORT,'secondary scale failed'); END");
    expect(() => advanceOffseason(save, pendingDraft, 'day')).toThrow(/secondary scale failed/);
    expect(settings(save)).toEqual(before);
    expect(save.db.select().from(saveMeta).get()!.currentDate).toBe('2027-06-10');
    save.sqlite.exec('DROP TRIGGER fail_secondary');
    advanceOffseason(save, pendingDraft, 'day');
    expect(readProjectedRookieScale(save, 2027)?.provenance.algorithm).toBe('SECONDARY2026_ANNUAL_CENTS_V1');
  });

  it('reopens from disk and a restored copy with identical bytes and no writes', async () => {
    const path = tempPath();
    const save = realSave(path); advanceOffseason(save, pendingDraft, 'day');
    const projection = readProjectedRookieScale(save, 2027)!;
    const backup = `${path}.backup`; save.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await save.sqlite.backup(backup); save.close();
    for (const s of [track(openSaveDb(path)), track(openSaveDb(backup))]) {
      const before = settings(s), count = changes(s);
      expect(readProjectedRookieScale(s, 2027)).toEqual(projection);
      expect(ensure(s)).toEqual({ created: false, projection });
      expect(settings(s)).toEqual(before); expect(changes(s)).toEqual(count);
    }
  });

  it.each([100, 120])('a user first-round signing at %i%% builds the contract from the persisted scale', (pct) => {
    const save = draftFixture({ financials: 'none' });
    const all = settings(save);
    save.db.update(saveMeta).set({ settings: { ...all, offseason: { financials: { 2027: { version: 1, season: 2027, growth: 0.07,
      priorCap: 164_961_000, date: '2027-06-20', lf: deriveLeagueFinancials(2027, 176_000_000, { isProjection: true }) } } } } }).run();
    runDraft(save);
    const scale = ensure(save).projection!;
    const mine = draftRights(save, 2027).rights.find((r) => r.isUser && r.round === 1)!;
    const expected100 = projectedRookieScaleFromSecondary2026For(2027, deriveLeagueFinancials(2027, 176_000_000, { isProjection: true }),
      { franchiseStartSeason: 2026, capChain: [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: 176_000_000 }] })!.scale[mine.number! - 1]!;
    expect(scale.scale[mine.number! - 1]).toEqual(expected100);
    expect(mine.terms!.scaleSource).toMatchObject({ kind: 'PROJECTED_GAME_SCALE', anchor: 'SECONDARY_USER_APPROVED' });
    const signed = signRookieScale(save, { playerId: mine.playerId, scalePct: pct });
    expect(signed.terms.salaries).toEqual(expected100.map((a) => Math.round(a * pct / 100)));
    expect(signed.terms.salaries.every(Number.isSafeInteger)).toBe(true);
    const years = save.db.select().from(contractYear).where(eq(contractYear.contractId, signed.contractId)).all().sort((a, b) => a.season - b.season);
    expect(years.map((y) => [y.season, y.baseSalary, y.optionType])).toEqual(signed.terms.salaries.map((amount, i) =>
      [2027 + i, amount, i < 2 ? 'NONE' : 'ROOKIE_TEAM_OPTION']));
    expect(save.db.select().from(transactionLedger).all().find((r) => r.contractId === signed.contractId)!.notes)
      .toContain('secondary-sourced, user-approved 2026-27 rookie scale (not an official League/NBPA table)');
  });

  it('serves the 2026 table directly only through an explicit provider, labelled secondary-sourced', () => {
    const save = realSave();
    // The host does not inject a provider, so actual-season 2026 rights (none exist in a new save) stay closed.
    expect(resolveFinancials(save, 2026)).toMatchObject({ ok: false, reason: expect.stringMatching(/not loaded/) });
    expect(resolveFinancials(save, 2026, rookieScaleFor)).toMatchObject({ ok: true, projected: false,
      scaleSource: { kind: 'SECONDARY_USER_APPROVED', label: expect.stringMatching(/Secondary-sourced, user-approved .*not an official/) } });
  });
});

describe('backward compatibility with NBA2024_ANNUAL_CENTS_V1 saves', () => {
  it('reads an existing V1 scale unchanged on GET/open, never rewrites it, and keeps V1 for later seasons', () => {
    const path = tempPath();
    const save = realSave(path); cap(save);
    const legacy = v1Persisted(save);
    writeProjection(save, 2027, legacy);
    const before = settings(save), count = changes(save);
    expect(readProjectedRookieScale(save, 2027)).toEqual(legacy);
    expect(resolveFinancials(save, 2027)).toMatchObject({ ok: true, rookieScale: legacy.scale,
      scaleSource: { kind: 'PROJECTED_GAME_SCALE', anchor: 'NBA2024_OFFICIAL', algorithm: 'NBA2024_ANNUAL_CENTS_V1', label: 'In-game rookie scale projected from published League salary figures' } });
    expect(ensure(save)).toEqual({ created: false, projection: legacy });
    expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    advanceOffseason(save, pendingDraft, 'day');
    expect(readProjectedRookieScale(save, 2027)).toEqual(legacy);
    expect(settings(save).offseason).toMatchObject({ rookieScaleProjections: { 2027: legacy } });
    save.close();
    const reopened = track(openSaveDb(path));
    expect(readProjectedRookieScale(reopened, 2027)).toEqual(legacy);
    // Continuity: a save that already persisted V1 keeps V1 for its next season.
    add2028Projection(reopened);
    expect(ensure(reopened, 2028).projection!.provenance.algorithm).toBe('NBA2024_ANNUAL_CENTS_V1');
  });

  it('a save without V1 history uses the re-anchor for every later season', () => {
    const save = realSave(); cap(save); ensure(save); add2028Projection(save);
    const p = ensure(save, 2028).projection!;
    expect(p.provenance).toMatchObject({ algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1',
      capChain: [{ season: 2026, cap: 164_961_000 }, { season: 2027, cap: projectedLf(save, 2027).cap }, { season: 2028, cap: projectedLf(save, 2028).cap }] });
  });

  it('fails closed on an unknown algorithm or a tampered secondary anchor without writes', () => {
    const save = realSave(); cap(save); const good = ensure(save).projection!;
    for (const tamper of [
      (p: typeof good) => { (p.provenance as { algorithm: string }).algorithm = 'OFFICIAL_2026'; },
      (p: typeof good) => { (p.provenance as { anchor: { fixtureSha256: string } }).anchor.fixtureSha256 = '0'.repeat(64); },
      (p: typeof good) => { (p.provenance as { anchor: { official: boolean } }).anchor.official = true; },
    ]) {
      const bad = structuredClone(good); tamper(bad); writeProjection(save, 2027, bad);
      const before = settings(save), count = changes(save);
      expect(seasonFinancials(save, 2027)).toEqual({ ok: false, reason: 'MALFORMED' });
      expect(resolveFinancials(save, 2027)).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
      expect(() => ensure(save)).toThrow();
      expect(settings(save)).toEqual(before); expect(changes(save)).toEqual(count);
    }
  });

  it('fails closed when the 2026 anchor cap in the save conflicts with the published cap', () => {
    const save = realSave(); cap(save);
    save.sqlite.prepare('UPDATE league_financials SET is_projection = 1 WHERE season = 2026').run();
    const before = settings(save);
    expect(() => ensure(save)).toThrow(/conflict/i);
    expect(settings(save)).toEqual(before);
  });
});
