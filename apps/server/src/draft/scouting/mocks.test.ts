import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { openSaveDb, prospectHidden, saveMeta, scoutingObservation } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDraftRoutes } from '../routes.js';
import { selectProspect, simulateDraft } from '../select.js';
import { draftRoomView } from '../room.js';
import { changes, cleanup, fixture, lastTempDir, tempPath, track, USER } from '../testFixture.js';
import { saveUserBoard, userBoardView } from './boards.js';
import { mockDraftView } from './mocks.js';
import { runScoutingPass, teamBoard } from './service.js';

afterEach(cleanup);
describe('honest scouting mock drafts', () => {
  it('is read-only and forecasts from each picking team own information, with unique prospects', () => {
    const save = fixture({ secondRound: 'published' }); runScoutingPass(save);
    const before = changes(save); const view = mockDraftView(save);
    expect(changes(save)).toBe(before); expect(view.picks).toHaveLength(60);
    const available = new Set(teamBoard(save, 'T00', 2027).map((e) => e.prospect.id));
    for (const p of view.picks) {
      expect(p.status).toBe('FORECAST');
      const own = teamBoard(save, p.teamId!, 2027).find((e) => available.has(e.prospect.id))!;
      expect(p.prospectId).toBe(own.prospect.id); available.delete(p.prospectId!);
    }
    expect(new Set(view.picks.map((p) => p.prospectId)).size).toBe(60);
    expect(view.notice).toMatch(/forecast/i);
  });

  it('uses user preferences only for user picks and never takes another teams evidence or hidden truth', () => {
    const save = fixture({ secondRound: 'published' }); const before = mockDraftView(save);
    save.db.insert(scoutingObservation).values({ id: 'user-private', teamId: USER, type: 'WORKOUT', date: '2027-06-19',
      subjectId: before.picks[0]!.prospectId!, evidenceWeight: 100, readings: { POTENTIAL: 99, IQ: 99 } }).run();
    expect(mockDraftView(save).picks[0]).toEqual(before.picks[0]);
    const observed = mockDraftView(save);
    save.db.update(prospectHidden).set({ potentialPeak: 25, trueRatings: {} }).run();
    expect(mockDraftView(save)).toEqual(observed);
    const board = userBoardView(save); const ids = board.entries.map((e) => e.prospectId).reverse();
    saveUserBoard(save, { teamId: USER, year: board.year, expectedState: board.expectedState, prospectIds: ids });
    const after = mockDraftView(save); expect(after.picks[0]).toEqual(before.picks[0]);
    expect(after.picks[2]!.prospectId).toBe(ids[0]); expect(after.picks[2]!.information).toBe('USER_PREFERENCES');
    expect(JSON.stringify(after)).not.toMatch(/trueRatings|potentialPeak|readings|evidenceWeight|valueComponents|biases/);
  });

  it('labels unresolved rights/order honestly and preserves actual made selections', () => {
    const blocked = fixture({ pending: [1] }); const view = mockDraftView(blocked);
    expect(view.picks[0]).toMatchObject({ status: 'UNRESOLVED', teamId: null, provisionalTeamId: 'T00', prospectId: null });
    expect(view.picks[0]!.reason).toMatch(/pending/i);
    expect(view.picks[1]!.conditional).toBe(true);
    expect(view.picks.filter((p) => p.round === 2).every((p) => p.status === 'UNRESOLVED' && p.overall === null)).toBe(true);
    const save = fixture(); simulateDraft(save, 'to-user'); const room = draftRoomView(save);
    const selection = selectProspect(save, { pickId: room.onClock!.pickId, prospectId: room.available[0]!.id });
    const forecast = mockDraftView(save).picks;
    expect(forecast[2]).toMatchObject({ status: 'MADE', prospectId: selection.playerId, information: 'COMMITTED_SELECTION' });
    const made = new Set(forecast.filter((p) => p.status === 'MADE').map((p) => p.prospectId));
    expect(forecast.filter((p) => p.status === 'FORECAST').every((p) => !made.has(p.prospectId))).toBe(true);
  });

  it('reopens/restores without rerolls and exposes only public forecast fields through GET', async () => {
    const path = tempPath(); const save = fixture({ path }); runScoutingPass(save); const expected = mockDraftView(save); save.close();
    const backup = join(lastTempDir(), 'mock-backup.sqlite'); copyFileSync(path, backup);
    for (const file of [path, backup]) {
      const reopened = track(openSaveDb(file)); expect(mockDraftView(reopened)).toEqual(expected);
      const app = Fastify(); registerDraftRoutes(app, reopened);
      try {
        const before = changes(reopened); const response = await app.inject('/api/scouting/mock?teamId=T00');
        expect(response.statusCode).toBe(200); expect(response.json()).toEqual(expected); expect(changes(reopened)).toBe(before);
      } finally { await app.close(); }
    }
  });
});
