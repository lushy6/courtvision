import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addDays } from '@nba/core';
import { simulateGame } from '@nba/engine';
import { openSaveDb, saveMeta, type SaveHandle } from '@nba/schema';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { dismissDeadlineReminder, syncDeadlineReminders } from '../season/deadlineReminders.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { allStarEvent } from './event.js';
import { allStarGameInput, replayAllStarSession, simAllStarGame } from './game.js';
import { AllStarLiveManager } from './live.js';
import { lockDate, seasonAllStar } from './selection.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const atStop = (seed: number) => {
  const d = mkdtempSync(join(tmpdir(), 'nba-asl-')); dirs.push(d); const path = join(d, 's.sqlite');
  const s = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'L', saveSeed: seed, userTeamId: 'PHX' }); ensureSchedule(s);
  const stop = addDays(lockDate(allStarEvent(s, 2026)!), 1);
  for (let i = 0; i < 20 && today(s) < stop; i++) { const r = advance(s, 'date', stop); if (r.to !== stop) for (const m of syncDeadlineReminders(s, r.to)) dismissDeadlineReminder(s, m.id); }
  expect(today(s)).toBe(stop);
  return { s, path };
};
let liveSaved: ReturnType<typeof seasonAllStar> = null;
const core = (g: Record<string, unknown>) => { const { via: _v, commands: _c, ...rest } = g; return rest; };

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('All-Star live game', { timeout: 900_000 }, () => {
  it('no-intervention live equals the seeded game; resume, coaching side, and one commit guard across paths', () => {
    const { s: first, path } = atStop(31);
    let s = first;
    const frozen = seasonAllStar(s, 2026)!.eventRosters!;
    const seeded = simulateGame(allStarGameInput(2026, frozen), { sink: 'stats', seed: frozen.seed });

    // Watch with no intervention; progress is saved as it goes, nothing final until commit.
    const live = new AllStarLiveManager();
    expect(live.start(s, 2026)).toMatchObject({ coach: 'WEST', resumed: false });
    for (let i = 0; i < 17; i++) live.step(s, 2026);
    const stepped = live.step(s, 2026, 8);
    expect(stepped.step.newEvents.length).toBeGreaterThanOrEqual(8);
    const mid = live.state(s, 2026)!;
    expect(mid.revision).toBe(18);
    expect(seasonAllStar(s, 2026)!.liveProgress).toMatchObject({ revision: 18, ops: [25] });
    expect(seasonAllStar(s, 2026)!.game ?? null).toBeNull();
    expect(() => live.commit(s, 2026)).toThrow(/not over/);

    // Host restart: a fresh manager rebuilds the same game state from the saved op log.
    const restarted = new AllStarLiveManager();
    expect(restarted.state(s, 2026)).toEqual(mid);
    // True reopen: close the save, reopen it, resume at the same state.
    s.close(); s = openSaveDb(path);
    const afterReopen = new AllStarLiveManager();
    expect(afterReopen.start(s, 2026)).toMatchObject({ resumed: true, state: mid.state });
    for (let i = 0; i < 5; i++) afterReopen.step(s, 2026);
    // The old in-memory session cannot override the restored save state.
    expect(live.state(s, 2026)).toEqual(afterReopen.state(s, 2026));
    live.step(s, 2026);
    expect(seasonAllStar(s, 2026)!.liveProgress!.revision).toBe(24);
    expect(afterReopen.state(s, 2026)).toEqual(live.state(s, 2026));

    afterReopen.commit(s, 2026, true);
    const saved = seasonAllStar(s, 2026)!;
    expect(saved.liveProgress ?? null).toBeNull(); // cleared by the final write
    expect(saved.game).toMatchObject({ via: 'LIVE', commands: 0 });
    expect(saved.game!.score[frozen.home]).toBe(seeded.box.homeScore);
    liveSaved = saved;

    // One guard: a later Sim, a new live start, a stale session step or calendar game day cannot replace it.
    expect(simAllStarGame(s, 2026, today(s) as never)).toMatchObject({ ok: false });
    expect(() => restarted.start(s, 2026)).toThrow(/already been played/);
    expect(() => live.step(s, 2026)).toThrow(/No live All-Star Game/);
    const ev = allStarEvent(s, 2026)!;
    for (let i = 0; i < 5 && today(s) <= ev.game; i++) advance(s, 'date', addDays(ev.game, 1));
    expect(seasonAllStar(s, 2026)!.game).toEqual(saved.game);
    s.close();
    const reopened = openSaveDb(path);
    expect(seasonAllStar(reopened, 2026)!.game).toEqual(saved.game);
    reopened.close();
  });

  it('a coached game records the command, refuses the other side, and an abandoned game leaves the seeded result to the calendar', () => {
    const { s } = atStop(31);
    const frozen = seasonAllStar(s, 2026)!.eventRosters!;
    const seeded = simulateGame(allStarGameInput(2026, frozen), { sink: 'stats', seed: frozen.seed });
    const live = new AllStarLiveManager();
    live.start(s, 2026, 'EAST');
    live.step(s, 2026);
    expect(() => live.command(s, 2026, { teamId: 'WEST', type: 'TIMEOUT', payload: { timeoutType: 'FULL' } })).toThrow(/coaching the East/);
    live.command(s, 2026, { teamId: 'EAST', type: 'TIMEOUT', payload: { timeoutType: 'FULL' } });
    live.abandon(s, 2026);
    expect(seasonAllStar(s, 2026)!.game ?? null).toBeNull();
    expect(seasonAllStar(s, 2026)!.liveProgress ?? null).toBeNull();
    expect(new AllStarLiveManager().state(s, 2026)).toBeNull();
    // Abandoned: the explicit Sim gives the seeded game.
    expect(simAllStarGame(s, 2026, today(s) as never)).toEqual({ ok: true });
    expect(seasonAllStar(s, 2026)!.game!.score[frozen.home]).toBe(seeded.box.homeScore);
    // No-intervention live (test 1, same seed) == Sim: same score, MVP and full participation.
    expect(core(seasonAllStar(s, 2026)!.game as never)).toEqual(core(liveSaved!.game as never));
    expect(seasonAllStar(s, 2026)!.participation).toEqual(liveSaved!.participation);
    // A coached live game on a fresh copy is saved with its command count.
    const other = atStop(31);
    const l2 = new AllStarLiveManager();
    l2.start(other.s, 2026, 'EAST'); l2.step(other.s, 2026);
    l2.command(other.s, 2026, { teamId: 'EAST', type: 'TIMEOUT', payload: { timeoutType: 'FULL' } });
    l2.step(other.s, 2026);
    // The accepted command is part of the saved op log; a restart replays it to the same state.
    expect(seasonAllStar(other.s, 2026)!.liveProgress!.ops).toEqual([1, { teamId: 'EAST', type: 'TIMEOUT', payload: { timeoutType: 'FULL' } }, 1]);
    expect(new AllStarLiveManager().state(other.s, 2026)).toEqual(l2.state(other.s, 2026));
    l2.commit(other.s, 2026, true);
    expect(seasonAllStar(other.s, 2026)!.game).toMatchObject({ via: 'LIVE', commands: 1 });
    s.close(); other.s.close();
  });
  it('game day with an unfinished coached game finishes that game (commands kept); a direct Sim is refused meanwhile', () => {
    const { s } = atStop(31);
    const live = new AllStarLiveManager();
    live.start(s, 2026, 'EAST'); live.step(s, 2026);
    live.command(s, 2026, { teamId: 'EAST', type: 'TIMEOUT', payload: { timeoutType: 'FULL' } });
    for (let i = 0; i < 4; i++) live.step(s, 2026);
    const saved = seasonAllStar(s, 2026)!;
    expect(simAllStarGame(s, 2026, today(s) as never)).toMatchObject({ ok: false, reason: expect.stringMatching(/live All-Star Game is in progress/) });
    expect(seasonAllStar(s, 2026)!.game ?? null).toBeNull();
    const expected = replayAllStarSession(2026, saved.eventRosters!, saved.liveProgress!.ops).simulateToEnd();
    const ev = allStarEvent(s, 2026)!;
    for (let i = 0; i < 5 && today(s) <= ev.game; i++) advance(s, 'date', addDays(ev.game, 1));
    const after = seasonAllStar(s, 2026)!;
    expect(after.game).toMatchObject({ via: 'LIVE', commands: 1, playedOn: ev.game });
    expect(after.game!.score[saved.eventRosters!.home]).toBe(expected.box.homeScore);
    expect(after.liveProgress ?? null).toBeNull();
    expect(live.state(s, 2026)).toBeNull(); // the in-memory session cannot resurrect it
    s.close();
  });
});
