import { gameSettings } from '../save/gameSettings.js';
import { savedSettingsIfAny } from '../save/settingsMemo.js';
import { addDays, deriveSeed, type IsoDate } from '@nba/core';
import { atmosphereEnv } from './atmosphere.js';
import { coachPerkEnv, teamPerkTiers } from '../coaching/progression.js';
import {
  GAME_ENGINE_VERSION,
  LiveGameSession,
  type GameResult,
  type GameSimInput,
  type LiveCommandInput,
  type LiveGameStateView,
  type PlayEvent,
} from '@nba/engine';
import { game, saveMeta, season, type SaveHandle, type StoredCommand } from '@nba/schema';
import { and, desc, eq, sql } from 'drizzle-orm';
import { buildTeamSnapshot, loadSnapshotContext, type SnapshotOptions } from '../save/exhibition.js';
import { gameSides } from '../coaching/matchupPlan.js';
import { loadDelegation } from '../coaching/delegation.js';
import { applyPlayoffDynamics, playoffContext } from './playoffDynamics.js';
import { practiceFreshness, practiceLevels } from '../development/programs.js';
import { commitLiveDay, LiveGameStaleError, type AdvanceResult } from './loop.js';
import { deadlineReminderGate } from './deadlineReminders.js';
import { ActiveListBlockedError, dayFacts, markLiveTipoff, resolveGameLists, type LiveListLock } from './activeLists.js';

export type LiveSessionErrorCode =
  | 'GAME_NOT_FOUND'
  | 'GAME_NOT_SCHEDULED'
  | 'NOT_USER_GAME'
  | 'NOT_CURRENT_DATE'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ALREADY_EXISTS'
  | 'GAME_NOT_OVER'
  | 'INVALID_COMMAND'
  | 'SESSION_STALE'
  | 'ACTIVE_LIST_BLOCKED'
  | 'DEADLINE_PENDING'
  | 'COACH_CONTROLS_TACTICS';

export class LiveSessionError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409 | 422,
    public readonly code: LiveSessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LiveSessionError';
  }
}

export interface ActiveSessionRecord {
  gameId: string;
  date: IsoDate;
  /** The save the session was started in; it can only be committed into that same open save. */
  save: SaveHandle;
  session: LiveGameSession;
  /** Task 4A: exact official list versions both snapshots were built from; revalidated at commit. */
  lists: LiveListLock[];
}

export class LiveSessionManager {
  private activeSessions = new Map<string, ActiveSessionRecord>();

  public getActiveSession(gameId?: string): ActiveSessionRecord | undefined {
    if (gameId) {
      return this.activeSessions.get(gameId);
    }
    const iter = this.activeSessions.values().next();
    return iter.done ? undefined : iter.value;
  }

  public getEligibleGame(save: SaveHandle): { gameId: string; date: IsoDate } | null {
    const m = save.db.select().from(saveMeta).get();
    if (!m || !m.userTeamId) return null;
    const g = save.db
      .select()
      .from(game)
      .where(
        and(
          eq(game.date, m.currentDate),
          eq(game.status, 'SCHEDULED'),
          sql`(${game.homeTeamId} = ${m.userTeamId} or ${game.awayTeamId} = ${m.userTeamId})`,
        ),
      )
      .get();
    return g ? { gameId: g.id, date: g.date as IsoDate } : null;
  }

