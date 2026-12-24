import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { draftPick, openSaveDb, person, prospectHidden, saveMeta, scout, scoutAssignment, scoutingObservation, season, staff, type SaveHandle } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRoomView } from '../room.js';
import { registerDraftRoutes } from '../routes.js';
import { simulateDraft } from '../select.js';
import { changes, cleanup, expectAction, fixture, lastTempDir, teamId, tempPath, track, USER } from '../testFixture.js';
import { draftBoardView } from '../views.js';
import { assignScout, cancelAssignment, classProspects, combineEventId, runScoutingPass, scoutingView, teamBoard } from './service.js';

afterEach(cleanup);

const HIDDEN = ['trueRatings', 'potentialPeak', 'potentialPercentile', 'developmentVariance', 'developmentShape', 'injuryProneness',
  'valueComponents', 'readings', 'evidenceWeight', 'biases', 'magnitude', 'judgingPersonality', 'regionFamiliarity'];
function expectPublic(body: string) { for (const k of HIDDEN) expect(body, k).not.toContain(`"${k}"`); }

function scoutingState(save: SaveHandle) {
  return [save.db.select().from(person).orderBy(asc(person.id)).all(), save.db.select().from(staff).orderBy(asc(staff.id)).all(),
    save.db.select().from(scout).orderBy(asc(scout.staffId)).all(), save.db.select().from(scoutAssignment).orderBy(asc(scoutAssignment.id)).all(),
    save.db.select().from(scoutingObservation).orderBy(asc(scoutingObservation.id)).all(), save.db.select().from(saveMeta).get()];
}
const setDate = (save: SaveHandle, date: string) => save.db.update(saveMeta).set({ currentDate: date }).run();
const setFlag = (save: SaveHandle, on: boolean) => {
  const s = save.db.select().from(saveMeta).get()!.settings;
  save.db.update(saveMeta).set({ settings: { ...s, draft: { ...(s.draft as object), aiUsesTeamEvidence: on } } }).run();
};
const picks = (save: SaveHandle) => save.db.select({ id: draftPick.id, p: draftPick.resolvedPlayerId }).from(draftPick).orderBy(asc(draftPick.id)).all().filter((r) => r.p);

