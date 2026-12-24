import { isValidIsoDate, toDayNumber, type IsoDate } from '@nba/core';
import { saveMeta, type SaveHandle } from '@nba/schema';
import { currentSeasonRow } from '../order.js';
import { immediate } from '../select.js';
import { runScoutingPass, scoutingGateReason, type ScoutingPassResult } from './service.js';

const CADENCE = 'UTC_EPOCH_WEEK_V1' as const;
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export interface ScoutingScheduleResult {
  status: 'SKIPPED' | 'ALREADY_RUN' | 'COMPLETED';
  reason: string | null;
  cadence: typeof CADENCE;
  year: number | null;
  passId: string | null;
  result: ScoutingPassResult | null;
}

/**
 * Calendar mutation hook, AFTER progressDraftClass. Never call on GET, open, or buildApp.
 * The first eligible mutation in each fixed seven-day bucket since 1970-01-01 runs one pass;
 * missed weeks are not backfilled. A maximum of one current class is processed per call.
 * The single versioned high-water marker is bounded, keyed by draft year and epoch week.
 * Repeat/non-due calls read only save/season metadata. A skipped gate consumes no marker.
 * Nested immediate transactions are SQLite savepoints: an outer calendar failure rolls back
 * departments, assignments, observations, inbox and marker together.
 */
export function progressScouting(save: SaveHandle, currentDate: IsoDate): ScoutingScheduleResult {
  function check() {
    const meta = save.db.select().from(saveMeta).get();
    if (!isValidIsoDate(currentDate) || !meta || meta.currentDate !== currentDate) throw new Error('Scouting calendar date is stale or invalid');
    const current = currentSeasonRow(save);
    const year = current ? current.season + 1 : null;
    const week = Math.floor(toDayNumber(currentDate) / 7);
    const passId = year === null ? null : `scouting-v1-${year}-${week}`;
    const base = { cadence: CADENCE, year, passId, result: null };
    const scouting = record(meta.settings.scouting);
    const marker = record(scouting.scheduler);
    let stop: ScoutingScheduleResult | null = null;
    if (marker.version === 1 && marker.cadence === CADENCE && marker.year === year && typeof marker.week === 'number' && marker.week >= week) {
      stop = marker.date === currentDate ? { ...base, status: 'ALREADY_RUN', reason: null }
        : { ...base, status: 'SKIPPED', reason: 'NOT_DUE' };
    } else if (!current) stop = { ...base, status: 'SKIPPED', reason: 'NO_ACTIVE_SEASON' };
    else if (!meta.userTeamId) stop = { ...base, status: 'SKIPPED', reason: 'NO_USER_TEAM' };
    return { meta, scouting, week, base, stop };
  }
  const early = check();
  if (early.stop) return early.stop;
  return immediate(save, () => {
    const { meta, scouting, week, base, stop } = check();
    if (stop) return stop;
    const reason = scoutingGateReason(save);
    if (reason) return { ...base, status: 'SKIPPED', reason };
    const result = runScoutingPass(save);
    save.db.update(saveMeta).set({ settings: { ...meta.settings, scouting: { ...scouting,
      scheduler: { version: 1, cadence: CADENCE, year: base.year, week, passId: base.passId, date: currentDate },
    } } }).run();
    return { ...base, status: 'COMPLETED', reason: null, result };
  });
}
