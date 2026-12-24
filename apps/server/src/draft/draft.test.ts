import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { bigBoard, draftClass, draftPick, inboxMessage, openSaveDb, person, prospect, prospectHidden, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { ATTRIBUTE_KEYS, POSITIONS, PROSPECT_PATHWAYS } from '@nba/schema/enums';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { overallRating } from '@nba/engine';
import { generateClassMeta, generateProspect } from './generate.js';
import { ensureDraftClass, draftReadiness, progressDraftClass } from './service.js';
import { draftBoardView } from './views.js';
import { registerDraftRoutes } from './routes.js';
import { advance } from '../season/loop.js';
import { buildApp } from '../app.js';
import { game } from '@nba/schema';

const saves: SaveHandle[] = [];
const dirs: string[] = [];

it('supplies rotation-level first-round talent across ten seeded draft intakes', () => {
  for (let year = 2027; year <= 2036; year++) {
    const meta = generateClassMeta(41, year);
    const firstRound = Array.from({ length: 80 }, (_, i) => generateProspect(41, year, i, meta))
      .sort((a, b) => overallRating(b.hidden.trueRatings) - overallRating(a.hidden.trueRatings)).slice(0, 30);
    const mean = firstRound.reduce((n, p) => n + overallRating(p.hidden.trueRatings), 0) / 30;
    const peak = firstRound.reduce((n, p) => n + p.hidden.potentialPeak, 0) / 30;
    expect(mean).toBeGreaterThan(71);
    expect(mean).toBeLessThan(81);
    expect(peak).toBeGreaterThan(83);
    expect(peak).toBeLessThan(94);
  }
});
afterEach(() => {
  for (const save of saves.splice(0)) if (save.sqlite.open) save.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(seed = 27, path = ':memory:') {
  const save = openSaveDb(path); saves.push(save);
  save.db.insert(saveMeta).values({ id: 'save', name: 'Draft test', saveSeed: seed, engineVersion: 'test', schemaVersion: 1,
    currentDate: '2026-10-01', dayIndex: 0, settings: { unrelated: { keep: true } }, createdAt: '2026-10-01' }).run();
  save.db.insert(season).values({ season: 2026, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  return save;
}
function snapshot(save: SaveHandle) {
  return [save.db.select().from(draftClass).all(), save.db.select().from(person).all(),
    save.db.select().from(prospect).all(), save.db.select().from(prospectHidden).all(), save.db.select().from(bigBoard).all()];
}

describe('persisted future draft classes', () => {
  it('replays seed/year exactly, separates year and seed IDs, and keeps prefixes stable across sizes', () => {
    const a = fixture(); const b = fixture(); const c = fixture(28);
    ensureDraftClass(a, 2027); ensureDraftClass(b, 2027); ensureDraftClass(c, 2027);
    expect(snapshot(a)).toEqual(snapshot(b));
    const ids = a.db.select().from(prospect).all().map(p => p.personId);
    expect(ids).toHaveLength(80);
    expect(c.db.select().from(prospect).all().every(p => !ids.includes(p.personId))).toBe(true);
    ensureDraftClass(b, 2028, 20);
    expect(b.db.select().from(prospect).where(eq(prospect.draftYearEligible, 2028)).all().every(p => !ids.includes(p.personId))).toBe(true);
    const d = fixture(); ensureDraftClass(d, 2027, 20);
    expect(d.db.select().from(prospectHidden).all()).toEqual(a.db.select().from(prospectHidden).all().slice(0, 20));
  });
  it('is idempotent without rerolling, preserves settings, and rejects incompatible requested sizes', () => {
    const save = fixture();
    expect(ensureDraftClass(save, 2027)).toEqual({ year: 2027, created: true, prospectCount: 80 });
    expect(save.db.select().from(draftClass).get()!.percentileToRatingMapVersion).toBe('generated-v2/80');
    // Already generated v1 classes remain intact; calibration never rerolls saved prospects.
    save.db.update(draftClass).set({ percentileToRatingMapVersion: 'generated-v1/80' }).run();
    const before = snapshot(save);
    expect(ensureDraftClass(save, 2027)).toEqual({ year: 2027, created: false, prospectCount: 80 });
    expect(snapshot(save)).toEqual(before);
    expect(() => ensureDraftClass(save, 2027, 60)).toThrow();
    expect(save.db.select().from(inboxMessage).all()).toHaveLength(1);
    expect(save.db.select().from(saveMeta).get()!.settings).toEqual({ unrelated: { keep: true } });
  });
  it('generates valid enums, provenance, ages and varied bounded internal attributes', () => {
    const save = fixture(); ensureDraftClass(save, 2027);
    for (const p of save.db.select().from(prospect).all()) {
      expect(POSITIONS).toContain(p.position); expect(PROSPECT_PATHWAYS).toContain(p.pathway);
      expect(['HS', 'PREP']).not.toContain(p.pathway);
    }
    for (const p of save.db.select().from(person).all()) {
      expect(p.kind).toBe('PROSPECT'); expect(p.dataQuality?.birthDate).toBe('GENERATED');
      expect(p.externalId).toBeNull();
    }
    for (const h of save.db.select().from(prospectHidden).all()) {
      expect(Object.keys(h.trueRatings).sort()).toEqual([...ATTRIBUTE_KEYS].sort());
      expect(new Set(Object.values(h.trueRatings)).size).toBeGreaterThan(3);
      for (const value of Object.values(h.trueRatings)) { expect(value).toBeGreaterThanOrEqual(0); expect(value).toBeLessThanOrEqual(100); }
      expect(h.potentialPeak).toBeGreaterThanOrEqual(35); expect(h.potentialPeak).toBeLessThanOrEqual(99);
      expect(h.potentialPercentile).toBeGreaterThanOrEqual(0); expect(h.potentialPercentile).toBeLessThanOrEqual(1);
    }
    expect(save.sqlite.pragma('foreign_key_check')).toEqual([]);
    for (const p of draftBoardView(save, 2027).prospects) {
      expect(p.age).toBeGreaterThanOrEqual(19); expect(p.age).toBeLessThanOrEqual(24);
      expect(p.estimatedOverall).toBeGreaterThanOrEqual(0); expect(p.estimatedOverall).toBeLessThanOrEqual(99);
      expect(p.estimatedRangeLow).toBeLessThanOrEqual(p.estimatedOverall);
      expect(p.estimatedRangeHigh).toBeGreaterThanOrEqual(p.estimatedOverall);
    }
  });
  it.each([0, -1, 1.5, 501, NaN])('rejects invalid class size %s without writes', size => {
    const save = fixture(); expect(() => ensureDraftClass(save, 2027, size)).toThrow();
    expect(snapshot(save).every(rows => rows.length === 0)).toBe(true);
  });
  it.each([2026, 2027.5, NaN, 10000])('rejects past or invalid year %s', year => {
    expect(() => ensureDraftClass(fixture(), year)).toThrow();
  });
  it('rolls all class and inbox writes back when the final inbox insert fails', () => {
    const save = fixture();
    save.sqlite.exec("CREATE TRIGGER reject_draft BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    expect(() => ensureDraftClass(save, 2027)).toThrow('injected failure');
    expect(snapshot(save).every(rows => rows.length === 0)).toBe(true);
    save.sqlite.exec('DROP TRIGGER reject_draft');
    expect(ensureDraftClass(save, 2027).created).toBe(true);
  });
  it('refuses partial persisted classes instead of silently regenerating them', () => {
    const save = fixture(); ensureDraftClass(save, 2027);
    save.db.delete(prospectHidden).where(eq(prospectHidden.prospectId, save.db.select().from(prospectHidden).get()!.prospectId)).run();
    const before = snapshot(save);
    expect(() => ensureDraftClass(save, 2027)).toThrow();
    expect(draftReadiness(save, 2027).complete).toBe(false);
    expect(draftBoardView(save, 2027).status).toBe('INCOMPLETE');
    expect(snapshot(save)).toEqual(before);
  });
  it('reopens a disk save with identical public and hidden state and no duplicate event', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-draft-')); dirs.push(dir);
    const path = join(dir, 'draft.sqlite'); const save = fixture(27, path);
    ensureDraftClass(save, 2027); const rows = snapshot(save); const view = draftBoardView(save, 2027); save.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(snapshot(reopened)).toEqual(rows); expect(draftBoardView(reopened, 2027)).toEqual(view);
    expect(ensureDraftClass(reopened, 2027).created).toBe(false);
    expect(reopened.db.select().from(inboxMessage).all()).toHaveLength(1);
  });
  it('generates only from the explicit calendar mutation for the active upcoming year', () => {
    const save = fixture();
    expect(draftBoardView(save, 2027).status).toBe('WAITING_FOR_CLASS');
    expect(save.db.select().from(draftClass).all()).toHaveLength(0);
    expect(() => progressDraftClass(save, '2026-10-02')).toThrow();
    expect(progressDraftClass(save, '2026-10-01')?.created).toBe(true);
    expect(progressDraftClass(save, '2026-10-01')?.created).toBe(false);
  });
  it('never blocks the calendar: outside the season window or on a damaged class it leaves state untouched', () => {
    const late = fixture();
    late.db.update(saveMeta).set({ currentDate: '2027-07-05' }).run();
    expect(progressDraftClass(late, '2027-07-05')).toBeNull();
    expect(snapshot(late).every(rows => rows.length === 0)).toBe(true);
    const damaged = fixture(); ensureDraftClass(damaged, 2027);
    damaged.db.delete(prospectHidden).where(eq(prospectHidden.prospectId, damaged.db.select().from(prospectHidden).get()!.prospectId)).run();
    const before = snapshot(damaged);
    expect(progressDraftClass(damaged, '2026-10-01')).toBeNull();
    expect(snapshot(damaged)).toEqual(before);
    const small = fixture(); ensureDraftClass(small, 2027, 20);
    expect(progressDraftClass(small, '2026-10-01')).toEqual({ year: 2027, created: false, prospectCount: 20 });
  });
  it('registers the board in the application without startup/GET generation; advance publishes once', async () => {
    const save = fixture();
    // Existing schedule avoids initial catch-up; this is disposable fixture data.
    save.db.insert(team).values({ id: 'BOS', abbrev: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
    save.db.insert(game).values({ id: 'scheduled', season: 2026, seasonType: 'REGULAR_SEASON', date: '2026-12-01', homeTeamId: 'BOS', awayTeamId: 'BOS', neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
    const app = buildApp(save);
    try {
      expect((await app.inject('/api/draft')).json().status).toBe('WAITING_FOR_CLASS');
      expect(save.db.select().from(draftClass).all()).toHaveLength(0);
      advance(save, 'day');
      expect((await app.inject('/api/draft')).json().prospects).toHaveLength(80);
      advance(save, 'day');
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'draft-class-2027')).all()).toHaveLength(1);
    } finally { await app.close(); }
  });
  it('public estimates are persisted independently of hidden changes and withdrawn prospects are excluded', () => {
    const save = fixture(); ensureDraftClass(save, 2027);
    const before = draftBoardView(save, 2027);
    save.db.update(prospectHidden).set({ potentialPeak: 99, trueRatings: { speed: 100 } }).run();
    expect(draftBoardView(save, 2027)).toEqual(before);
    save.db.update(prospect).set({ withdrawn: true }).where(eq(prospect.personId, before.prospects[0]!.id)).run();
    expect(draftBoardView(save, 2027).prospects).toHaveLength(79);
  });
  it('blocks readiness for absent classes, missing picks and unresolved live picks; ignores extinguished picks', () => {
    const save = fixture(); expect(draftReadiness(save, 2027).complete).toBe(false);
    ensureDraftClass(save, 2027); expect(draftReadiness(save, 2027).complete).toBe(false);
    save.db.insert(team).values({ id: 'BOS', abbrev: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST', division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
    for (const id of ['live', 'gone']) save.db.insert(draftPick).values({ id, draftYear: 2027, round: 1, originalOwnerId: 'BOS', currentOwnerId: 'BOS', frozenPermanent: false, penaltyMoveToEnd: false, extinguished: id === 'gone' }).run();
    expect(draftReadiness(save, 2027)).toEqual({ year: 2027, complete: false, unresolvedPickIds: ['live'] });
    expect(draftReadiness(save, 2028).unresolvedPickIds).toEqual([]);
  });
  it('GET is read-only, validates year and allowlists public fields even if stored board components contain secrets', async () => {
    const save = fixture(); const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const changes = save.sqlite.prepare('SELECT total_changes() AS n').get();
      const waiting = await app.inject('/api/draft?year=2027');
      expect(waiting.statusCode).toBe(200); expect(waiting.json().status).toBe('WAITING_FOR_CLASS');
      expect(save.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
      ensureDraftClass(save, 2027);
      const board = save.db.select().from(bigBoard).get()!;
      board.entries[0]!.valueComponents = { potentialPeak: 99, trueRatings: 20 };
      save.db.update(bigBoard).set({ entries: board.entries }).run();
      const before = snapshot(save);
      const response = await app.inject('/api/draft?year=2027');
      expect(response.statusCode).toBe(200); expect(response.json().prospects).toHaveLength(80);
      expect(Object.keys(response.json().prospects[0]).sort()).toEqual(['id', 'name', 'age', 'position', 'pathway', 'estimatedOverall', 'estimatedRangeLow', 'estimatedRangeHigh', 'rank', 'generated'].sort());
      for (const key of ['trueRatings', 'potentialPeak', 'potentialPercentile', 'developmentVariance', 'injuryProneness', 'seed', 'valueComponents']) expect(response.body).not.toContain(`"${key}"`);
      expect(snapshot(save)).toEqual(before);
      expect((await app.inject('/api/draft?year=2027.5')).statusCode).toBe(400);
      expect((await app.inject('/api/draft?year=')).statusCode).toBe(400);
      expect((await app.inject('/api/draft')).json().year).toBe(2027);
      expect((await app.inject({ method: 'POST', url: '/api/draft', payload: {} })).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});



describe('generational prospects', () => {
  it('produces a 95+ peak about once per 3-5 classes and keeps ordinary ceilings below it', () => {
    const classes = 120;
    let with95 = 0, ordinary95 = 0, total90 = 0;
    for (let seed = 1; seed <= classes; seed++) {
      const meta = generateClassMeta(seed, 2030);
      const peaks = Array.from({ length: 80 }, (_, i) => generateProspect(seed, 2030, i, meta).hidden.potentialPeak);
      if (peaks.some(p => p >= 95)) with95++;
      ordinary95 += peaks.filter(p => p >= 95).length > 1 ? 1 : 0;
      total90 += peaks.filter(p => p >= 90).length;
    }
    expect(with95 / classes).toBeGreaterThan(0.2);
    expect(with95 / classes).toBeLessThan(0.5);
    expect(ordinary95).toBe(0);
    expect(total90 / classes).toBeLessThan(5);
  });
});
