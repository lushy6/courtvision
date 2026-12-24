import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays } from '@nba/core';
import { openSaveDb, prospectHidden, saveMeta, scoutingObservation, season } from '@nba/schema';
import { afterEach, expect, it, vi } from 'vitest';
import { changes, cleanup, fixture, lastTempDir, tempPath, track } from '../testFixture.js';
import { ensureDraftClass } from '../service.js';
import { progressScouting } from './scheduler.js';

afterEach(() => { vi.restoreAllMocks(); cleanup(); });
const date = '2027-06-20';
const observations = (save: ReturnType<typeof fixture>) => save.db.select().from(scoutingObservation).all();

it('runs once per epoch week and year, with metadata-only repeat and non-due calls', () => {
  const save = fixture();
  const first = progressScouting(save, date);
  expect(first).toMatchObject({ status: 'COMPLETED', cadence: 'UTC_EPOCH_WEEK_V1', year: 2027 });
  expect(first.result!.observations).toBeGreaterThan(0);
  const before = changes(save); const queries = vi.spyOn(save.sqlite, 'prepare');
  expect(progressScouting(save, date).status).toBe('ALREADY_RUN');
  save.db.update(saveMeta).set({ currentDate: addDays(date, 1) }).run();
  const afterDate = changes(save);
  expect(progressScouting(save, addDays(date, 1))).toMatchObject({ status: 'SKIPPED', reason: 'NOT_DUE', passId: first.passId });
  expect(changes(save)).toBe(afterDate);
  expect(queries.mock.calls.flat().join(' ')).not.toMatch(/\b(prospect|prospect_hidden|scouting_observation|scout_assignment|staff|team)\b/);
  queries.mockRestore();
  expect(afterDate).toBe(before + 1);
  save.db.update(saveMeta).set({ currentDate: addDays(date, 7) }).run();
  const next = progressScouting(save, addDays(date, 7));
  expect(next.status).toBe('COMPLETED'); expect(next.passId).not.toBe(first.passId);
  expect(next.result!.observations).toBeGreaterThan(0);
});

it('skips missing authority, closed phases and incomplete classes without consuming a marker, rejects stale dates', () => {
  const save = fixture();
  const before = changes(save);
  expect(() => progressScouting(save, '2027-06-19')).toThrow(/stale/i);
  expect(changes(save)).toBe(before);
  save.db.update(saveMeta).set({ userTeamId: null }).run();
  expect(progressScouting(save, date)).toMatchObject({ status: 'SKIPPED', reason: 'NO_USER_TEAM' });
  save.db.update(saveMeta).set({ userTeamId: 'T29' }).run();
  save.db.update(season).set({ phase: 'OFFSEASON_LATE' }).run();
  expect(progressScouting(save, date).status).toBe('SKIPPED');
  save.db.update(season).set({ phase: 'DRAFT' }).run();
  save.db.delete(prospectHidden).run();
  const noWrites = changes(save);
  expect(progressScouting(save, date)).toMatchObject({ status: 'SKIPPED' });
  expect(changes(save)).toBe(noWrites);
  expect(save.db.select().from(saveMeta).get()!.settings.scouting).toBeUndefined();
});

it('rolls back observations with marker failures and with an outer calendar transaction', () => {
  const save = fixture(); const settings = save.db.select().from(saveMeta).get()!.settings;
  save.sqlite.exec("CREATE TRIGGER reject_marker BEFORE UPDATE ON save_meta BEGIN SELECT RAISE(ABORT, 'marker failure'); END");
  expect(() => progressScouting(save, date)).toThrow('marker failure');
  expect(observations(save)).toEqual([]);
  expect(save.db.select().from(saveMeta).get()!.settings).toEqual(settings);
  save.sqlite.exec('DROP TRIGGER reject_marker');
  expect(() => save.sqlite.transaction(() => { progressScouting(save, date); throw new Error('calendar failure'); }).immediate()).toThrow('calendar failure');
  expect(observations(save)).toEqual([]);
  expect(save.db.select().from(saveMeta).get()!.settings).toEqual(settings);
  expect(progressScouting(save, date).status).toBe('COMPLETED');
});

it('preserves namespaces and reopens/restores with deterministic pass identity and evidence', () => {
  const path = tempPath(); const save = fixture({ path });
  const settings = save.db.select().from(saveMeta).get()!.settings;
  save.db.update(saveMeta).set({ settings: { ...settings, scouting: { unrelated: { keep: true } } } }).run();
  save.close(); const backup = join(lastTempDir(), 'before-scheduled-pass.sqlite'); copyFileSync(path, backup);
  const live = track(openSaveDb(path)); const expected = progressScouting(live, date); const evidence = observations(live);
  live.close(); const reopened = track(openSaveDb(path));
  expect(progressScouting(reopened, date).status).toBe('ALREADY_RUN'); expect(observations(reopened)).toEqual(evidence);
  const restored = track(openSaveDb(backup)); expect(progressScouting(restored, date)).toEqual(expected);
  expect(observations(restored)).toEqual(evidence);
  expect(restored.db.select().from(saveMeta).get()!.settings).toMatchObject({ ...settings, scouting: { unrelated: { keep: true } } });
  expect(restored.sqlite.pragma('foreign_key_check')).toEqual([]);
});

it('does not collide with another draft year in the same epoch week', () => {
  const save = fixture(); const first = progressScouting(save, date);
  save.db.insert(season).values({ season: 2027, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  expect(progressScouting(save, date)).toMatchObject({ status: 'SKIPPED', year: 2028 });
  ensureDraftClass(save, 2028);
  const next = progressScouting(save, date);
  expect(next).toMatchObject({ status: 'COMPLETED', year: 2028 }); expect(next.passId).not.toBe(first.passId);
});

it('maps a held writer to BUSY and leaves no marker or evidence', () => {
  const path = tempPath(); const save = fixture({ path }); const other = track(openSaveDb(path));
  other.sqlite.pragma('busy_timeout = 1'); save.sqlite.exec('BEGIN IMMEDIATE');
  try { expect(() => progressScouting(other, date)).toThrowError(expect.objectContaining({ statusCode: 503, code: 'BUSY' })); }
  finally { save.sqlite.exec('ROLLBACK'); }
  expect(observations(other)).toEqual([]); expect(other.db.select().from(saveMeta).get()!.settings.scouting).toBeUndefined();
});
