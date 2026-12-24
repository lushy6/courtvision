import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import {
  draftPick, inboxMessage, openSaveDb, person, player, playerAttributes, saveMeta, transactionLedger, type SaveHandle,
} from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftReadiness } from './service.js';
import { draftBoardView } from './views.js';
import { draftRoomView } from './room.js';
import { selectProspect, simulateDraft } from './select.js';
import { registerDraftRoutes } from './routes.js';
import { changes, cleanup, expectAction, fixture, lastTempDir, openDraft, runDraft, teamId, tempPath, track, USER } from './testFixture.js';

afterEach(cleanup);
function state(save: SaveHandle) {
  return [save.db.select().from(draftPick).orderBy(asc(draftPick.id)).all(), save.db.select().from(person).orderBy(asc(person.id)).all(),
    save.db.select().from(player).all(), save.db.select().from(playerAttributes).all(), save.db.select().from(transactionLedger).all(),
    save.db.select().from(inboxMessage).orderBy(asc(inboxMessage.id)).all(), save.db.select().from(saveMeta).get()];
}
const selections = (save: SaveHandle) => save.db.select({ id: draftPick.id, playerId: draftPick.resolvedPlayerId }).from(draftPick)
  .orderBy(asc(draftPick.id)).all().filter((p) => p.playerId);

