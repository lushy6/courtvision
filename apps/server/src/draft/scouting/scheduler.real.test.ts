import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { addDays } from '@nba/core';
import type { LeagueFile } from '@nba/league-import';
import { saveMeta } from '@nba/schema';
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../../paths.js';
import { createSaveFromLeague } from '../../save/newSave.js';
import { ensureDraftClass } from '../service.js';
import { changes, cleanup, track } from '../testFixture.js';
import { progressScouting } from './scheduler.js';
import { assignScout, scoutingView } from './service.js';

afterEach(cleanup);

it('measures bounded real-dataset passes, metadata no-ops and actual observation growth', () => {
  const bytes = readFileSync(DEFAULT_LEAGUE);
  const save = track(createSaveFromLeague(':memory:', JSON.parse(bytes.toString()) as LeagueFile,
    { name: 'Disposable F2 scheduler measurement', saveSeed: 20261102, userTeamId: 'BOS' }));
  ensureDraftClass(save, 2027);
  const date = save.db.select().from(saveMeta).get()!.currentDate;
  const start = performance.now(); const due = progressScouting(save, date); const dueMs = performance.now() - start;
  expect(due.status).toBe('COMPLETED'); expect(due.result!.departmentsCreated).toBe(30);
  const before = changes(save); const repeatStart = performance.now();
  for (let i = 0; i < 100; i++) expect(progressScouting(save, date).status).toBe('ALREADY_RUN');
  const repeat100Ms = performance.now() - repeatStart; expect(changes(save)).toBe(before);
  assignScout(save, { scoutId: scoutingView(save).scouts[0]!.id, targetType: 'EVENT', targetId: 'PATHWAY-2027-NCAA' });
  const growth = [];
  for (const offset of [7, 14, 21]) {
    const nextDate = addDays(date, offset); save.db.update(saveMeta).set({ currentDate: nextDate }).run();
    const next = progressScouting(save, nextDate); expect(next.status).toBe('COMPLETED');
    expect(next.result!.userObservations).toBe(6); growth.push(next.result!.observations);
  }
  // A no-op on a later date in the same bucket must neither scan the league nor write.
  save.db.update(saveMeta).set({ currentDate: addDays(date, 22) }).run();
  const noWrites = changes(save); const nonDueStart = performance.now();
  expect(progressScouting(save, addDays(date, 22))).toMatchObject({ status: 'SKIPPED', reason: 'NOT_DUE' });
  const nonDueMs = performance.now() - nonDueStart; expect(changes(save)).toBe(noWrites);
  expect(dueMs).toBeLessThan(10_000); expect(repeat100Ms).toBeLessThan(1500);
  expect(save.sqlite.pragma('foreign_key_check')).toEqual([]);
  console.info('F2_SCHEDULER_MEASUREMENT', JSON.stringify({ datasetSha256: createHash('sha256').update(bytes).digest('hex'),
    date, dueMs, dueObservations: due.result!.observations, repeat100Ms, nonDueMs, weeklyGrowth: growth,
    totalObservations: save.sqlite.prepare('SELECT count(*) n FROM scouting_observation').get() }));
}, 20_000);