describe('scouting evidence service (F2)', () => {
  it('rejects scouting mutations after the draft and without user authority, without writes', () => {
    const save = fixture(); runScoutingPass(save);
    const scoutId = scoutingView(save).scouts[0]!.id;
    const assignment = assignScout(save, { scoutId, targetType: 'REGION', targetId: 'AFRICA' });
    for (const phase of ['PRE_FREE_AGENCY', 'MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE'] as const) {
      save.db.update(season).set({ phase }).run();
      const before = changes(save);
      expectAction(() => runScoutingPass(save), 409, 'SCOUTING_NOT_OPEN');
      expectAction(() => assignScout(save, { scoutId, targetType: 'REGION', targetId: 'ASIA' }), 409, 'SCOUTING_NOT_OPEN');
      expectAction(() => cancelAssignment(save, assignment), 409, 'SCOUTING_NOT_OPEN');
      expect(changes(save)).toBe(before);
    }
    save.db.update(season).set({ phase: 'DRAFT' }).run();
    save.db.update(saveMeta).set({ userTeamId: null }).run();
    const before = changes(save);
    expectAction(() => runScoutingPass(save), 403, 'NOT_USER_SCOUT');
    expect(changes(save)).toBe(before);
  });

  it('restores and replays observations exactly, and reads ignore changed hidden truth and foreign evidence', () => {
    const path = tempPath(); const save = fixture({ path }); runScoutingPass(save);
    assignScout(save, { scoutId: scoutingView(save).scouts[0]!.id, targetType: 'REGION', targetId: 'NCAA_EAST' });
    const prior = scoutingView(save); save.close();
    const backup = join(lastTempDir(), 'before-pass.sqlite'); copyFileSync(path, backup);
    const live = track(openSaveDb(path));
    setDate(live, '2027-06-21'); runScoutingPass(live);
    const expected = scoutingView(live); const state = scoutingState(live);
    const restored = track(openSaveDb(backup));
    expect(scoutingView(restored)).toEqual(prior);
    setDate(restored, '2027-06-21'); runScoutingPass(restored);
    expect(scoutingView(restored)).toEqual(expected);
    expect(scoutingState(restored)).toEqual(state);
    restored.db.update(prospectHidden).set({ potentialPeak: 99, trueRatings: {} }).run();
    restored.db.update(scoutingObservation).set({ readings: { POTENTIAL: 25 } }).where(eq(scoutingObservation.teamId, 'T00')).run();
    const before = changes(restored);
    expect(scoutingView(restored)).toEqual(expected);
    expect(changes(restored)).toBe(before);
    expect(restored.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('reads without writing: no department yet, the board is the media board with zero knowledge', () => {
    const save = fixture();
    const before = changes(save);
    const view = scoutingView(save);
    expect(changes(save)).toBe(before);
    expect(view).toMatchObject({ year: 2027, status: 'NO_DEPARTMENT', userTeamId: USER, scouts: [], assignments: [] });
    expect(view.board).toHaveLength(80);
    expect(view.board.map((b) => b.prospectId)).toEqual(draftBoardView(save, 2027).prospects.map((p) => p.id));
    expect(view.board.every((b) => b.knowledgePct === 0 && b.observations === 0 && b.teamRank === b.mediaRank)).toBe(true);
    expectPublic(JSON.stringify(view));
  });

  it('ignores observation types outside this evidence model on compatible existing saves', () => {
    const save = fixture();
    const before = scoutingView(save);
    save.db.insert(scoutingObservation).values({ id: 'legacy-interview', teamId: USER, subjectId: before.board[0]!.prospectId,
      type: 'INTERVIEW', date: '2027-06-19', evidenceWeight: 1, readings: { IQ: 80 } }).run();
    expect(scoutingView(save)).toEqual(before);
  });

  it('runs a deterministic, idempotent scouting day with seeded departments and per-team information sets', () => {
    const a = fixture(); const b = fixture();
    const result = runScoutingPass(a);
    expect(result).toMatchObject({ date: '2027-06-20', departmentsCreated: 30, userObservations: 0 });
    expect(result.assignmentsCreated).toBe(29 * 3);
    expect(result.observations).toBeGreaterThan(0);
    runScoutingPass(b);
    expect(scoutingState(a)).toEqual(scoutingState(b));
    // Same date: nothing new is recorded.
    const before = changes(a);
    expect(runScoutingPass(a)).toMatchObject({ departmentsCreated: 0, assignmentsCreated: 0, observations: 0 });
    expect(changes(a)).toBe(before);
    // Every AI team only sees its own observations; the user has none, so the user board is still the media board.
    expect(a.db.select().from(scoutingObservation).all().every((o) => o.teamId !== USER)).toBe(true);
    const view = scoutingView(a);
    expect(view.status).toBe('READY');
    expect(view.scouts).toHaveLength(3);
    expect(view.board.every((e) => e.observations === 0)).toBe(true);
    const t0 = teamBoard(a, 'T00', 2027).map((t) => t.prospect.id);
    const t1 = teamBoard(a, 'T01', 2027).map((t) => t.prospect.id);
    const media = classProspects(a, 2027).map((p) => p.id);
    expect(t0).not.toEqual(media);
    expect(t0).not.toEqual(t1);
  });

  it('turns user assignments into evidence that narrows ranges; estimates are identical after a reload', () => {
    const path = tempPath(); const save = fixture({ path });
    runScoutingPass(save);
    const [s1, s2] = scoutingView(save).scouts;
    const target = scoutingView(save).board[4]!;
    const before = target.composite.high - target.composite.low;
    assignScout(save, { scoutId: s1!.id, targetType: 'PROSPECT', targetId: target.prospectId });
    assignScout(save, { scoutId: s2!.id, targetType: 'REGION', targetId: target.region });
    for (const d of ['2027-06-21', '2027-06-22', '2027-06-23']) { setDate(save, d); runScoutingPass(save); }
    const view = scoutingView(save);
    const after = view.board.find((e) => e.prospectId === target.prospectId)!;
    expect(after.observations).toBeGreaterThanOrEqual(3);
    expect(after.knowledgePct).toBeGreaterThan(0);
    expect(after.composite.high - after.composite.low).toBeLessThan(before);
    expect(save.db.select().from(scoutingObservation).where(eq(scoutingObservation.teamId, USER)).all().map((o) => o.type))
      .toEqual(expect.arrayContaining(['WORKOUT', 'FILM']));
    expectPublic(JSON.stringify(view));
    save.close();
    const reopened = track(openSaveDb(path));
    expect(scoutingView(reopened)).toEqual(view);
  });

  it('covers the combine once for every available prospect and completes the assignment', () => {
    const save = fixture();
    runScoutingPass(save);
    const sc = scoutingView(save).scouts[0]!;
    const { assignmentId } = assignScout(save, { scoutId: sc.id, targetType: 'EVENT', targetId: combineEventId(2027) });
    setDate(save, '2027-06-21'); runScoutingPass(save);
    const mine = save.db.select().from(scoutingObservation).where(eq(scoutingObservation.teamId, USER)).all();
    expect(mine.filter((o) => o.type === 'COMBINE_MEASURE')).toHaveLength(80);
    expect(mine.filter((o) => o.type === 'COMBINE_DRILLS')).toHaveLength(80);
    expect(save.db.select().from(scoutAssignment).where(eq(scoutAssignment.id, assignmentId)).get()).toMatchObject({ status: 'COMPLETED', endDate: '2027-06-21' });
    expectAction(() => assignScout(save, { scoutId: sc.id, targetType: 'EVENT', targetId: combineEventId(2027) }), 409, 'SCOUT_BUSY');
  });

  it('validates assignments and cancellations with structured errors and no partial writes', () => {
    const save = fixture();
    runScoutingPass(save);
    const [sc] = scoutingView(save).scouts;
    const foreign = save.db.select().from(staff).where(eq(staff.teamId, 'T00')).get()!;
    const prospectId = scoutingView(save).board[0]!.prospectId;
    const before = scoutingState(save);
    expectAction(() => assignScout(save, { scoutId: foreign.id, targetType: 'REGION', targetId: 'AFRICA' }), 404, 'UNKNOWN_SCOUT');
    expectAction(() => assignScout(save, { scoutId: sc!.id, targetType: 'PROSPECT', targetId: 'nobody' }), 404, 'UNKNOWN_TARGET');
    expectAction(() => assignScout(save, { scoutId: sc!.id, targetType: 'REGION', targetId: 'MARS' }), 404, 'UNKNOWN_TARGET');
    expectAction(() => assignScout(save, { scoutId: sc!.id, targetType: 'EVENT', targetId: 'COMBINE-1999' }), 404, 'UNKNOWN_TARGET');
    expect(scoutingState(save)).toEqual(before);
    const first = assignScout(save, { scoutId: sc!.id, targetType: 'PROSPECT', targetId: prospectId });
    expectAction(() => assignScout(save, { scoutId: sc!.id, targetType: 'PROSPECT', targetId: prospectId }), 409, 'SCOUT_BUSY');
    assignScout(save, { scoutId: sc!.id, targetType: 'REGION', targetId: 'AFRICA' });
    expectAction(() => assignScout(save, { scoutId: sc!.id, targetType: 'REGION', targetId: 'ASIA' }), 409, 'SCOUT_BUSY');
    cancelAssignment(save, first);
    expectAction(() => cancelAssignment(save, first), 409, 'ASSIGNMENT_NOT_ACTIVE');
    const aiAssignment = save.db.select().from(scoutAssignment).where(eq(scoutAssignment.teamId, 'T00')).get()!;
    expectAction(() => cancelAssignment(save, { assignmentId: aiAssignment.id }), 403, 'NOT_USER_SCOUT');
    assignScout(save, { scoutId: sc!.id, targetType: 'REGION', targetId: 'ASIA' });
  });

  it('rolls back a whole scouting day on a failed write and maps a held writer to 503', () => {
    const path = tempPath(); const save = fixture({ path });
    save.sqlite.exec(`CREATE TRIGGER reject_obs BEFORE INSERT ON scouting_observation WHEN (SELECT count(*) FROM scouting_observation) >= 20
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    const before = scoutingState(save);
    expect(() => runScoutingPass(save)).toThrow('injected failure');
    expect(scoutingState(save)).toEqual(before);
    save.sqlite.exec('DROP TRIGGER reject_obs');
    const other = track(openSaveDb(path)); other.sqlite.pragma('busy_timeout = 0');
    save.sqlite.exec('BEGIN IMMEDIATE');
    expectAction(() => runScoutingPass(other), 503, 'BUSY');
    save.sqlite.exec('ROLLBACK');
    runScoutingPass(save);
    save.sqlite.exec("CREATE TRIGGER reject_asg BEFORE INSERT ON scout_assignment BEGIN SELECT RAISE(ABORT, 'injected assign failure'); END");
    const mid = scoutingState(save);
    expect(() => assignScout(save, { scoutId: scoutingView(save).scouts[0]!.id, targetType: 'REGION', targetId: 'ASIA' })).toThrow('injected assign failure');
    expect(scoutingState(save)).toEqual(mid);
  });

  it('rolls back evidence and assignment completion if its inbox result cannot commit', () => {
    const save = fixture(); runScoutingPass(save);
    assignScout(save, { scoutId: scoutingView(save).scouts[0]!.id, targetType: 'EVENT', targetId: combineEventId(2027) });
    setDate(save, '2027-06-21');
    const before = scoutingState(save);
    const inbox = save.sqlite.prepare('SELECT * FROM inbox_message ORDER BY id').all();
    save.sqlite.exec("CREATE TRIGGER reject_scouting_inbox BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'inbox failure'); END");
    expect(() => runScoutingPass(save)).toThrow('inbox failure');
    expect(scoutingState(save)).toEqual(before);
    expect(save.sqlite.prepare('SELECT * FROM inbox_message ORDER BY id').all()).toEqual(inbox);
    save.sqlite.exec('DROP TRIGGER reject_scouting_inbox');
    expect(runScoutingPass(save).userObservations).toBe(160);
  });

  it('keeps the C2 media behaviour by default and uses each team\'s own evidence behind the flag', () => {
    const plain = fixture(); const scouted = fixture();
    runScoutingPass(scouted);
    simulateDraft(plain, 'to-user'); simulateDraft(scouted, 'to-user');
    expect(picks(scouted)).toEqual(picks(plain)); // flag off: evidence is ignored

    const a = fixture(); const b = fixture(); const noEvidence = fixture(); const media = fixture();
    for (const s of [a, b]) { for (const d of ['2027-06-20', '2027-06-21', '2027-06-22']) { setDate(s, d); runScoutingPass(s); } setFlag(s, true); }
    setFlag(noEvidence, true);
    for (const s of [a, b, noEvidence, media]) simulateDraft(s, 'round', 2);
    expect(picks(a)).toEqual(picks(b)); // deterministic
    expect(picks(noEvidence)).toEqual(picks(media)); // flag on without evidence = media fallback
    const full = (s: SaveHandle) => { for (let i = 0; i < 6; i++) { const r = simulateDraft(s, 'to-user'); if (r.made === 0) break; const room = draftRoomView(s); if (room.onClock?.isUser) break; } };
    full(a); full(media);
    expect(picks(a)).not.toEqual(picks(media));
  });

  it('exposes only public estimates on every scouting and draft route', async () => {
    const save = fixture(); const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const empty = await app.inject('/api/scouting');
      expect(empty.statusCode).toBe(200); expectPublic(empty.body);
      const pass = await app.inject({ method: 'POST', url: '/api/scouting/pass' });
      expect(pass.statusCode).toBe(200); expectPublic(pass.body);
      const scoutId = pass.json().scouting.scouts[0].id as string;
      expect((await app.inject({ method: 'POST', url: '/api/scouting/assign', payload: { scoutId, targetType: 'TEAM', targetId: 'x' } })).statusCode).toBe(400);
      const assign = await app.inject({ method: 'POST', url: '/api/scouting/assign', payload: { scoutId, targetType: 'REGION', targetId: 'NCAA_EAST' } });
      expect(assign.statusCode).toBe(200); expectPublic(assign.body);
      setDate(save, '2027-06-21');
      const day2 = await app.inject({ method: 'POST', url: '/api/scouting/pass' });
      expectPublic(day2.body);
      expect(day2.json().scouting.board.some((e: { observations: number }) => e.observations > 0)).toBe(true);
      const cancel = await app.inject({ method: 'POST', url: '/api/scouting/cancel', payload: { assignmentId: assign.json().assignmentId } });
      expect(cancel.statusCode).toBe(200); expectPublic(cancel.body);
      const missing = await app.inject({ method: 'POST', url: '/api/scouting/cancel', payload: { assignmentId: 'asg-nope' } });
      expect(missing.statusCode).toBe(404); expect(missing.json().code).toBe('UNKNOWN_TARGET');
      const beforeReads = changes(save);
      for (const url of ['/api/scouting', '/api/draft', '/api/draft/room', '/api/draft/rights']) expectPublic((await app.inject(url)).body);
      expect(changes(save)).toBe(beforeReads);
      // Other teams' evidence never appears in the user's view.
      const ids = new Set(day2.json().scouting.scouts.map((s: { id: string }) => s.id));
      expect([...ids].every((id) => (id as string).startsWith(`scout-${USER}-`))).toBe(true);
      expect(day2.body).not.toContain(`scout-${teamId(0)}-`);
    } finally { await app.close(); }
  });
});
