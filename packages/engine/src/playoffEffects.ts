import type { GameState, PlayerState, TeamState } from './gameState.js';

/**
 * P11-4c playoff basketball inside the possession model. Active only when `input.env.playoffs === true`
 * (set by the server for playoff and play-in games). Every effect scales an existing probability or weight,
 * so a regular-season game makes the identical RNG draws with identical values: regular-season results,
 * calibration and the golden fixture are unchanged.
 */
export const PLAYOFF_EFFECTS = {
  /** Transition chance after steals / defensive rebounds (defenses sprint back). */
  transitionFactor: 0.75,
  /** Isolation-type actions (PERIMETER, DRIVE) for the top-usage player on the floor. */
  starIsoFactor: 1.15,
  /** Mid-range share of half-court zone selection; more when the shot clock is late. */
  midFactor: 1.08,
  lateClockMidFactor: 1.35,
  lateClockDs: 80,
  /** Logit shifts: tougher contested paint finishing, fewer shooting-foul whistles. */
  insideMakeLogit: -0.05,
  shootingFoulLogit: -0.10,
  /** Offensive-rebound crash weight. */
  offReboundFactor: 1.10,
} as const;

export const isPlayoffGame = (s: GameState): boolean => s.input.env.playoffs === true;

export function transitionFactor(s: GameState): number {
  return isPlayoffGame(s) ? PLAYOFF_EFFECTS.transitionFactor : 1;
}

/** Star-iso emphasis: only for the highest-usage player on the floor (ties count). */
export function isoActionFactor(s: GameState, offense: TeamState | undefined, p: PlayerState, action: string): number {
  if (!offense || !isPlayoffGame(s) || (action !== 'PERIMETER' && action !== 'DRIVE')) return 1;
  let top = 0;
  for (let i = 0; i < offense.court.length; i++) top = Math.max(top, offense.court[i]!.view.usage);
  return p.view.usage >= top ? PLAYOFF_EFFECTS.starIsoFactor : 1;
}

export function midZoneFactor(s: GameState, zoneIndex: number): number {
  if (zoneIndex !== 2 || !isPlayoffGame(s)) return 1;
  return s.shotClock < PLAYOFF_EFFECTS.lateClockDs ? PLAYOFF_EFFECTS.lateClockMidFactor : PLAYOFF_EFFECTS.midFactor;
}

export function insideMakeLogit(s: GameState, inside: boolean): number {
  return inside && isPlayoffGame(s) ? PLAYOFF_EFFECTS.insideMakeLogit : 0;
}

export function shootingFoulLogit(s: GameState): number {
  return isPlayoffGame(s) ? PLAYOFF_EFFECTS.shootingFoulLogit : 0;
}

export function offReboundFactor(s: GameState): number {
  return isPlayoffGame(s) ? PLAYOFF_EFFECTS.offReboundFactor : 1;
}
