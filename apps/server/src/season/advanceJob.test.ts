import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import type { SaveHandle } from '@nba/schema';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { outcomesHash } from '../soak/invariants.js';
import { AdvanceBusyError, advanceJobRunning, requestAdvanceStop, runAdvanceJob } from './advanceJob.js';
import { advance, initializeSeason } from './loop.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('O5 day-step advance job', { timeout: 300_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const saves: SaveHandle[] = [];
  const make = () => {
    const s = createSaveFromLeague(':memory:', league, { name: 'job', saveSeed: 9, userTeamId: 'GSW', startDate: '2026-10-20' });
    initializeSeason(s);
    saves.push(s);
    return s;
  };
  afterAll(() => { for (const s of saves) s.close(); });
  const noop = () => {};

  it('runs a week as seven committed days, refuses a second job, and stop/resume matches an uninterrupted run', async () => {
    const whole = make();
    const result = await runAdvanceJob(whole, 'week', noop);
    expect(result.daysAdvanced).toBe(7);
    expect(result.weekRecap).toBeDefined();

    const steps = make();
    for (let i = 0; i < 7; i++) advance(steps, 'day');
    expect(outcomesHash(steps)).toBe(outcomesHash(whole));

    const stopped = make();
    let days = 0;
    const job = runAdvanceJob(stopped, 'week', p => { days = p.daysCompleted; if (days === 3) requestAdvanceStop(stopped); });
    expect(advanceJobRunning(stopped)).toBe(true);
    await expect(runAdvanceJob(stopped, 'week', noop)).rejects.toBeInstanceOf(AdvanceBusyError);
    const partial = await job;
    expect(partial.stoppedByUser).toBe(true);
    expect(partial.daysAdvanced).toBe(3);
    expect(advanceJobRunning(stopped)).toBe(false);
    for (let i = 0; i < 4; i++) advance(stopped, 'day');
    expect(outcomesHash(stopped)).toBe(outcomesHash(whole));
  });

  it('yields to other work between days', async () => {
    const s = make();
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    await runAdvanceJob(s, 'week', noop);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
});
