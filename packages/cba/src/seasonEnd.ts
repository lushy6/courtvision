import type { Dollars } from '@nba/core';
import type { LeagueFinancials } from './financials.js';
import { isRepeaterTaxpayer, luxuryTax, type TaxHistory } from './tax.js';

/**
 * Last-day-of-regular-season accounting (docs/research/02 §1.7, §2.2 #6–8):
 * luxury tax bill, salary-floor shortfall and the 2nd-apron frozen-pick lifecycle.
 */

/** A frozen 1st-round pick is 7 drafts out: finishing 2025-26 above the 2nd apron freezes 2033. */
export const FROZEN_PICK_OFFSET = 7;

/**
 * Draft year of the first-round pick frozen by finishing season `season` (START-year label) above the
 * Second Apron: `season + 1 + FROZEN_PICK_OFFSET`, i.e. `Y + 8` in this codebase's labels.
 *
 * PROVISIONAL, needs user review (standing policy A7). CBA Art. VII §2(f)(2)(i) (printed p.196 / PDF
 * p.220) maps cap year 2024-25 to the 2032 pick. This codebase labels a season by its START year
 * (`seasonLabel(2024)` is "2024-25"), so the source mapping is `2024 + 8`. User ruling B8 says
 * "season + 7", which matches the source only when a season is labelled by its END year (2025 + 7).
 */
export function frozenPickDraftYear(season: number): number {
  return season + 1 + FROZEN_PICK_OFFSET;
}

export type FrozenPickStatus = 'FROZEN' | 'UNFROZEN' | 'MOVED_TO_END';

export interface FrozenPick {
  teamId: string;
  draftYear: number;
  /** Season (start year) whose finish above the 2nd apron froze the pick. */
  triggerSeason: number;
  status: FrozenPickStatus;
}

/** Season (start year) → finished above the 2nd apron. */
export type Apron2History = Readonly<Record<number, boolean>>;

export interface SeasonEndInput {
  teamId: string;
  season: number;
  /** Team Salary on the last day of the regular season. */
  salary: Dollars;
  lf: LeagueFinancials;
  taxHistory: TaxHistory;
  apron2History: Apron2History;
  frozenPicks: readonly FrozenPick[];
}

export interface TeamSeasonSnapshot {
  teamId: string;
  season: number;
  endOfSeasonSalary: Dollars;
  isRepeater: boolean;
  taxBill: Dollars;
  paidTax: boolean;
  aboveApron2: boolean;
  /** Paid to the team's players when salary ends below the floor. */
  floorShortfall: Dollars;
}

export interface SeasonEndResult {
  snapshot: TeamSeasonSnapshot;
  /** All of the team's frozen picks after this season, including a newly frozen one. */
  frozenPicks: FrozenPick[];
}

export function endOfRegularSeason(input: SeasonEndInput): SeasonEndResult {
  const { teamId, season, salary, lf } = input;
  const isRepeater = isRepeaterTaxpayer(input.taxHistory, season);
  const taxBill = luxuryTax(salary, lf, isRepeater);
  const aboveApron2 = salary > lf.apron2;
  const history: Apron2History = { ...input.apron2History, [season]: aboveApron2 };

  const frozenPicks: FrozenPick[] = input.frozenPicks.map((fp) => {
    if (fp.status !== 'FROZEN') return { ...fp };
    // The four seasons after the trigger decide the pick's fate.
    let above = 0;
    let below = 0;
    for (let s = fp.triggerSeason + 1; s <= fp.triggerSeason + 4 && s <= season; s++) {
      if (history[s] === true) above++;
      else if (history[s] === false) below++;
    }
    if (below >= 3 || (season >= fp.triggerSeason + 4 && above < 2)) return { ...fp, status: 'UNFROZEN' };
    if (above >= 2) return { ...fp, status: 'MOVED_TO_END' };
    return { ...fp };
  });

  if (aboveApron2) {
    const draftYear = frozenPickDraftYear(season);
    if (!frozenPicks.some((fp) => fp.draftYear === draftYear)) {
      frozenPicks.push({ teamId, draftYear, triggerSeason: season, status: 'FROZEN' });
    }
  }

  return {
    snapshot: {
      teamId,
      season,
      endOfSeasonSalary: salary,
      isRepeater,
      taxBill,
      paidTax: taxBill > 0,
      aboveApron2,
      floorShortfall: Math.max(0, lf.floor - salary),
    },
    frozenPicks,
  };
}

/** Frozen picks cannot be traded; MOVED_TO_END picks also stay untradable. */
export function isPickFrozen(frozenPicks: readonly FrozenPick[], teamId: string, draftYear: number): boolean {
  return frozenPicks.some((fp) => fp.teamId === teamId && fp.draftYear === draftYear && fp.status !== 'UNFROZEN');
}
