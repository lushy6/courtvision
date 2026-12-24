import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';
import type { TaxHistory } from './tax.js';

/**
 * End-of-season apron history (docs/research/02 §1.5, §1.7, §2.2 #8).
 *
 * Each team's Team Salary at the end of the regular season is classified once into the highest line it
 * finished above. Every line uses a strict "above", matching `luxuryTax` (a salary exactly at the tax line
 * owes nothing) and `classifyCapStatus` (a team exactly at an apron is not above it).
 *
 * Seasons that are absent from a history (before the save, or without a saved assessment) count as
 * `NONE`: not in the tax and not above either apron. Real pre-save history is never assumed.
 */
export const APRON_STATUSES = ['NONE', 'TAX', 'FIRST_APRON', 'SECOND_APRON'] as const;
export type ApronStatus = (typeof APRON_STATUSES)[number];

/** Season (start year) → the line the team finished above. Missing seasons mean `NONE`. */
export type ApronHistory = Readonly<Record<number, ApronStatus>>;

export function seasonApronStatus(salary: Dollars, lf: Pick<LeagueFinancials, 'tax' | 'apron1' | 'apron2'>): ApronStatus {
  if (salary > lf.apron2) return 'SECOND_APRON';
  if (salary > lf.apron1) return 'FIRST_APRON';
  if (salary > lf.tax) return 'TAX';
  return 'NONE';
}

/** Every status other than `NONE` finished above the tax line, so it paid tax. */
export const isTaxStatus = (status: ApronStatus | undefined): boolean => status !== undefined && status !== 'NONE';

/** Repeater-style tax history derived from the apron history (the one source of saved tax history). */
export function taxHistoryFromApronHistory(history: ApronHistory): TaxHistory {
  return Object.fromEntries(Object.entries(history).map(([season, status]) => [Number(season), isTaxStatus(status)]));
}

export interface PriorTaxYears {
  /** Seasons in the tax among the previous `window` seasons (the current season excluded). */
  total: number;
  /** Consecutive seasons in the tax counting back from `season - 1`; stops at the first non-tax season. */
  streak: number;
  window: number;
}

/**
 * Tax years before `season`. `streak` is not limited to the window: it keeps counting back through
 * the saved history until it meets a season that was not in the tax (or was not saved).
 */
export function priorTaxYears(history: ApronHistory, season: number, window = 4): PriorTaxYears {
  if (!Number.isInteger(window) || window < 0) throw new RangeError(`Invalid tax-history window: ${window}.`);
  let total = 0;
  for (let s = season - window; s < season; s++) if (isTaxStatus(history[s])) total++;
  let streak = 0;
  while (isTaxStatus(history[season - 1 - streak])) streak++;
  return { total, streak, window };
}

/**
 * USER RULING (2026-11-07, citation unverified): the frozen-pick "drop to #30" penalty requires the team
 * to have finished above the Second Apron in at least 2 of the previous 4 seasons.
 */
export const SECOND_APRON_PENALTY_WINDOW = 4;
export const SECOND_APRON_PENALTY_MIN_SEASONS = 2;

export interface SecondApronPenaltyCheck {
  /** Seasons that finished above the Second Apron among the previous `window` seasons. */
  seasonsAbove: number[];
  window: number;
  /** `seasonsAbove.length >= SECOND_APRON_PENALTY_MIN_SEASONS`. */
  penalty: boolean;
}

/** Whether the team finished above the Second Apron in 2+ of the 4 seasons before `season`. */
export function secondApronPenaltyCheck(history: ApronHistory, season: number): SecondApronPenaltyCheck {
  const seasonsAbove: number[] = [];
  for (let s = season - SECOND_APRON_PENALTY_WINDOW; s < season; s++) if (history[s] === 'SECOND_APRON') seasonsAbove.push(s);
  return { seasonsAbove, window: SECOND_APRON_PENALTY_WINDOW, penalty: seasonsAbove.length >= SECOND_APRON_PENALTY_MIN_SEASONS };
}