  public startSession(save: SaveHandle, requestedGameId?: string): LiveGameStateView {
    const m = save.db.select().from(saveMeta).get();
    if (!m) throw new LiveSessionError(404, 'GAME_NOT_FOUND', 'save_meta missing');
    if (deadlineReminderGate(save, m.currentDate)(m.currentDate))
      throw new LiveSessionError(409, 'DEADLINE_PENDING', 'Review Inbox to resolve or explicitly dismiss the contract deadline before starting this game.');

    const eligible = this.getEligibleGame(save);
    const targetGameId = requestedGameId ?? eligible?.gameId;
    if (!targetGameId) {
      throw new LiveSessionError(404, 'GAME_NOT_FOUND', 'No scheduled game found for user team on current date');
    }

    const existing = this.activeSessions.get(targetGameId);
    if (existing) {
      return existing.session.getState();
    }

    const g = save.db.select().from(game).where(eq(game.id, targetGameId)).get();
    if (!g) {
      throw new LiveSessionError(404, 'GAME_NOT_FOUND', `Game ${targetGameId} not found`);
    }
    if (g.status !== 'SCHEDULED') {
      throw new LiveSessionError(400, 'GAME_NOT_SCHEDULED', `Game ${targetGameId} is not scheduled (status: ${g.status})`);
    }
    if (g.date !== m.currentDate) {
      throw new LiveSessionError(400, 'NOT_CURRENT_DATE', `Game ${targetGameId} is scheduled on ${g.date}, but current date is ${m.currentDate}`);
    }
    if (m.userTeamId && g.homeTeamId !== m.userTeamId && g.awayTeamId !== m.userTeamId) {
      throw new LiveSessionError(400, 'NOT_USER_GAME', `Game ${targetGameId} does not involve user team ${m.userTeamId}`);
    }

    // Build input snapshot exactly matching playDay
    const ctx = loadSnapshotContext(save, g.date);
    const practice = practiceLevels(save);
    const yesterday = addDays(g.date as IsoDate, -1);
    const playedYesterday = new Set(
      save.db
        .select()
        .from(game)
        .where(and(eq(game.date, yesterday), eq(game.status, 'FINAL')))
        .all()
        .flatMap((x) => [x.homeTeamId, x.awayTeamId]),
    );

    const seed = deriveSeed(m.saveSeed, 'game', g.id);
    // Task 4A: resolve both official lists read-only (no charges); the snapshots use exactly their playing pools.
    const currentSeason = save.db.select({ s: season.season }).from(season).orderBy(desc(season.season)).get()!.s;
    let lists: ReturnType<typeof resolveGameLists>;
    try {
      lists = resolveGameLists(save, dayFacts(save, currentSeason, g.date as IsoDate), g);
    } catch (error) {
      if (error instanceof ActiveListBlockedError) throw new LiveSessionError(422, 'ACTIVE_LIST_BLOCKED', error.message);
      throw error;
    }
    const pool = (id: string) => (lists ? { official: { playingIds: (id === g.homeTeamId ? lists.home : lists.away).plan.playingEligibleIds } } : {});
    const po = playoffContext(save, g);
    const perkTiers = teamPerkTiers(save);
    const snap = (id: string, gameOverlay?: SnapshotOptions['gameOverlay']) => applyPlayoffDynamics(save, buildTeamSnapshot(save, id, { ctx, freshness: practiceFreshness(practice(id), playedYesterday.has(id)), ...pool(id), ...(gameOverlay ? { gameOverlay } : {}) }), po);
    const sides = gameSides(save, g, m.userTeamId, snap);
    const input: GameSimInput = {
      gameId: g.id,
      engineVersion: GAME_ENGINE_VERSION,
      gameSeed: seed,
      home: sides.home,
      away: sides.away,
      env: { homeCourtAdvantage: 0.02, fatigueRate: gameSettings(savedSettingsIfAny(save)).fatigueRate, ...(po ? { playoffs: true } : {}), ...atmosphereEnv(save, g.homeTeamId, g.awayTeamId, g.date), ...coachPerkEnv(perkTiers, g.homeTeamId, g.awayTeamId, po?.gameNumber ?? null), ...sides.env },
      commandLog: [],
    };

    const session = new LiveGameSession(input, { seed, sink: 'full' });
    // Durable tipoff marker (simulation date): abandoning the session cannot reopen tipoff-bound deadlines.
    save.sqlite.transaction(() => markLiveTipoff(save, g.id, g.date as IsoDate)).immediate();
    this.activeSessions.set(g.id, {
      gameId: g.id,
      date: g.date as IsoDate,
      save,
      session,
      lists: lists ? [lists.home, lists.away].map((side) => ({ teamId: side.ctx.teamId, version: side.version })) : [],
    });

    return session.getState();
  }