describe('draft room and selections', () => {
  it('automates both rounds and the managed team’s picks only when explicitly requested', async () => {
    const save = fixture({ secondRound: 'published' }), app = Fastify();
    registerDraftRoutes(app, save);
    try {
      expect(simulateDraft(save, 'to-user')).toMatchObject({ made: 2, stoppedReason: 'USER_ON_CLOCK' });
      const result = await app.inject({ method: 'POST', url: '/api/draft/simulate', payload: { mode: 'automate' } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ made: 58, stoppedReason: 'COMPLETE', room: { status: 'COMPLETE' } });
      expect(draftRoomView(save).picks.filter(p => p.isUser && p.status === 'MADE')).toHaveLength(3);
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'draft-sim-2027-r1-T02')).get()?.body).toContain('Your selections');
      expect(draftReadiness(save, 2027).pendingRookieContracts).toBe(30);
    } finally { await app.close(); }
  });

  it('automation stops at an unpublished round', () => {
    const save = fixture({ secondRound: 'unpublished' });
    expect(simulateDraft(save, 'automate')).toMatchObject({
      made: 30, stoppedReason: 'BLOCKED', reason: expect.stringContaining('Round 2 order has not been published'),
    });
  });

  it('stays closed until the season is complete and the lottery is stored; reads never write', () => {
    const save = fixture({ open: false });
    const before = changes(save);
    const closed = draftRoomView(save);
    expect(closed.status).toBe('NOT_OPEN');
    expect(closed.reason).toMatch(/Finals/);
    expectAction(() => simulateDraft(save, 'to-user'), 409, 'DRAFT_NOT_OPEN');
    expect(changes(save)).toBe(before);
    openDraft(save);
    const open = draftRoomView(save);
    expect(open).toMatchObject({ year: 2027, status: 'OPEN', userTeamId: USER });
    expect(open.onClock).toMatchObject({ pickId: 'r1-T00', round: 1, number: 1, overall: 1, teamId: 'T00', isUser: false });
    expect(open.available).toHaveLength(80);
    expect(open.picks[2]).toMatchObject({ pickId: 'r1-T02', teamId: USER, originalTeamId: 'T02', status: 'UPCOMING' });
    const body = JSON.stringify(open);
    for (const key of ['trueRatings', 'potentialPeak', 'potentialPercentile', 'developmentVariance', 'injuryProneness', 'valueComponents']) expect(body).not.toContain(`"${key}"`);
  });

  it('simulates AI picks deterministically and stops when the user is on the clock', () => {
    const a = fixture(); const b = fixture();
    const result = simulateDraft(a, 'to-user');
    expect(result).toMatchObject({ made: 2, stoppedReason: 'USER_ON_CLOCK' });
    simulateDraft(b, 'to-user');
    expect(selections(a)).toEqual(selections(b));
    const room = draftRoomView(a);
    expect(room.onClock).toMatchObject({ pickId: 'r1-T02', isUser: true, overall: 3 });
    expect(room.available).toHaveLength(78);
    const first = a.db.select().from(player).where(eq(player.draftPick, 1)).get()!;
    expect(first).toMatchObject({ draftYear: 2027, draftRound: 1, draftTeamId: 'T00', yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY' });
    expect(a.db.select().from(person).where(eq(person.id, first.personId)).get()!.kind).toBe('PLAYER');
    const attrs = a.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, first.personId)).all();
    expect(attrs.map((r) => r.attrKey).sort()).toEqual([...ATTRIBUTE_KEYS].sort());
    for (const r of attrs) expect(r.potential).toBeGreaterThanOrEqual(r.current);
    expect(a.db.select().from(transactionLedger).all().map((l) => [l.type, l.pickIds, l.salaryDelta])).toEqual([
      ['DRAFT_PICK', ['r1-T00'], 0], ['DRAFT_PICK', ['r1-T01'], 0]]);
    expect(a.db.select().from(inboxMessage).where(eq(inboxMessage.category, 'LEAGUE')).all()).toHaveLength(1);
    // The user's pick is never auto-selected, even by a round simulation.
    expect(simulateDraft(a, 'round')).toMatchObject({ made: 0, stoppedReason: 'USER_ON_CLOCK' });
  });

  it('commits a user selection atomically and rejects double, foreign, out-of-turn and taken-player submissions', () => {
    const save = fixture();
    const top = draftRoomView(save).available[0]!;
    expectAction(() => selectProspect(save, { pickId: 'r1-T02', prospectId: top.id }), 409, 'NOT_ON_CLOCK');
    expectAction(() => selectProspect(save, { pickId: 'r1-T00', prospectId: top.id }), 403, 'NOT_USER_PICK');
    simulateDraft(save, 'to-user');
    const taken = save.db.select().from(draftPick).where(eq(draftPick.id, 'r1-T00')).get()!.resolvedPlayerId!;
    expectAction(() => selectProspect(save, { pickId: 'r1-T02', prospectId: taken }), 409, 'PROSPECT_UNAVAILABLE');
    expectAction(() => selectProspect(save, { pickId: 'r1-T02', prospectId: 'nobody' }), 404, 'UNKNOWN_PROSPECT');
    const choice = draftRoomView(save).available[3]!;
    const made = selectProspect(save, { pickId: 'r1-T02', prospectId: choice.id });
    expect(made).toMatchObject({ pickId: 'r1-T02', playerId: choice.id, teamId: USER, round: 1, number: 3, overall: 3 });
    expect(save.db.select().from(player).where(eq(player.personId, choice.id)).get()).toMatchObject({ draftTeamId: USER, draftPick: 3, draftRound: 1 });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'draft-pick-r1-T02')).get()?.subject).toContain(choice.name);
    const after = state(save);
    expectAction(() => selectProspect(save, { pickId: 'r1-T02', prospectId: choice.id }), 409, 'NOT_ON_CLOCK');
    expectAction(() => selectProspect(save, { pickId: 'r1-T02', prospectId: draftRoomView(save).available[0]!.id }), 409, 'NOT_ON_CLOCK');
    expect(state(save)).toEqual(after);
    expect((save.db.select().from(saveMeta).get()!.settings as Record<string, unknown>).unrelated).toEqual({ keep: true });
    // Drafted prospects keep their class rows: the public board is still intact.
    expect(draftBoardView(save, 2027).status).toBe('READY');
    expect(draftRoomView(save).available.map((p) => p.id)).not.toContain(choice.id);
  });

  it('automatically settles a saved pending pick when the draft room prepares its controls', async () => {
    const save = fixture({ pending: [1] }), app = Fastify();
    registerDraftRoutes(app, save);
    try {
      expect(draftRoomView(save)).toMatchObject({ status: 'BLOCKED', onClock: { pickId: 'r1-T00' } });
      const prepared = await app.inject({ method: 'POST', url: '/api/draft/trade-offers/prepare' });
      expect(prepared.statusCode).toBe(200);
      expect(prepared.json()).toMatchObject({ status: 'OPEN', onClock: { pickId: 'r1-T00' } });
      const advance = await app.inject({ method: 'POST', url: '/api/draft/simulate', payload: { mode: 'to-user', limit: 1 } });
      expect(advance.json()).toMatchObject({ made: 1, room: { onClock: { pickId: 'r1-T01' } } });
      expect(selections(save)).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('finishes round one, then blocks an unpublished second round instead of guessing its order', () => {
    const save = fixture({ secondRound: 'unpublished' });
    runDraft(save);
    const room = draftRoomView(save);
    expect(room.status).toBe('BLOCKED');
    expect(room.reason).toMatch(/Round 2 order has not been published/);
    expect(room.picks.filter((p) => p.round === 2).every((p) => p.status === 'BLOCKED' && p.number === null)).toBe(true);
    expect(selections(save)).toHaveLength(30);
    const readiness = draftReadiness(save, 2027);
    expect(readiness.complete).toBe(false);
    // Unmade round-2 picks plus the unsigned first-round rights (C3).
    expect(readiness.unresolvedPickIds).toEqual([...Array.from({ length: 30 }, (_, i) => `r1-${teamId(i)}`), ...Array.from({ length: 30 }, (_, i) => `r2-${teamId(i)}`)]);
  });

  it('runs both published rounds to completion with distinct players and complete readiness', () => {
    const save = fixture({ secondRound: 'published' });
    runDraft(save);
    const room = draftRoomView(save);
    expect(room.status).toBe('COMPLETE');
    expect(room.onClock).toBeNull();
    const ids = selections(save).map((s) => s.playerId);
    expect(ids).toHaveLength(60); expect(new Set(ids).size).toBe(60);
    expect(save.db.select().from(player).all()).toHaveLength(60);
    expect(save.db.select().from(player).where(eq(player.draftPick, 60)).get()).toMatchObject({ draftRound: 2, draftTeamId: 'T29' });
    // C3: every pick is made, but first-round rights still need a signing or an explicit retain decision.
    expect(draftReadiness(save, 2027)).toEqual({ year: 2027, complete: false,
      unresolvedPickIds: Array.from({ length: 30 }, (_, i) => `r1-${teamId(i)}`).sort(), pendingRookieContracts: 30 });
    expectAction(() => simulateDraft(save, 'round'), 409, 'DRAFT_COMPLETE');
    expect(save.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('rolls back a selection and a whole simulated batch when a write fails', () => {
    const save = fixture();
    simulateDraft(save, 'to-user');
    save.sqlite.exec("CREATE TRIGGER reject_pick BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    const before = state(save);
    expect(() => selectProspect(save, { pickId: 'r1-T02', prospectId: draftRoomView(save).available[0]!.id })).toThrow('injected failure');
    expect(state(save)).toEqual(before);
    save.sqlite.exec('DROP TRIGGER reject_pick');
    selectProspect(save, { pickId: 'r1-T02', prospectId: draftRoomView(save).available[0]!.id });
    save.sqlite.exec(`CREATE TRIGGER reject_third BEFORE INSERT ON transaction_ledger WHEN (SELECT count(*) FROM transaction_ledger) >= 4
      BEGIN SELECT RAISE(ABORT, 'injected batch failure'); END`);
    const mid = state(save);
    expect(() => simulateDraft(save, 'to-user')).toThrow('injected batch failure');
    expect(state(save)).toEqual(mid);
  });

  it('reloads mid-round from disk and replays identically after restoring an earlier pick', () => {
    const path = tempPath(); const save = fixture({ path });
    simulateDraft(save, 'to-user');
    const selection = { pickId: 'r1-T02', prospectId: draftRoomView(save).available[1]!.id };
    selectProspect(save, selection);
    const room = draftRoomView(save); save.close();
    const backup = join(lastTempDir(), 'backup.sqlite'); copyFileSync(path, backup);
    const reopened = track(openSaveDb(path));
    expect(draftRoomView(reopened)).toEqual(room);
    const afterReopen = state(reopened);
    expectAction(() => selectProspect(reopened, selection), 409, 'NOT_ON_CLOCK');
    expect(state(reopened)).toEqual(afterReopen);
    simulateDraft(reopened, 'round');
    const continued = selections(reopened);
    const restored = track(openSaveDb(backup));
    expect(draftRoomView(restored)).toEqual(room);
    simulateDraft(restored, 'round');
    expect(selections(restored)).toEqual(continued);
    expect(state(restored)).toEqual(state(reopened));
  });

  it('serializes concurrent submissions: a held writer yields 503, a stale second submit yields 409', () => {
    const path = tempPath(); const a = fixture({ path });
    simulateDraft(a, 'to-user');
    const b = track(openSaveDb(path)); b.sqlite.pragma('busy_timeout = 0');
    const [x, y] = draftRoomView(b).available;
    a.sqlite.exec('BEGIN IMMEDIATE');
    expectAction(() => selectProspect(b, { pickId: 'r1-T02', prospectId: x!.id }), 503, 'BUSY');
    a.sqlite.exec('ROLLBACK');
    selectProspect(a, { pickId: 'r1-T02', prospectId: x!.id });
    expectAction(() => selectProspect(b, { pickId: 'r1-T02', prospectId: y!.id }), 409, 'NOT_ON_CLOCK');
    expect(b.db.select().from(draftPick).where(eq(draftPick.id, 'r1-T02')).get()!.resolvedPlayerId).toBe(x!.id);
  });

  it('exposes room, select and simulate routes with validation and structured errors', async () => {
    const path = tempPath(); const save = fixture({ path }); const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const room = await app.inject('/api/draft/room');
      expect(room.statusCode).toBe(200); expect(room.json().status).toBe('OPEN');
      expect((await app.inject({ method: 'POST', url: '/api/draft/select', payload: {} })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/draft/simulate', payload: { mode: 'all' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/draft/simulate', payload: { mode: 'round', limit: 0 } })).statusCode).toBe(400);
      const step = () => app.inject({ method: 'POST', url: '/api/draft/simulate', payload: { mode: 'to-user', limit: 1 } });
      const limited = await step();
      expect(limited.json()).toMatchObject({ made: 1, stoppedReason: 'LIMIT', room: { onClock: { overall: 2 } } });
      const sim = await step();
      expect(sim.json()).toMatchObject({ made: 1, stoppedReason: 'USER_ON_CLOCK', room: { onClock: { pickId: 'r1-T02' } } });
      expect((await step()).json()).toMatchObject({ made: 0, stoppedReason: 'USER_ON_CLOCK' });
      const pick = sim.json().room.available[0].id as string;
      const wrong = await app.inject({ method: 'POST', url: '/api/draft/select', payload: { pickId: 'r1-T05', prospectId: pick } });
      expect(wrong.statusCode).toBe(409);
      expect(wrong.json()).toMatchObject({ code: 'NOT_ON_CLOCK', onClockPickId: 'r1-T02' });
      const other = track(openSaveDb(path));
      other.sqlite.exec('BEGIN IMMEDIATE');
      save.sqlite.pragma('busy_timeout = 0');
      const busy = await app.inject({ method: 'POST', url: '/api/draft/select', payload: { pickId: 'r1-T02', prospectId: pick } });
      expect(busy.statusCode).toBe(503); expect(busy.json().code).toBe('BUSY');
      other.sqlite.exec('ROLLBACK');
      const ok = await app.inject({ method: 'POST', url: '/api/draft/select', payload: { pickId: 'r1-T02', prospectId: pick } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ selection: { pickId: 'r1-T02', playerId: pick }, room: { onClock: { overall: 4 } } });
      expect(ok.body).not.toContain('"trueRatings"');
    } finally { await app.close(); }
  });
});
