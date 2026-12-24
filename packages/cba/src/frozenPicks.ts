import type { ApronHistory } from './apronHistory.js';
import { frozenPickDraftYear } from './seasonEnd.js';

/**
 * CBA Article VII §2(f) (User ruling B8): Second Apron frozen pick lifecycle.
 *
 * Freeze: Finishing season Y (START-year label) strictly above the Second Apron freezes the
 * team's first-round pick in draft Y + 8 (`frozenPickDraftYear`). PROVISIONAL, needs user
 * review: B8 says "Y + 7", which is the same draft only under END-year season labels
 * (§2(f)(2)(i): cap year 2024-25 → 2032 pick).
 *
 * Evaluation window: seasons Y + 1 .. Y + 4.
 * - Drop to #30: finishing above the Second Apron in 2 of those 4 seasons permanently
 *   locks the pick to #30 (untradeable).
 * - Unfreeze: three proven below-apron seasons make 2-of-4 impossible. Missing elapsed
 *   seasons remain unknown, including after the window ends; they cannot establish an unfreeze.
 */

export const FROZEN_PICK_WINDOW = 4;
export const FROZEN_PICK_PENALTY_THRESHOLD = 2;

export type FrozenPickOutcome = 'FROZEN' | 'MOVED_TO_END' | 'UNFROZEN';

export interface FrozenPickEvaluation {
  outcome: FrozenPickOutcome;
  triggerSeason: number;
  draftYear: number;
  windowSeasons: number[];
  seasonsAbove: number[];
  seasonsBelow: number[];
  /** Elapsed evaluation seasons with no saved apron assessment; never counted as below. */
  unknownSeasons: number[];
  remainingSeasons: number[];
  reason: string;
}

/**
 * Evaluates the status of a frozen pick with trigger season `triggerSeason`
 * as of `currentSeason` (the season just closed).
 */
export function evaluateFrozenPickLifecycle(
  history: ApronHistory,
  triggerSeason: number,
  currentSeason: number,
): FrozenPickEvaluation {
  const draftYear = frozenPickDraftYear(triggerSeason);
  const windowSeasons: number[] = [];
  for (let s = triggerSeason + 1; s <= triggerSeason + FROZEN_PICK_WINDOW; s++) {
    windowSeasons.push(s);
  }
  const seasonsAbove: number[] = [];
  const seasonsBelow: number[] = [];
  const unknownSeasons: number[] = [];
  const remainingSeasons: number[] = [];

  for (const s of windowSeasons) {
    if (s <= currentSeason) {
      if (history[s] === 'SECOND_APRON') {
        seasonsAbove.push(s);
      } else if (history[s] === undefined) {
        unknownSeasons.push(s);
      } else {
        seasonsBelow.push(s);
      }
    } else {
      remainingSeasons.push(s);
    }
  }

  // Drop to #30: 2 of the 4 seasons above Second Apron
  if (seasonsAbove.length >= FROZEN_PICK_PENALTY_THRESHOLD) {
    return {
      outcome: 'MOVED_TO_END',
      triggerSeason,
      draftYear,
      windowSeasons,
      seasonsAbove,
      seasonsBelow,
      unknownSeasons,
      remainingSeasons,
      reason: `Finished above Second Apron in ${seasonsAbove.length} of ${FROZEN_PICK_WINDOW} evaluation seasons (${seasonsAbove.join(', ')}); permanently locked to #30.`,
    };
  }

  // Unknown elapsed years may still prove above; only recorded below years eliminate that possibility.
  if (seasonsAbove.length + unknownSeasons.length + remainingSeasons.length < FROZEN_PICK_PENALTY_THRESHOLD) {
    return {
      outcome: 'UNFROZEN',
      triggerSeason,
      draftYear,
      windowSeasons,
      seasonsAbove,
      seasonsBelow,
      unknownSeasons,
      remainingSeasons,
      reason: `Finished below Second Apron in ${seasonsBelow.length} evaluation seasons; 2-of-4 penalty can no longer be reached. Pick is unfrozen.`,
    };
  }

  // Undecided: two above remain possible, whether through future seasons or missing evidence.
  return {
    outcome: 'FROZEN',
    triggerSeason,
    draftYear,
    windowSeasons,
    seasonsAbove,
    seasonsBelow,
    unknownSeasons,
    remainingSeasons,
    reason: unknownSeasons.length
      ? `Missing apron assessments for evaluation seasons ${unknownSeasons.join(', ')}; pick remains frozen until saved evidence establishes two above or three below the Second Apron.`
      : `Evaluation window in progress (${seasonsAbove.length} above, ${seasonsBelow.length} below, ${remainingSeasons.length} remaining); pick remains frozen.`,
  };
}
