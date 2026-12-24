import { setImmediate } from 'node:timers/promises';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays, diffDays, type IsoDate } from '@nba/core';
import { game, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, or } from 'drizzle-orm';
import type { AdvanceProgressDto, AdvanceResultDto } from '../api/types.js';
import { SaveReader } from '../save/readModel.js';
import { advance, nextSeasonEvent, type AdvanceMode } from './loop.js';

/**
 * O5: a long advance as a cooperative job of committed single days. Between days the event loop serves
 * other requests (the UI stays responsive) and a stop request ends the job at the next day boundary.
 * Every day is its own commit, so stop -> reopen -> resume replays exactly the days an uninterrupted job runs.
 * One job per save: a second advance while one runs is refused (no duplicate day on a double click).
 */
export class AdvanceBusyError extends Error {
  readonly code = 'ADVANCE_IN_PROGRESS';
  constructor() { super('A simulation is already running. Stop it or wait for it to finish.'); }
}

/** Progress target for 'next game': the day after the user's next scheduled game (null: open-ended). */
function nextUserGameEnd(save: SaveHandle, season: number, from: IsoDate, teamId: string | null): IsoDate | null {
  if (!teamId) return null;
  const next = save.db.select({ date: game.date }).from(game)
    .where(and(eq(game.season, season), eq(game.status, 'SCHEDULED'), gte(game.date, from), or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId))))
    .orderBy(asc(game.date)).get();
  return next ? addDays(next.date as IsoDate, 1) : null;
}

const jobs = new WeakMap<SaveHandle, { cancel: boolean }>();
export const advanceJobRunning = (save: SaveHandle) => jobs.has(save);
export function requestAdvanceStop(save: SaveHandle): boolean {
  const job = jobs.get(save);
  if (job) job.cancel = true;
  return job !== undefined;
}

type Recap = NonNullable<AdvanceResultDto['weekRecap']>;
export type AdvanceJobMode = Exclude<AdvanceMode, 'date'>;

export async function runAdvanceJob(save: SaveHandle, mode: AdvanceJobMode, onProgress: (p: AdvanceProgressDto) => void): Promise<AdvanceResultDto> {
  if (jobs.has(save)) throw new AdvanceBusyError();
  const job = { cancel: false };
  jobs.set(save, job);
  try {
    if (mode === 'day') return advance(save, 'day', undefined, onProgress);
    const m = new SaveReader(save).meta();
    const from = m.currentDate as IsoDate;
    const target = mode === 'week' ? addDays(from, 7) : mode === 'month' ? addDays(from, 30)
      : mode === 'next-event' ? (nextSeasonEvent(m.season, from)?.date ?? addDays(from, 1)) : null;
    const seasonEndNext = addDays(buildLeagueCalendar(m.season).keyDates.regularSeasonEnd, 1);
    // 'next game' stops when the user plays; its scheduled date only sizes the progress bar.
    const progressEnd = target ?? (mode === 'next-game' ? nextUserGameEnd(save, m.season, from, m.userTeamId) : null);
    const targetDays = progressEnd ? diffDays(from, progressEnd) : null;
    onProgress({ daysCompleted: 0, targetDays });
    const recapTeam = mode === 'week' ? m.userTeamId : null;
    const out: AdvanceResultDto = { from, to: from, daysAdvanced: 0, gamesPlayed: 0, userGames: [], stoppedReason: 'COMPLETED' };
    const recap: Recap = { injuries: [], rotation: [], coachChanges: [] };
    const rotation = new Map<string, Recap['rotation'][number]>();
    for (;;) {
      const r = advance(save, 'day', undefined, undefined, { recapTeam });
      out.to = r.to; out.daysAdvanced += r.daysAdvanced; out.gamesPlayed += r.gamesPlayed; out.userGames.push(...r.userGames);
      if (r.weekRecap) {
        recap.injuries.push(...r.weekRecap.injuries); recap.coachChanges.push(...r.weekRecap.coachChanges);
        for (const c of r.weekRecap.rotation) rotation.set(c.playerId, { ...c, before: rotation.get(c.playerId)?.before ?? c.before });
      }
      onProgress({ daysCompleted: diffDays(from, r.to), targetDays });
      if (r.stoppedReason !== 'COMPLETED' || r.daysAdvanced === 0) { out.stoppedReason = r.stoppedReason; break; }
      // Multi-day advances stop on the day after the regular season (the playoffs start on a separate click).
      if (r.to === seasonEndNext && from < seasonEndNext) { out.stoppedReason = 'REGULAR_SEASON_END'; break; }
      if (target && r.to >= target) break;
      if (mode === 'next-game' && (r.userGames.length > 0 || !m.userTeamId)) break;
      await setImmediate();
      if (job.cancel) { out.stoppedByUser = true; break; }
    }
    if (recapTeam && out.daysAdvanced > 0) out.weekRecap = { ...recap, rotation: [...rotation.values()].filter(c => c.before !== c.after) };
    return out;
  } finally {
    jobs.delete(save);
  }
}
