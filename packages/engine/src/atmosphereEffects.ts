import type { GameState, PlayerState, TeamState } from './gameState.js';
import { attr } from './gameState.js';

/**
 * P14-2 team chemistry and P14-3 grudge-match atmosphere inside the possession model.
 *
 * Inputs are optional `env.chemistry` (0–100 per side, from the weekly P14-1 reducer) and `env.rivalryIntensity`
 * (0–100, the pair's rivalry ledger). Like the playoff effects, every modifier scales an existing probability or
 * drain value and never adds or removes an RNG draw, so a game without these inputs is byte-identical and the
 * golden fixture is unchanged. Magnitudes are clamped here (the compiled-context boundary): chemistry only acts
 * at the High (>= 80) / Fractured (<= 30) tiers and every factor is a fixed, small multiplier, which keeps
 * league ORtg inside the 112.0–116.5 band whatever chemistry the league carries.
 *
 * Not modelled: the spec's 1.75x technical-foul probability. The engine has no ordinary technical fouls (only the
 * roster-shortage technical), so there is nothing truthful to scale; the effect stays unavailable.
 */
export const CHEMISTRY_EFFECTS = {
  high: 80,
  fractured: 30,
  /** High: assist-to-pass conversion. */
  assistFactor: 1.035,
  /** High: unforced turnover rate. */
  turnoverFactor: 0.96,
  /** High defense: faster help rotations (logit on the shooter's make chance). */
  helpRotationLogit: -0.03,
  /** Fractured offense: 4th-quarter clutch FG%. */
  clutchMakeFactor: 0.95,
  /** Fractured SWITCH defense: switch communication breakdowns on PnR possessions (logit on the make chance). */
  switchBreakdownLogit: 0.06,
} as const;

export const RIVALRY_EFFECTS = {
  grudge: 70,
  /** Clutch road free throws for players with composure < 75. */
  roadClutchFtFactor: 0.97,
  composureBelow: 75,
  /** 4th-quarter stamina drain for each side's top-usage star. */
  starQ4DrainFactor: 0.9,
} as const;

const clamp100 = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? undefined : Math.min(100, Math.max(0, v)));
function chemistryOf(s: GameState, t: TeamState): number | undefined {
  const c = s.input.env.chemistry;
  if (!c) return undefined;
  return clamp100(t === s.teams[0] ? c.home : c.away);
}
const high = (s: GameState, t: TeamState) => (chemistryOf(s, t) ?? 0) >= CHEMISTRY_EFFECTS.high;
const fractured = (s: GameState, t: TeamState) => { const c = chemistryOf(s, t); return c !== undefined && c <= CHEMISTRY_EFFECTS.fractured; };
const grudge = (s: GameState) => (clamp100(s.input.env.rivalryIntensity) ?? 0) >= RIVALRY_EFFECTS.grudge;
const clutchWindow = (s: GameState, offense: TeamState, defense: TeamState) => s.period >= 4 && s.clock <= 3000 && Math.abs(offense.log.pts - defense.log.pts) <= 5;

export function chemistryAssistFactor(s: GameState, offense: TeamState): number {
  return high(s, offense) ? CHEMISTRY_EFFECTS.assistFactor : 1;
}
export function chemistryTurnoverFactor(s: GameState, offense: TeamState): number {
  return high(s, offense) ? CHEMISTRY_EFFECTS.turnoverFactor : 1;
}
/** Logit shift on a field-goal make from the defense's chemistry tier. */
export function chemistryDefenseLogit(s: GameState, defense: TeamState, action: string): number {
  if (!s.input.env.chemistry) return 0;
  if (high(s, defense)) return CHEMISTRY_EFFECTS.helpRotationLogit;
  if (action === 'PNR' && fractured(s, defense) && (defense.view.tactics.pnrCoverageScheme ?? 'DROP') === 'SWITCH_ALL') return CHEMISTRY_EFFECTS.switchBreakdownLogit;
  return 0;
}
export function chemistryClutchFactor(s: GameState, offense: TeamState, defense: TeamState): number {
  return fractured(s, offense) && clutchWindow(s, offense, defense) ? CHEMISTRY_EFFECTS.clutchMakeFactor : 1;
}
/** Grudge-match crowd: clutch free throws by low-composure road shooters. */
export function grudgeFreeThrowFactor(s: GameState, t: TeamState, shooter: PlayerState): number {
  if (!grudge(s) || t !== s.teams[1] || s.period < 4 || s.clock > 3000) return 1;
  const other = s.teams[0]!;
  if (Math.abs(t.log.pts - other.log.pts) > 5 || attr(shooter, 'composure') >= RIVALRY_EFFECTS.composureBelow) return 1;
  return RIVALRY_EFFECTS.roadClutchFtFactor;
}
/** Grudge-match adrenaline: each side's top-usage player drains 10% less stamina in the 4th quarter and OT. */
export function grudgeDrainFactor(s: GameState, team: TeamState, p: PlayerState): number {
  if (s.period < 4 || !grudge(s)) return 1;
  let top = 0;
  for (let i = 0; i < team.players.length; i++) top = Math.max(top, team.players[i]!.view.usage);
  return p.view.usage >= top ? RIVALRY_EFFECTS.starQ4DrainFactor : 1;
}
