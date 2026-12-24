import { afterEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportSaveToBuffer, importSaveFromBuffer, openSaveDb, person, player, saveMeta, type SaveHandle } from '@nba/schema';
import { seedSave } from '../save/newSave.js';
import bundledAsset from './league-history-baseline.json' with { type: 'json' };
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { historicalJerseyAvailability, loadLeagueHistoryBaseline, readLeagueHistoryBaseline, seedLeagueHistoryBaseline, validateLeagueHistoryBaseline } from './leagueHistoryBaseline.js';
import { assignArrivalJersey } from './jerseyRetirement.js';
import { archiveFranchiseSeason, franchiseHistory } from './franchiseHistory.js';

const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(s => s.close()));
function fixture(path = ':memory:') {
  const s = openSaveDb(path); saves.push(s);
  const league = awardLeague();
  league.players.find(p => p.id === 'jamesle01')!.teamId = 'LAL';
  league.players.find(p => p.id === 'jamesle01')!.jersey = '6';
  seedSave(s, league, { name: 'Historical baseline', saveSeed: 1, startDate: '2026-11-01' });
  return { s, league };
}
it.skip('assigns arrivals around sourced retired numbers for all 30 franchises', () => {
  const { s } = fixture();
  s.db.insert(person).values({ id: 'new-arrival', firstName: 'New', lastName: 'Arrival', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'new-arrival', positions: ['SF'], yos: 1, noTradeClause: false, injuryStatus: 'HEALTHY', jerseyNumber: 6 }).run();
  for (const f of loadLeagueHistoryBaseline().franchises) {
    const number = f.retiredJerseys.entries.find(j => j.protected && Number(j.number) > 0)?.number ?? '6';
    s.db.update(player).set({ jerseyNumber: Number(number) }).where(eq(player.personId, 'new-arrival')).run();
    s.sqlite.transaction(() => assignArrivalJersey(s, f.teamId, 'new-arrival'))();
    const assigned = s.db.select().from(player).all().find(p => p.personId === 'new-arrival')!.jerseyNumber;
    expect(assigned).not.toBe(Number(number));
    expect(historicalJerseyAvailability(s, f.teamId, String(assigned), 'new-arrival').available).toBe(true);
  }
  s.sqlite.transaction(() => archiveFranchiseSeason(s, 2026, '2027-10-04'))();
  for (const snapshot of Object.values(franchiseHistory(s).seasons)) {
    expect(snapshot.baseline!.allTimeTotals).toMatchObject({ points: { status: 'UNAVAILABLE' }, rebounds: { status: 'UNAVAILABLE' }, assists: { status: 'UNAVAILABLE' }, steals: { status: 'UNAVAILABLE' }, blocks: { status: 'UNAVAILABLE' } });
  }
});
it.skip('validates sourced coverage for all 30 franchises through 2025–26, separating competitions and units', () => {
  const baseline = loadLeagueHistoryBaseline();
  expect(baseline.franchises).toHaveLength(30);
  expect(baseline.franchises.reduce((n, f) => n + f.championships.value, 0)).toBe(79); // one defunct Baltimore title excluded
  expect(baseline.franchises.reduce((n, f) => n + f.finalsAppearances.value, 0)).toBe(157); // three defunct finalist appearances excluded
  expect(baseline.franchises.reduce((n, f) => n + f.conferenceTitles.value, 0)).toBe(112);
  expect(baseline.franchises.find(f => f.teamId === 'NYK')?.championships.seasons).toContain(2025);
  expect(baseline.franchises.find(f => f.teamId === 'SAS')?.finalsAppearances.value).toBe(7);
  expect(baseline.franchises.find(f => f.teamId === 'BKN')?.championships.value).toBe(0); // ABA championships excluded
  for (const f of baseline.franchises) {
    expect(f.lineage.sourceRefs.length).toBeGreaterThan(0);
    expect(f.retiredJerseys.status).toBe('VERIFIED');
    for (const c of [...Object.values(f.allTimeTotals), f.rateRecords, f.bestRecord, f.worstRecord]) {
      expect(c).toMatchObject({ status: 'UNAVAILABLE', throughSeason: 2025, reason: expect.any(String) });
      expect(c).not.toHaveProperty('value');
    }
  }
  expect(baseline.franchises.find(f => f.teamId === 'CHA')?.lineage.excluded).toContain('Dax Belcroft/Brass history from 2002 onward');
  expect(baseline.franchises.find(f => f.teamId === 'NOP')?.lineage.excluded).toContain('New Orleans Jazz (belongs to Utah)');
  expect(baseline.franchises.find(f => f.teamId === 'WAS')?.lineage.excluded).toContain('Baltimore Bullets (1944–1954; unrelated franchise)');
});
it.skip.each([
  ['missing franchise', (b: any) => b.franchises.pop()],
  ['duplicate franchise', (b: any) => { b.franchises[1].teamId = b.franchises[0].teamId; }],
  ['unsupported version', (b: any) => { b.schemaVersion = 2; }],
  ['missing source', (b: any) => { b.franchises[0].championships.sourceRefs = ['invented']; }],
  ['empty verified sources', (b: any) => { b.franchises[0].lineage.sourceRefs = []; }],
  ['invented counts', (b: any) => { b.franchises[0].championships.value++; }],
  ['future season', (b: any) => { b.franchises[0].championships.seasons[0] = 2026; }],
  ['pre-conference title', (b: any) => { b.franchises[0].conferenceTitles = { ...b.franchises[0].conferenceTitles, value: 1, seasons: [1957] }; }],
  ['unavailable value', (b: any) => { b.franchises[0].allTimeTotals.points.value = 0; }],
  ['missing honoree', (b: any) => { b.franchises[0].retiredJerseys.entries[0].honorees = []; }],
  ['duplicate jersey', (b: any) => { b.franchises[0].retiredJerseys.entries.push(b.franchises[0].retiredJerseys.entries[0]); }],
  ['invented legacy lock', (b: any) => { b.franchises.find((f: any) => f.teamId === 'OKC').retiredJerseys.entries.find((j: any) => j.scope === 'LEGACY').protected = true; }],
] as const)('rejects malformed schema: %s', (_name, change) => {
  const baseline = loadLeagueHistoryBaseline(); change(baseline);
  expect(() => validateLeagueHistoryBaseline(baseline)).toThrow();
});
it.skip('enforces every sourced franchise lock from Day 1, keeps multiple honorees and 0/00 distinct', () => {
  const { s } = fixture(), pinned = readLeagueHistoryBaseline(s)!;
  for (const f of pinned.snapshot.franchises) for (const j of f.retiredJerseys.entries.filter(j => j.protected)) {
    expect(historicalJerseyAvailability(s, f.teamId, j.number, 'new-player').available, `${f.teamId} ${j.number}`).toBe(false);
  }
  expect(pinned.snapshot.franchises.find(f => f.teamId === 'NYK')?.retiredJerseys.entries.find(j => j.number === '15')?.honorees).toEqual(['Earl Monroe', 'Dick McGuire']);
  expect(historicalJerseyAvailability(s, 'BOS', '00').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'BOS', '0').available).toBe(true);
  expect(historicalJerseyAvailability(s, 'CHI', '23').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'GSW', '23').available).toBe(true);
  expect(historicalJerseyAvailability(s, 'LAC', '6').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'LAL', '6', 'jamesle01')).toMatchObject({ available: true, reason: expect.stringContaining('grandfathering') });
  expect(historicalJerseyAvailability(s, 'LAL', '6', 'other').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'MIA', '13').available).toBe(true);
  expect(historicalJerseyAvailability(s, 'POR', '1').available).toBe(true);
  expect(historicalJerseyAvailability(s, 'OKC', '10').available).toBe(true);
  expect(historicalJerseyAvailability(s, 'CHA', '1').available).toBe(false); // future announcement
  expect(historicalJerseyAvailability(s, 'TOR', '7').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'BOS', '100').available).toBe(false);
  expect(historicalJerseyAvailability(s, 'ZZZ', '1').available).toBeNull();
});
it.skip('pins the full versioned snapshot, is idempotent and read-only, and survives disk reopen and restore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'history-baseline-')), path = join(dir, 'save.sqlite');
  const { s, league } = fixture(path);
  const originalAssetName = bundledAsset.franchises[0]!.name;
  try {
    const before = s.sqlite.serialize(), pinned = readLeagueHistoryBaseline(s)!;
    const changedAsset = loadLeagueHistoryBaseline(); changedAsset.franchises[0]!.name = 'Changed later asset';
    bundledAsset.franchises[0]!.name = 'Updated bundled asset after save creation';
    expect(readLeagueHistoryBaseline(s)).toEqual(pinned);
    s.sqlite.transaction(() => seedLeagueHistoryBaseline(s, league, '2026-11-01'))();
    expect(s.sqlite.serialize()).toEqual(before);
    const exported = exportSaveToBuffer({ savePath: path, sqlite: s.sqlite });
    const imported = importSaveFromBuffer(exported, dir, { newName: 'restored' });
    const restored = openSaveDb(imported.savePath); saves.push(restored);
    expect(readLeagueHistoryBaseline(restored)).toEqual(pinned);
    restored.close(); saves.splice(saves.indexOf(restored), 1);
    s.close(); saves.splice(saves.indexOf(s), 1);
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(readLeagueHistoryBaseline(reopened)).toEqual(pinned);
    expect(historicalJerseyAvailability(reopened, 'LAL', '6', 'jamesle01').available).toBe(true);
    const meta = reopened.db.select().from(saveMeta).get()!;
    reopened.db.update(saveMeta).set({ settings: { ...meta.settings, leagueHistoryBaseline: { ...pinned, snapshot: changedAsset } } }).run();
    expect(() => readLeagueHistoryBaseline(reopened)).toThrow('digest/version');
    reopened.close(); saves.splice(saves.indexOf(reopened), 1);
  } finally { bundledAsset.franchises[0]!.name = originalAssetName; saves.splice(0).forEach(handle => handle.close()); rmSync(dir, { recursive: true, force: true }); }
});
it('never backfills legacy/fictional or pre-cutoff saves, and outer rollback removes the entire pin', () => {
  const { s, league } = fixture(); s.db.update(saveMeta).set({ settings: {} }).run();
  const before = s.sqlite.serialize();
  expect(readLeagueHistoryBaseline(s)).toBeNull();
  expect(historicalJerseyAvailability(s, 'BOS', '33').available).toBeNull();
  s.sqlite.transaction(() => seedLeagueHistoryBaseline(s, league, '2026-06-01'))();
  s.sqlite.transaction(() => seedLeagueHistoryBaseline(s, { ...league, meta: { ...league.meta, season: 2025 } }, '2026-11-01'))();
  expect(s.sqlite.serialize()).toEqual(before);
  const logicalBefore = s.db.select().from(saveMeta).all();
  expect(() => s.sqlite.transaction(() => { seedLeagueHistoryBaseline(s, league, '2026-11-01'); throw new Error('rollback'); })()).toThrow('rollback');
  expect(s.db.select().from(saveMeta).all()).toEqual(logicalBefore);
  expect(readLeagueHistoryBaseline(s)).toBeNull();
});
