import type { IsoDate } from '@nba/core';
import type { LiveGameSession } from '@nba/engine';
import { type LiveCommandInput, type LiveGameStateView, type PlayEvent } from '@nba/engine';
import { saveMeta, team, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { commitAllStarResult, eventOf, newAllStarSession as newSession, replayAllStarSession as replay, type EventRosters, type LiveProgress } from './game.js';
import { putSeasonAllStar, seasonAllStar } from './selection.js';

/**
 * All-Star 3B: watch or coach the showcase through the engine's LiveGameSession, on the same frozen event-only
 * input and seed as the calendar/Sim game. With no commands it reproduces that game exactly.
 * Progress is durable: every dead-ball step and accepted command is appended to an op log saved with the season's
 * event-only state (liveProgress, with a revision). Reopening the save or restarting the host rebuilds the session
 * by replaying that log on the frozen input (deterministic), so play resumes at the same game state. An in-memory
 * session is used only while its save handle and revision match the saved progress; otherwise the saved state wins.
 * The final result is stored apart (shared guard), and finalize or abandon clears the pending progress.
 * The user coaches one side (default: the conference of their own team); commands for the other side are refused.
 */
export class AllStarLiveError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
type Conf = 'EAST' | 'WEST';
interface Rec { save: SaveHandle; season: number; seed: number; coach: Conf; revision: number; ops: LiveProgress['ops']; session: LiveGameSession }
type StepOut = { event: PlayEvent | null; isGameOver: boolean; newEvents: PlayEvent[] };

export class AllStarLiveManager {
  private sessions = new Map<string, Rec>();
  private key = (save: SaveHandle, season: number) => `${save.sqlite.name}:${season}`;

  private playable(save: SaveHandle, season: number) {
    const ev = eventOf(save, season), rec = seasonAllStar(save, season);
    const today = save.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()!.d as IsoDate;
    if (!ev || !rec?.eventRosters) throw new AllStarLiveError(409, 'NO_ROSTERS', 'No All-Star rosters were saved for this season, so the game cannot be played.');
    if (rec.game) throw new AllStarLiveError(409, 'ALREADY_PLAYED', 'The All-Star Game has already been played.');
    if (today > ev.game) throw new AllStarLiveError(409, 'WEEKEND_OVER', 'All-Star Weekend is over.');
    return rec as typeof rec & { eventRosters: EventRosters };
  }

  private userConference(save: SaveHandle): Conf {
    const m = save.db.select({ t: saveMeta.userTeamId }).from(saveMeta).get();
    const c = m?.t ? save.db.select({ c: team.conference }).from(team).where(eq(team.id, m.t)).get()?.c : undefined;
    return c === 'EAST' ? 'EAST' : 'WEST';
  }

  /** The session matching the saved progress (memory only if handle + revision match; else rebuilt from the save). */
  private synced(save: SaveHandle, season: number): Rec | null {
    const k = this.key(save, season);
    const rec = seasonAllStar(save, season);
    const saved = rec?.liveProgress;
    if (!saved || !rec?.eventRosters || rec.game) { this.sessions.delete(k); return null; }
    const mem = this.sessions.get(k);
    if (mem && mem.save === save && mem.revision === saved.revision && mem.seed === saved.seed) return mem;
    if (saved.seed !== rec.eventRosters.seed) { this.sessions.delete(k); return null; }
    const r: Rec = { save, season, seed: saved.seed, coach: saved.coach, revision: saved.revision, ops: [...saved.ops], session: replay(season, rec.eventRosters, saved.ops) };
    this.sessions.set(k, r);
    return r;
  }

  private persist(r: Rec, op: number | LiveCommandInput): void {
    const last = r.ops[r.ops.length - 1];
    if (typeof op === 'number' && typeof last === 'number') r.ops[r.ops.length - 1] = last + op;
    else r.ops.push(typeof op === 'number' ? op : { teamId: op.teamId, type: op.type, payload: op.payload });
    r.revision++;
    r.save.sqlite.transaction(() => {
      const rec = seasonAllStar(r.save, r.season)!;
      if (rec.game) throw new AllStarLiveError(409, 'ALREADY_PLAYED', 'The All-Star Game has already been played.');
      putSeasonAllStar(r.save, { ...rec, liveProgress: { coach: r.coach, seed: r.seed, revision: r.revision, ops: r.ops } });
    }).immediate();
  }

  state(save: SaveHandle, season: number): { coach: Conf; state: LiveGameStateView; revision: number } | null {
    const r = this.synced(save, season);
    return r ? { coach: r.coach, state: r.session.getState(), revision: r.revision } : null;
  }

  /** Starts the live game, or resumes the saved one (after a reload, reopen or host restart). */
  start(save: SaveHandle, season: number, coach?: Conf): { coach: Conf; state: LiveGameStateView; resumed: boolean } {
    const rec = this.playable(save, season);
    const open = this.synced(save, season);
    if (open) return { coach: open.coach, state: open.session.getState(), resumed: true };
    const r: Rec = { save, season, seed: rec.eventRosters.seed, coach: coach ?? this.userConference(save), revision: 0, ops: [], session: newSession(season, rec.eventRosters) };
    save.sqlite.transaction(() => putSeasonAllStar(save, { ...seasonAllStar(save, season)!, liveProgress: { coach: r.coach, seed: r.seed, revision: 0, ops: [] } })).immediate();
    this.sessions.set(this.key(save, season), r);
    return { coach: r.coach, state: r.session.getState(), resumed: false };
  }

  private open(save: SaveHandle, season: number): Rec {
    const r = this.synced(save, season);
    if (!r) throw new AllStarLiveError(404, 'SESSION_NOT_FOUND', 'No live All-Star Game is open.');
    return r;
  }

  step(save: SaveHandle, season: number, count = 1): { state: LiveGameStateView; step: StepOut } {
    const r = this.open(save, season);
    if (r.session.isGameOver()) return { step: { event: null, isGameOver: true, newEvents: [] }, state: r.session.getState() };
    const { steps, event, isGameOver, newEvents } = r.session.stepDeadBalls(count);
    this.persist(r, steps);
    return { step: { event, isGameOver, newEvents }, state: r.session.getState() };
  }

  command(save: SaveHandle, season: number, cmd: LiveCommandInput): { state: LiveGameStateView } {
    const r = this.open(save, season);
    if (cmd.teamId !== r.coach) throw new AllStarLiveError(403, 'NOT_YOUR_SIDE', `You are coaching the ${r.coach === 'EAST' ? 'East' : 'West'} in this game.`);
    try { r.session.applyCommand({ ...cmd, source: 'USER' }); } catch (e) { throw new AllStarLiveError(400, 'INVALID_COMMAND', (e as Error).message); }
    this.persist(r, cmd);
    return { state: r.session.getState() };
  }

  /** Finishes the game (if asked) and saves it through the shared guard, which also clears the pending progress. */
  commit(save: SaveHandle, season: number, finish = false): { ok: true } {
    const r = this.open(save, season);
    if (!r.session.isGameOver()) { if (!finish) throw new AllStarLiveError(400, 'GAME_NOT_OVER', 'The game is not over yet.'); r.session.simulateToEnd(); }
    const commands = r.ops.filter((o) => typeof o !== 'number').length;
    const out = save.sqlite.transaction(() => commitAllStarResult(save, season, r.session.getResult(), 'LIVE', r.seed, commands)).immediate();
    this.sessions.delete(this.key(save, season));
    if (!out.ok) throw new AllStarLiveError(409, 'COMMIT_REFUSED', out.reason);
    return { ok: true };
  }

  /** Discards the live game and its saved progress; the seeded result remains for Sim or the calendar. */
  abandon(save: SaveHandle, season: number): { ok: true } {
    this.open(save, season);
    save.sqlite.transaction(() => putSeasonAllStar(save, { ...seasonAllStar(save, season)!, liveProgress: null })).immediate();
    this.sessions.delete(this.key(save, season));
    return { ok: true };
  }

  clearAll(): void { this.sessions.clear(); }
}

export const allStarLive = new AllStarLiveManager();