  public stepSession(gameId?: string, count = 1): { state: LiveGameStateView; step: { event: PlayEvent | null; isGameOver: boolean; newEvents: PlayEvent[] } } {
    const rec = this.getActiveSession(gameId);
    if (!rec) {
      throw new LiveSessionError(404, 'SESSION_NOT_FOUND', `No active live session found${gameId ? ` for game ${gameId}` : ''}`);
    }
    const { event, isGameOver, newEvents } = rec.session.stepDeadBalls(count);
    return {
      state: rec.session.getState(),
      step: { event, isGameOver, newEvents },
    };
  }

  public commandSession(cmd: LiveCommandInput, gameId?: string): { state: LiveGameStateView; command: StoredCommand } {
    const rec = this.getActiveSession(gameId);
    if (!rec) {
      throw new LiveSessionError(404, 'SESSION_NOT_FOUND', `No active live session found${gameId ? ` for game ${gameId}` : ''}`);
    }
    // Under full coach control the GM watches the plan: substitutions and timeouts stay open, tactics and rotation do not.
    // Refused here, before the engine, so nothing changes or is logged; stored command logs replay without this check.
    if (cmd.type === 'SET_TACTIC' && cmd.teamId === rec.save.db.select({ u: saveMeta.userTeamId }).from(saveMeta).get()?.u && loadDelegation(rec.save, cmd.teamId).mode === 'FULL_COACH') {
      throw new LiveSessionError(409, 'COACH_CONTROLS_TACTICS', 'Your head coach has full control, so live tactics are read-only. Substitutions and timeouts are still yours; change the control mode on the Coach’s Board to call tactics.');
    }
    try {
      const command = rec.session.applyCommand(cmd);
      return {
        state: rec.session.getState(),
        command,
      };
    } catch (err: any) {
      throw new LiveSessionError(400, 'INVALID_COMMAND', err.message);
    }
  }

  public abandonSession(gameId?: string): { ok: boolean; abandoned: boolean; gameId: string } {
    const rec = this.getActiveSession(gameId);
    if (!rec) {
      throw new LiveSessionError(404, 'SESSION_NOT_FOUND', `No active live session found${gameId ? ` for game ${gameId}` : ''}`);
    }
    this.activeSessions.delete(rec.gameId);
    return { ok: true, abandoned: true, gameId: rec.gameId };
  }

  public commitSession(save: SaveHandle, gameId?: string): { ok: boolean; advance: AdvanceResult; gameId: string } {
    const rec = this.getActiveSession(gameId);
    if (!rec) {
      throw new LiveSessionError(404, 'SESSION_NOT_FOUND', `No active live session found${gameId ? ` for game ${gameId}` : ''}`);
    }
    if (!rec.session.isGameOver()) {
      throw new LiveSessionError(400, 'GAME_NOT_OVER', `Cannot commit live game ${rec.gameId} because it is not over yet`);
    }

    const liveResult = rec.session.getResult();
    const liveInput: GameSimInput = {
      ...rec.session.input,
      commandLog: rec.session.getCommandLog(),
    };

    if (rec.save !== save) {
      this.activeSessions.delete(rec.gameId);
      throw new LiveSessionError(409, 'SESSION_STALE', `Live game ${rec.gameId} was started in a different save; nothing was written.`);
    }
    let advanceResult: AdvanceResult;
    try {
      advanceResult = commitLiveDay(save, {
        gameId: rec.gameId,
        date: rec.date,
        result: liveResult,
        input: liveInput,
        lists: rec.lists,
      });
    } catch (err) {
      if (err instanceof LiveGameStaleError) {
        this.activeSessions.delete(rec.gameId);
        throw new LiveSessionError(409, 'SESSION_STALE', err.message);
      }
      throw err;
    }

    if (advanceResult.stoppedReason === 'USER_DECISIONS_PENDING' && advanceResult.daysAdvanced === 0)
      throw new LiveSessionError(409, 'DEADLINE_PENDING', 'Review Inbox to resolve or explicitly dismiss the contract deadline, then retry saving this completed game.');
    this.activeSessions.delete(rec.gameId);
    return { ok: true, advance: advanceResult, gameId: rec.gameId };
  }

  public clearAll(): void {
    this.activeSessions.clear();
  }
}

export const liveSessionManager = new LiveSessionManager();
