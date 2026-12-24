import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { bigBoard, openSaveDb, prospectHidden, saveMeta, season } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDraftRoutes } from '../routes.js';
import { changes, cleanup, expectAction, fixture, lastTempDir, tempPath, track, USER } from '../testFixture.js';
import { saveUserBoard, userBoardView } from './boards.js';

afterEach(cleanup);
const inputFor = (save: ReturnType<typeof fixture>) => {
  const v = userBoardView(save);
  return { teamId: USER, year: v.year, expectedState: v.expectedState, prospectIds: v.entries.map((p) => p.prospectId).reverse() };
};

describe('editable user scouting boards', () => {
  it('reads without writes, saves an explicit ranking and leaves media/other teams/settings unchanged', () => {
    const save = fixture(); const before = changes(save); const initial = userBoardView(save);
    expect(initial.source).toBe('ESTIMATES'); expect(changes(save)).toBe(before);
    const media = save.db.select().from(bigBoard).all(); const settings = save.db.select().from(saveMeta).get()!.settings;
    const input = inputFor(save); saveUserBoard(save, input);
    expect(userBoardView(save).entries.map((e) => e.prospectId)).toEqual(input.prospectIds);
    expect(userBoardView(save).source).toBe('USER');
    expect(save.db.select().from(bigBoard).all().filter((b) => b.teamId !== USER)).toEqual(media);
    expect(save.db.select().from(saveMeta).get()!.settings).toEqual(settings);
    expect(save.sqlite.prepare("SELECT count(*) AS n FROM inbox_message WHERE id LIKE 'user-board-%'").get()).toEqual({ n: 1 });
  });

  it('rejects foreign, stale, wrong-year, duplicate and unavailable edits without writes', () => {
    const save = fixture(); const input = inputFor(save);
    for (const bad of [{ ...input, teamId: 'T00' }, { ...input, year: 2028 }, { ...input, expectedState: 'old' },
      { ...input, prospectIds: [input.prospectIds[0]!, input.prospectIds[0]!] }, { ...input, prospectIds: ['missing'] }]) {
      const before = changes(save); expect(() => saveUserBoard(save, bad)).toThrow(); expect(changes(save)).toBe(before);
    }
    saveUserBoard(save, input); const before = changes(save);
    expectAction(() => saveUserBoard(save, input), 409, 'BOARD_CONFLICT'); expect(changes(save)).toBe(before);
    save.db.update(season).set({ phase: 'PRE_FREE_AGENCY' }).run();
    expectAction(() => saveUserBoard(save, inputFor(save)), 409, 'SCOUTING_NOT_OPEN');
  });

  it('rejects a date change and keeps a valid unchanged order idempotent', () => {
    const save = fixture(); const input = inputFor(save);
    save.db.update(saveMeta).set({ currentDate: '2027-06-21' }).run();
    expectAction(() => saveUserBoard(save, input), 409, 'BOARD_CONFLICT');
    const v = userBoardView(save); const before = changes(save);
    saveUserBoard(save, { teamId: USER, year: v.year, expectedState: v.expectedState, prospectIds: v.entries.map((e) => e.prospectId) });
    expect(changes(save)).toBe(before);
  });

  it('rolls back ranking and inbox together; restores/replays exact snapshots and filters hidden truth', () => {
    const path = tempPath(); const save = fixture({ path }); const input = inputFor(save); save.close();
    const backup = join(lastTempDir(), 'board-backup.sqlite'); copyFileSync(path, backup);
    const live = track(openSaveDb(path));
    live.sqlite.exec("CREATE TRIGGER reject_board_inbox BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'board inbox failure'); END");
    const before = userBoardView(live);
    expect(() => saveUserBoard(live, input)).toThrow('board inbox failure'); expect(userBoardView(live)).toEqual(before);
    live.sqlite.exec('DROP TRIGGER reject_board_inbox'); saveUserBoard(live, input); const expected = userBoardView(live); live.close();
    const reopened = track(openSaveDb(path)); expect(userBoardView(reopened)).toEqual(expected);
    const restored = track(openSaveDb(backup)); saveUserBoard(restored, input); expect(userBoardView(restored)).toEqual(expected);
    restored.db.update(prospectHidden).set({ potentialPeak: 99, trueRatings: {} }).run(); expect(userBoardView(restored)).toEqual(expected);
    expect(JSON.stringify(expected)).not.toMatch(/trueRatings|potentialPeak|readings|valueComponents|biases/);
    expect(restored.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('validates route input and never permits a foreign board read/write', async () => {
    const save = fixture(); const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const before = changes(save); const response = await app.inject('/api/scouting/board?teamId=T00');
      expect(response.statusCode).toBe(200); expect(response.json().teamId).toBe(USER); expect(changes(save)).toBe(before);
      expect((await app.inject({ method: 'POST', url: '/api/scouting/board', payload: {} })).statusCode).toBe(400);
      const bad = await app.inject({ method: 'POST', url: '/api/scouting/board', payload: { ...inputFor(save), teamId: 'T00' } });
      expect(bad.statusCode).toBe(403);
      const ok = await app.inject({ method: 'POST', url: '/api/scouting/board', payload: inputFor(save) });
      expect(ok.statusCode).toBe(200); expect(ok.body).not.toMatch(/trueRatings|potentialPeak|valueComponents/);
    } finally { await app.close(); }
  });
});
