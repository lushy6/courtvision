import {
  priorTaxYears, secondApronPenaltyCheck, seasonApronStatus,
  type ApronHistory, type ApronStatus, type LeagueFinancials, type PriorTaxYears, type SecondApronPenaltyCheck,
} from '@nba/cba';
import { teamApronHistory, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, lt } from 'drizzle-orm';

/**
 * Saved end-of-season apron history (`team_apron_history`, schema v3): the single source of saved
 * tax history. The repeater rule, prior-tax counts and the Second Apron penalty check all read it.
 * A season with no row (before the save, or an UNAVAILABLE assessment) counts as `NONE`.
 */

export interface SeasonApronRecord {
  teamId: string;
  salary: number;
}

/**
 * Called by `assessSeasonTax` for an ASSESSED season, inside the season-close IMMEDIATE transaction,
 * with the same last-game Team Salaries that were taxed. A plain insert: the assessment is written
 * once per season, so a second row would be a bug and fails the whole closing day instead of hiding it.
 */
export function recordSeasonApronHistory(save: SaveHandle, season: number, date: string, lf: LeagueFinancials, teams: readonly SeasonApronRecord[]): void {
  if (!save.sqlite.inTransaction) throw new Error('APRON_HISTORY requires the season-close transaction.');
  if (!teams.length) return;
  save.db.insert(teamApronHistory).values(teams.map((t) => ({
    teamId: t.teamId, season, status: seasonApronStatus(t.salary, lf), teamSalary: t.salary,
    taxLine: lf.tax, apron1: lf.apron1, apron2: lf.apron2, measuredDate: date,
  }))).run();
}

/** Saved statuses for one team, optionally only seasons in `[from, to)`. Missing seasons are absent, never guessed. */
export function savedApronHistory(save: SaveHandle, teamId: string, range: { from?: number; to?: number } = {}): ApronHistory {
  const conds = [eq(teamApronHistory.teamId, teamId)];
  if (range.from !== undefined) conds.push(gte(teamApronHistory.season, range.from));
  if (range.to !== undefined) conds.push(lt(teamApronHistory.season, range.to));
  const rows = save.db.select({ season: teamApronHistory.season, status: teamApronHistory.status }).from(teamApronHistory)
    .where(and(...conds)).orderBy(asc(teamApronHistory.season)).all();
  return Object.fromEntries(rows.map((r) => [r.season, r.status])) as Record<number, ApronStatus>;
}

/** Saved status for one team-season, or null when that season has no saved assessment. */
export function savedApronStatus(save: SaveHandle, teamId: string, season: number): ApronStatus | null {
  return save.db.select({ status: teamApronHistory.status }).from(teamApronHistory)
    .where(and(eq(teamApronHistory.teamId, teamId), eq(teamApronHistory.season, season))).get()?.status ?? null;
}

/** Tax seasons among the `window` seasons before `season`, plus the consecutive streak ending at `season - 1`. */
export function teamPriorTaxYears(save: SaveHandle, teamId: string, season: number, window = 4): PriorTaxYears {
  return priorTaxYears(savedApronHistory(save, teamId, { to: season }), season, window);
}

/** User ruling: above the Second Apron in 2+ of the previous 4 seasons (frozen-pick "drop to #30" prerequisite). */
export function teamSecondApronPenalty(save: SaveHandle, teamId: string, season: number): SecondApronPenaltyCheck {
  return secondApronPenaltyCheck(savedApronHistory(save, teamId, { from: season - 4, to: season }), season);
}
