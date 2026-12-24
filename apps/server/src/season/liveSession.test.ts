import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { GAME_ENGINE_VERSION, type GameSimInput } from '@nba/engine';
import { game, gameSimInput, openSaveDb, playerGameLog, saveMeta, teamGameLog, type SaveHandle } from '@nba/schema';
import { and, eq, sql } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureCoachingProfiles } from '../coaching/coachService.js';
import { loadDelegation, saveDelegation } from '../coaching/delegation.js';
import { advance, ensureSchedule, playDay } from './loop.js';
import { liveSessionManager, LiveSessionError } from './liveSession.js';
import { verifyAndReplayGame } from './replay.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('Lane F1 Slice 3 - Server Live Game Session & Commit', () => {
  const handles: SaveHandle[] = [];
  const tempDirs: string[] = [];

  const makeSave = (seed = 42, userTeamId = 'BOS', filepath = ':memory:') => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(filepath, league, { name: 'live-test', saveSeed: seed, userTeamId });
    ensureSchedule(s);
    const m = s.db.select().from(saveMeta).get()!;
    const scheduledGame = s.db
      .select()
      .from(game)
      .where(and(eq(game.date, m.currentDate), eq(game.status, 'SCHEDULED')))
      .get();
    if (scheduledGame) {
      s.db.update(saveMeta).set({ userTeamId: scheduledGame.homeTeamId }).run();
    }
    handles.push(s);
    return s;
  };

  afterEach(() => {
    liveSessionManager.clearAll();
    while (handles.length) {
      handles.pop()?.close();
    }
    while (tempDirs.length) {
      const d = tempDirs.pop();
      if (d && existsSync(d)) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup error on Windows
        }
      }
    }
  });

  it('starts a live session for user team on current date and exposes initial state', () => {
    const s = makeSave(101, 'BOS');
    const eligible = liveSessionManager.getEligibleGame(s);
    expect(eligible).not.toBeNull();

    const state = liveSessionManager.startSession(s, eligible!.gameId);
    expect(state.gameId).toBe(eligible!.gameId);
    expect(state.period).toBe(1);
    expect(state.clockDs).toBe(7200);
    expect(state.shotClockDs).toBe(240);
    expect(state.atDeadBall).toBe(true);
    expect(state.isGameOver).toBe(false);
    expect(state.home.court.length).toBe(5);
    expect(state.away.court.length).toBe(5);
    expect(state.home.timeoutsRemaining).toBe(7);
    expect(state.away.timeoutsRemaining).toBe(7);
    expect(state.lastEvent).not.toBeNull();
    expect(state.lastEvent!.type).toBe('PERIOD_START');
  });

  it('reports ordered play-by-play and the same adjustment marker through the live HTTP fast-forward path', async () => {
    const save = makeSave(107);
    const app = buildApp(save);
    const eligible = liveSessionManager.getEligibleGame(save)!;
    const gameId = eligible.gameId;
    try {
      const started = liveSessionManager.startSession(save, gameId);
      const teamId = save.db.select().from(saveMeta).get()!.userTeamId!;
      const tempo = (teamId === started.home.id ? started.home : started.away).tactics.tempo > 1 ? 0.85 : 1.15;
      const changed = liveSessionManager.commandSession({ teamId, type: 'SET_TACTIC', payload: { tempo } }, gameId);
      const marker = changed.state.lastEvent!;
      expect(changed.state.coachingComparisons?.[0]).toMatchObject({ marker, possessions: 0, before: null });
      const slowResponse = await app.inject({ method: 'POST', url: '/api/live-game/step', payload: { gameId } });
      const fastResponse = await app.inject({ method: 'POST', url: '/api/live-game/step', payload: { gameId, steps: 8 } });
      expect(slowResponse.statusCode).toBe(200);
      expect(fastResponse.statusCode).toBe(200);
      const slow = slowResponse.json(), fast = fastResponse.json();
      const played = [...slow.step.newEvents, ...fast.step.newEvents].map(e => e.index);
      expect(played.length).toBeGreaterThan(8);
      expect(played).toEqual(Array.from({ length: played.length }, (_, index) => marker.index + index + 1));
      expect(fast.state.coachingComparisons[0]).toMatchObject({ marker, possessions: 8 });
    } finally { await app.close(); }
  });

  it('refuses starting session for non-user game or non-current date', () => {
    const s = makeSave(102);
    const m = s.db.select().from(saveMeta).get()!;

    // Find a game on current date that does NOT involve userTeamId
    const otherGame = s.db
      .select()
      .from(game)
      .where(
        and(
          eq(game.date, m.currentDate),
          eq(game.status, 'SCHEDULED'),
          sql`${game.homeTeamId} != ${m.userTeamId} and ${game.awayTeamId} != ${m.userTeamId}`,
        ),
      )
      .get()!;

    expect(() => {
      liveSessionManager.startSession(s, otherGame.id);
    }).toThrow(LiveSessionError);

    try {
      liveSessionManager.startSession(s, otherGame.id);
    } catch (err: any) {
      expect(err.code).toBe('NOT_USER_GAME');
    }
  });

  it('live-session abandon writes nothing to database and game can be simulated normally', () => {
    const s = makeSave(103, 'BOS');
    const m = s.db.select().from(saveMeta).get()!;
    const eligible = liveSessionManager.getEligibleGame(s)!;

    liveSessionManager.startSession(s, eligible.gameId);

    // Step a few times and call timeout
    liveSessionManager.stepSession(eligible.gameId);
    liveSessionManager.commandSession(
      {
        teamId: m.userTeamId!,
        type: 'TIMEOUT',
        payload: { timeoutType: 'FULL' },
      },
      eligible.gameId,
    );

    // Now abandon session
    const abandonResult = liveSessionManager.abandonSession(eligible.gameId);
    expect(abandonResult.ok).toBe(true);
    expect(abandonResult.abandoned).toBe(true);

    // Verify session is gone from memory
    expect(liveSessionManager.getActiveSession(eligible.gameId)).toBeUndefined();

    // Verify 0 writes were made to SQLite
    const g = s.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    expect(g.status).toBe('SCHEDULED');
    expect(g.homeScore).toBeNull();
    expect(g.awayScore).toBeNull();

    const simInput = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, eligible.gameId)).get();
    expect(simInput).toBeUndefined();

    const teamLogs = s.db.select().from(teamGameLog).where(eq(teamGameLog.gameId, eligible.gameId)).all();
    expect(teamLogs.length).toBe(0);

    const playerLogs = s.db.select().from(playerGameLog).where(eq(playerGameLog.gameId, eligible.gameId)).all();
    expect(playerLogs.length).toBe(0);

    // Date is unchanged
    const mAfter = s.db.select().from(saveMeta).get()!;
    expect(mAfter.currentDate).toBe(m.currentDate);

    // Now the day can be simulated normally!
    const played = playDay(s, m.currentDate as any, { quiet: true, developmentTick: false });
    expect(played).toBeGreaterThan(0);

    const gAfterPlay = s.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    expect(gAfterPlay.status).toBe('FINAL');
    expect(gAfterPlay.homeScore).toBeGreaterThan(0);
  });

  it('refuses a stale commit after the calendar advanced normally, writing nothing extra', () => {
    const s = makeSave(105);
    const eligible = liveSessionManager.getEligibleGame(s)!;
    liveSessionManager.startSession(s, eligible.gameId);
    const rec = liveSessionManager.getActiveSession(eligible.gameId)!;
    rec.session.simulateToEnd();

    // The day is simulated through the ordinary path while the live session is still open.
    advance(s, 'day');
    const afterNormal = s.db.select().from(saveMeta).get()!;
    const normalGame = s.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    const finalsBefore = s.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.status, 'FINAL')).get()!.n;
    expect(normalGame.status).toBe('FINAL');

    let caught: unknown;
    try {
      liveSessionManager.commitSession(s, eligible.gameId);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LiveSessionError);
    expect((caught as LiveSessionError).code).toBe('SESSION_STALE');
    expect((caught as LiveSessionError).statusCode).toBe(409);

    // No extra day, no overwritten result, and the session is gone.
    expect(s.db.select().from(saveMeta).get()!.currentDate).toBe(afterNormal.currentDate);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.status, 'FINAL')).get()!.n).toBe(finalsBefore);
    const g = s.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    expect([g.homeScore, g.awayScore]).toEqual([normalGame.homeScore, normalGame.awayScore]);
    expect(liveSessionManager.getActiveSession(eligible.gameId)).toBeUndefined();
  });

  it('refuses committing a session into a different save', () => {
    const a = makeSave(106);
    const b = makeSave(106);
    const eligible = liveSessionManager.getEligibleGame(a)!;
    liveSessionManager.startSession(a, eligible.gameId);
    liveSessionManager.getActiveSession(eligible.gameId)!.session.simulateToEnd();
    const bBefore = b.db.select().from(saveMeta).get()!;

    expect(() => liveSessionManager.commitSession(b, eligible.gameId)).toThrow(LiveSessionError);
    expect(b.db.select().from(saveMeta).get()!.currentDate).toBe(bBefore.currentDate);
    expect(b.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!.status).toBe('SCHEDULED');
    expect(b.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, eligible.gameId)).get()).toBeUndefined();
    expect(liveSessionManager.getActiveSession(eligible.gameId)).toBeUndefined();
  });

  it('keeps live tactics read-only under full coach control only', () => {
    const s = makeSave(110, 'BOS');
    ensureCoachingProfiles(s);
    const user = s.db.select().from(saveMeta).get()!.userTeamId!;
    const gameId = liveSessionManager.getEligibleGame(s)!.gameId;
    liveSessionManager.startSession(s, gameId);
    const session = liveSessionManager.getActiveSession(gameId)!.session;
    const control = (mode: 'FULL_COACH' | 'SEMI_COLLABORATIVE' | 'NO_COACH_CONTROL') => saveDelegation(s, { ...loadDelegation(s, user), mode });
    const send = (type: 'SET_TACTIC' | 'TIMEOUT' | 'SUB', payload: unknown, teamId = user) => liveSessionManager.commandSession({ teamId, type, payload } as never, gameId);
    const rotation = () => session.getState();

    control('FULL_COACH');
    const bench = () => { const t = session.s.teams.find(x => x.view.id === user)!; return { out: t.court[0]!.view.playerId, in: t.players.find(p => !t.court.includes(p) && p.view.available)!.view.playerId }; };
    const before = JSON.stringify(rotation()), log = session.getCommandLog().length;
    const tactics = session.s.teams.map(t => JSON.stringify(t.view.tactics));
    const targets = session.s.teams.find(x => x.view.id === user)!.players.map(p => p.target);
    for (const payload of [{ tempo: 1.08 }, { threePointBias: 0.05 }, { rotation: [{ playerId: bench().out, targetMinutes: 1 }] }, { defenseScheme: 'ZONE_2_3' }, { foulTroublePolicy: 'IGNORE' }]) {
      expect(() => send('SET_TACTIC', payload)).toThrow(expect.objectContaining({ code: 'COACH_CONTROLS_TACTICS', statusCode: 409, message: expect.stringMatching(/read-only/) }));
    }
    expect(JSON.stringify(rotation())).toBe(before);
    expect(session.getCommandLog()).toHaveLength(log);
    expect(session.s.teams.map(t => JSON.stringify(t.view.tactics))).toEqual(tactics);
    expect(session.s.teams.find(x => x.view.id === user)!.players.map(p => p.target)).toEqual(targets);

    send('TIMEOUT', { timeoutType: 'FULL' });
    const swap = bench();
    send('SUB', { subOutId: swap.out, subInId: swap.in });
    expect(session.getCommandLog().map(c => c.type)).toEqual(['TIMEOUT', 'SUB']);

    for (const mode of ['SEMI_COLLABORATIVE', 'NO_COACH_CONTROL'] as const) {
      control(mode);
      expect(send('SET_TACTIC', { tempo: 1.05 }).command.type).toBe('SET_TACTIC');
    }
    // A log that already holds tactic calls still commits and replays after the coach takes over.
    control('FULL_COACH');
    session.simulateToEnd();
    liveSessionManager.commitSession(s, gameId);
    expect(verifyAndReplayGame(s, gameId)).toBeTruthy();
  });

  it('commits live game atomically, updates date, and survives disk reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'live-disk-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'save.db');

    const s = makeSave(104, 'BOS', dbPath);
    const mBefore = s.db.select().from(saveMeta).get()!;
    const eligible = liveSessionManager.getEligibleGame(s)!;

    liveSessionManager.startSession(s, eligible.gameId);

    // Play through with commands
    const sessionRec = liveSessionManager.getActiveSession(eligible.gameId)!;
    sessionRec.session.applyCommand({
      teamId: mBefore.userTeamId!,
      type: 'TIMEOUT',
      payload: { timeoutType: 'FULL' },
    });
    sessionRec.session.applyCommand({
      teamId: mBefore.userTeamId!,
      type: 'SET_TACTIC',
      payload: { tempo: 1.08, threePointBias: 0.05, defenseScheme: 'ZONE_2_3', playbook: 'SPAIN_PNR', isoHunt: true },
    });

    // Simulate to end
    sessionRec.session.simulateToEnd();
    expect(sessionRec.session.isGameOver()).toBe(true);

    const liveResult = sessionRec.session.getResult();
    expect(liveResult.commandLog!.length).toBe(2);

    // Commit session
    const commitResult = liveSessionManager.commitSession(s, eligible.gameId);
    expect(commitResult.ok).toBe(true);
    expect(commitResult.advance.daysAdvanced).toBe(1);

    // Verify DB records
    const g = s.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    expect(g.status).toBe('FINAL');
    expect(g.homeScore).toBe(liveResult.box.homeScore);
    expect(g.awayScore).toBe(liveResult.box.awayScore);

    const row = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, eligible.gameId)).get()!;
    expect(row).toBeDefined();
    expect(row.commandLog.length).toBe(2);

    // Close and reopen database from disk
    s.close();
    const reopened = openSaveDb(dbPath);
    handles.push(reopened);

    const reopenedGame = reopened.db.select().from(game).where(eq(game.id, eligible.gameId)).get()!;
    expect(reopenedGame.status).toBe('FINAL');
    expect(reopenedGame.homeScore).toBe(liveResult.box.homeScore);

    const reopenedSim = reopened.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, eligible.gameId)).get()!;
    expect(reopenedSim.commandLog.length).toBe(2);
    expect(reopenedSim.commandLog[0]!.type).toBe('TIMEOUT');
    expect(reopenedSim.commandLog[1]!.type).toBe('SET_TACTIC');
    expect(reopenedSim.commandLog[1]!.payload).toMatchObject({ defenseScheme: 'ZONE_2_3', playbook: 'SPAIN_PNR', isoHunt: true });
    // Verified replay throws unless the recorded tactics reproduce the committed box score.
    expect(verifyAndReplayGame(reopened, eligible.gameId).events.length).toBeGreaterThan(0);

    // Date was advanced
    const mAfter = reopened.db.select().from(saveMeta).get()!;
    expect(mAfter.currentDate).not.toBe(mBefore.currentDate);
  });

  it('keeps other games on the same day byte-identical to standard simulation', () => {
    // Save A: standard simulation
    const sA = makeSave(105, 'BOS');
    const mA = sA.db.select().from(saveMeta).get()!;
    const eligibleA = liveSessionManager.getEligibleGame(sA)!;
    playDay(sA, mA.currentDate as any, { quiet: true, developmentTick: false });

    // Save B: user plays live game, other games commit alongside it
    const sB = makeSave(105, 'BOS');
    const eligibleB = liveSessionManager.getEligibleGame(sB)!;
    expect(eligibleB.gameId).toBe(eligibleA.gameId);

    liveSessionManager.startSession(sB, eligibleB.gameId);
    const recB = liveSessionManager.getActiveSession(eligibleB.gameId)!;

    // Simulate to end with commands
    const userTeamIdB = sB.db.select().from(saveMeta).get()!.userTeamId!;
    recB.session.applyCommand({
      teamId: userTeamIdB,
      type: 'TIMEOUT',
      payload: { timeoutType: 'FULL' },
    });
    recB.session.simulateToEnd();
    liveSessionManager.commitSession(sB, eligibleB.gameId);

    // Get all other games on that date
    const otherGamesA = sA.db
      .select()
      .from(game)
      .where(and(eq(game.date, mA.currentDate), sql`${game.id} != ${eligibleA.gameId}`))
      .all();
    const otherGamesB = sB.db
      .select()
      .from(game)
      .where(and(eq(game.date, mA.currentDate), sql`${game.id} != ${eligibleB.gameId}`))
      .all();

    expect(otherGamesA.length).toBeGreaterThan(0);
    expect(otherGamesA.length).toBe(otherGamesB.length);

    for (let i = 0; i < otherGamesA.length; i++) {
      const gA = otherGamesA[i]!;
      const gB = otherGamesB[i]!;
      expect(gB.id).toBe(gA.id);
      expect(gB.homeScore).toBe(gA.homeScore);
      expect(gB.awayScore).toBe(gA.awayScore);
      expect(gB.periods).toBe(gA.periods);

      // Verify team logs match
      const logsA = sA.db.select().from(teamGameLog).where(eq(teamGameLog.gameId, gA.id)).all();
      const logsB = sB.db.select().from(teamGameLog).where(eq(teamGameLog.gameId, gB.id)).all();
      expect(logsB.map(l => l.pts)).toEqual(logsA.map(l => l.pts));
      expect(logsB.map(l => l.fgm)).toEqual(logsA.map(l => l.fgm));
    }
  });

  it('verified replay route works for a live game with commands', async () => {
    const s = makeSave(106, 'BOS');
    const eligible = liveSessionManager.getEligibleGame(s)!;

    liveSessionManager.startSession(s, eligible.gameId);
    const rec = liveSessionManager.getActiveSession(eligible.gameId)!;

    // Apply substitution and timeout
    const uTeamId = s.db.select().from(saveMeta).get()!.userTeamId!;
    const userTeam = rec.session.getState().home.id === uTeamId ? rec.session.getState().home : rec.session.getState().away;
    const benchP = userTeam.bench[0]!;
    const courtP = userTeam.court[0]!;

    rec.session.applyCommand({
      teamId: uTeamId,
      type: 'SUB',
      payload: { subInId: benchP.playerId, subOutId: courtP.playerId },
    });
    rec.session.applyCommand({
      teamId: uTeamId,
      type: 'TIMEOUT',
      payload: { timeoutType: 'FULL' },
    });

    rec.session.simulateToEnd();
    const liveResult = rec.session.getResult();
    liveSessionManager.commitSession(s, eligible.gameId);

    // Call verifyAndReplayGame
    const replay = verifyAndReplayGame(s, eligible.gameId);
    expect(replay.gameId).toBe(eligible.gameId);
    expect(replay.events.length).toBe(liveResult.events!.length);
    expect(replay.periods).toBe(liveResult.periods);

    // Test through HTTP API via buildApp
    const app = buildApp(s);
    const res = await app.inject({
      method: 'GET',
      url: `/api/games/${eligible.gameId}/play-by-play`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.gameId).toBe(eligible.gameId);
    expect(body.events.length).toBe(liveResult.events!.length);
  });

  it('Fastify live-game endpoints support start, step, command, commit and abandon', async () => {
    const s = makeSave(107, 'BOS');
    const eligible = liveSessionManager.getEligibleGame(s)!;
    const app = buildApp(s);

    // 1. GET /api/live-game (eligible game available, none active yet)
    const getRes1 = await app.inject({ method: 'GET', url: '/api/live-game' });
    expect(getRes1.statusCode).toBe(200);
    expect(getRes1.json().active).toBe(false);
    expect(getRes1.json().eligibleGameId).toBe(eligible.gameId);

    // 2. POST /api/live-game/start
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/start',
      payload: { gameId: eligible.gameId },
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json().ok).toBe(true);
    expect(startRes.json().state.gameId).toBe(eligible.gameId);

    // 3. GET /api/live-game (active session exists)
    const getRes2 = await app.inject({ method: 'GET', url: '/api/live-game' });
    expect(getRes2.statusCode).toBe(200);
    expect(getRes2.json().active).toBe(true);
    expect(getRes2.json().gameId).toBe(eligible.gameId);

    // 4. POST /api/live-game/step
    const stepRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/step',
      payload: { gameId: eligible.gameId },
    });
    expect(stepRes.statusCode).toBe(200);
    expect(stepRes.json().state).toBeDefined();

    // 5. POST /api/live-game/command
    const userTeamId = s.db.select().from(saveMeta).get()!.userTeamId!;
    const cmdRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/command',
      payload: {
        gameId: eligible.gameId,
        command: {
          teamId: userTeamId,
          type: 'TIMEOUT',
          payload: { timeoutType: 'FULL' },
        },
      },
    });
    expect(cmdRes.statusCode).toBe(200);
    expect(cmdRes.json().command.type).toBe('TIMEOUT');

    // 6. Refuse invalid command
    const badCmdRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/command',
      payload: {
        gameId: eligible.gameId,
        command: {
          teamId: 'INVALID_TEAM',
          type: 'TIMEOUT',
          payload: {},
        },
      },
    });
    expect(badCmdRes.statusCode).toBe(400);

    // 7. POST /api/live-game/abandon
    const abandonRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/abandon',
      payload: { gameId: eligible.gameId },
    });
    expect(abandonRes.statusCode).toBe(200);
    expect(abandonRes.json().abandoned).toBe(true);

    // Now start again, simulate to completion, and commit
    await app.inject({
      method: 'POST',
      url: '/api/live-game/start',
      payload: { gameId: eligible.gameId },
    });

    const activeRec = liveSessionManager.getActiveSession(eligible.gameId)!;
    activeRec.session.simulateToEnd();

    const commitRes = await app.inject({
      method: 'POST',
      url: '/api/live-game/commit',
      payload: { gameId: eligible.gameId },
    });
    expect(commitRes.statusCode).toBe(200);
    expect(commitRes.json().ok).toBe(true);

    // Replay endpoint works
    const replayRes = await app.inject({
      method: 'GET',
      url: `/api/games/${eligible.gameId}/play-by-play`,
    });
    expect(replayRes.statusCode).toBe(200);
  });
});
