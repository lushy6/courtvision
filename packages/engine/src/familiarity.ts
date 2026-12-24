import type { GameState, TeamState } from './gameState.js';

/**
 * Wave 2: a team playing schemes it has not settled into turns the ball over a little more and defends a little worse.
 * The server computes `env.familiarity` (0..1, 1 = everything is new) before tipoff; absent or 0 adds exactly 0 and
 * never changes an RNG draw. Magnitudes are at 1 and deliberately small: about half a point of net rating per 100
 * at full cost, so planning each game is not punished for changing things.
 */
export const FAMILIARITY_EFFECTS = { turnover: 0.002, opponentMakeLogit: 0.007 } as const;

export function unfamiliarityOf(s: GameState, t: TeamState): number {
  const f = s.input.env.familiarity;
  return f ? (t === s.teams[0] ? f.home : f.away) ?? 0 : 0;
}
