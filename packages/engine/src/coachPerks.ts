import type { GameState, PlayerState, TeamState } from './gameState.js';
import { attr } from './gameState.js';

/**
 * COACH-4 skill tree: catalog and in-game perk hooks.
 *
 * Input is the optional `env.coachPerks` (per side, perk -> tier 1 Bronze / 2 Silver / 3 Gold), precomputed by the
 * server once per game from persisted coach progression. Like the atmosphere and playoff effects, every hook scales
 * an existing probability or drain value and never adds or removes an RNG draw, so a game without perks is
 * byte-identical (golden fixture unchanged). All magnitudes are GAME conventions, capped here at the Gold value.
 */
export const COACH_PERK_IDS = [
  'PACE_AND_SPACE', 'PNR_SURGEON', 'MISMATCH_HUNTER', 'HALF_COURT_EXECUTIONER',
  'COVERAGE_CHAMELEON', 'PAINT_FORTRESS', 'PASSING_LANE_HAWKS', 'CLOSEOUT_DISCIPLINE',
  'ATO_SAVANT', 'SERIES_CHESSMASTER', 'IRON_LUNGS', 'LATE_GAME_POISE',
  'ROOKIE_ACCELERATOR', 'SHOT_DOCTOR', 'BADGE_FORGER', 'LOCKER_ROOM_ZEN',
] as const;
export type CoachPerkId = (typeof COACH_PERK_IDS)[number];
export type CoachPerkTier = 1 | 2 | 3;
export type CoachPerkTiers = Partial<Record<CoachPerkId, CoachPerkTier>>;
export type CoachPerkBranch = 'OFFENSIVE_ARCHITECT' | 'DEFENSIVE_COORDINATOR' | 'SIDELINE_TACTICIAN' | 'PLAYER_WHISPERER';

export const COACH_PERK_BRANCH: Readonly<Record<CoachPerkId, CoachPerkBranch>> = {
  PACE_AND_SPACE: 'OFFENSIVE_ARCHITECT', PNR_SURGEON: 'OFFENSIVE_ARCHITECT', MISMATCH_HUNTER: 'OFFENSIVE_ARCHITECT', HALF_COURT_EXECUTIONER: 'OFFENSIVE_ARCHITECT',
  COVERAGE_CHAMELEON: 'DEFENSIVE_COORDINATOR', PAINT_FORTRESS: 'DEFENSIVE_COORDINATOR', PASSING_LANE_HAWKS: 'DEFENSIVE_COORDINATOR', CLOSEOUT_DISCIPLINE: 'DEFENSIVE_COORDINATOR',
  ATO_SAVANT: 'SIDELINE_TACTICIAN', SERIES_CHESSMASTER: 'SIDELINE_TACTICIAN', IRON_LUNGS: 'SIDELINE_TACTICIAN', LATE_GAME_POISE: 'SIDELINE_TACTICIAN',
  ROOKIE_ACCELERATOR: 'PLAYER_WHISPERER', SHOT_DOCTOR: 'PLAYER_WHISPERER', BADGE_FORGER: 'PLAYER_WHISPERER', LOCKER_ROOM_ZEN: 'PLAYER_WHISPERER',
};

/** Perks with no truthful model to act on. They are listed but can never be unlocked (no silently active labels). */
export const UNSUPPORTED_COACH_PERKS: Readonly<Partial<Record<CoachPerkId, string>>> = {
  BADGE_FORGER: 'Phase 9 badges are derived from attributes; there is no badge XP or upgrade mechanic to discount.',
};

/** GAME per-tier magnitudes, index 0 = Bronze, 2 = Gold (the cap). */
export const COACH_PERK_EFFECTS = {
  /** Logit on 3PT makes when >= 4 on-court shooters (catch-and-shoot >= spacerCatchShoot). */
  paceSpaceThreeLogit: [0.02, 0.035, 0.05],
  spacerCatchShoot: 65,
  spacersRequired: 4,
  /** Logit on every PnR shot (handler, roller and outlet). */
  pnrSurgeonLogit: [0.015, 0.025, 0.035],
  /** Turnover multiplier on hunted-mismatch PnR possessions. */
  mismatchTurnoverFactor: [0.95, 0.92, 0.88],
  /** Share of the late-shot-clock rushed penalty removed in playoff games. */
  halfCourtRushedRelief: [0.15, 0.3, 0.45],
  /** Defense: logit on RIM/PAINT makes (no foul-rate term). */
  /** Multiplier on the familiarity cost of changed schemes (applied by the server to env.familiarity). */
  chameleonFamiliarityFactor: [0.75, 0.6, 0.45],
  paintFortressLogit: [-0.015, -0.025, -0.035],
  /** Defense: turnover multiplier and stolen-share bonus (no extra fouls or defensive-position cost). */
  passingLaneTurnoverFactor: [1.02, 1.035, 1.05],
  passingLaneStealShare: [0.02, 0.03, 0.04],
  /** Defense: logit on 3PT shooting fouls and on 3PT makes. */
  closeoutFoulLogit: [-0.06, -0.1, -0.15],
  closeoutMakeLogit: [-0.01, -0.015, -0.02],
  /** Logit on the P9-4 after-timeout target's shot. */
  atoLogit: [0.04, 0.07, 0.1],
  /** Offense logit in playoff Games 3-7 (server includes the perk only from Game 3). */
  chessLogit: [0.01, 0.02, 0.03],
  /** Playoff stamina drain multiplier for 38+ minute targets in a <= 8-man rotation. */
  ironLungsDrainFactor: [0.96, 0.93, 0.9],
  ironLungsMinTarget: 38,
  ironLungsMaxRotation: 8,
  /** Clutch-window turnover multiplier. */
  poiseTurnoverFactor: [0.95, 0.91, 0.87],
  /** P10-9 training speed for players age <= 23 (spec values). */
  rookieAcceleratorSpeed: [1.15, 1.25, 1.35],
  rookieAcceleratorMaxAge: 23,
  /** P10-9 CATCH_SHOOT_3 training speed, including its freeThrow component. */
  shotDoctorSpeed: [1.1, 1.15, 1.2],
  /** Extra training ceiling on saved catchShoot3/freeThrow potential only; never accumulated into potential. */
  shotDoctorCeiling: [1, 2, 3],
  /** Weekly morale decay multiplier (reduced minutes, bench roles, losing). */
  lockerRoomZenDecay: [0.9, 0.8, 0.7],
} as const;

export function perkTier(tiers: CoachPerkTiers | undefined, id: CoachPerkId): 0 | CoachPerkTier {
  const t = tiers?.[id];
  return t === 1 || t === 2 || t === 3 ? t : 0;
}
/** Tier value lookup; `none` when the perk is absent. */
export function perkValue(tiers: CoachPerkTiers | undefined, id: CoachPerkId, values: readonly number[], none: number): number {
  const t = perkTier(tiers, id);
  return t === 0 ? none : values[t - 1]!;
}

const E = COACH_PERK_EFFECTS;
function tiersOf(s: GameState, t: TeamState): CoachPerkTiers | undefined {
  const p = s.input.env.coachPerks;
  return p ? (t === s.teams[0] ? p.home : p.away) : undefined;
}
const clutchWindow = (s: GameState, offense: TeamState, defense: TeamState) => s.period >= 4 && s.clock <= 3000 && Math.abs(offense.log.pts - defense.log.pts) <= 5;

/** Turnover multiplier: offense Mismatch Hunter / Late-Game Poise, defense Passing Lane Hawks. */
export function perkTurnoverFactor(s: GameState, offense: TeamState, defense: TeamState, hunted: boolean): number {
  if (!s.input.env.coachPerks) return 1;
  const o = tiersOf(s, offense), d = tiersOf(s, defense);
  let f = perkValue(d, 'PASSING_LANE_HAWKS', E.passingLaneTurnoverFactor, 1);
  if (hunted) f *= perkValue(o, 'MISMATCH_HUNTER', E.mismatchTurnoverFactor, 1);
  if (perkTier(o, 'LATE_GAME_POISE') && clutchWindow(s, offense, defense)) f *= perkValue(o, 'LATE_GAME_POISE', E.poiseTurnoverFactor, 1);
  return f;
}
export function perkStealShare(s: GameState, defense: TeamState): number {
  return s.input.env.coachPerks ? perkValue(tiersOf(s, defense), 'PASSING_LANE_HAWKS', E.passingLaneStealShare, 0) : 0;
}
/** Logit on 3PT shooting fouls (defense Closeout Discipline). */
export function perkShootingFoulLogit(s: GameState, defense: TeamState, isThree: boolean): number {
  return isThree && s.input.env.coachPerks ? perkValue(tiersOf(s, defense), 'CLOSEOUT_DISCIPLINE', E.closeoutFoulLogit, 0) : 0;
}
/** Multiplier on the late-shot-clock rushed penalty (Half-Court Executioner, playoffs only). */
export function perkRushedFactor(s: GameState, offense: TeamState): number {
  return s.input.env.playoffs && s.input.env.coachPerks ? 1 - perkValue(tiersOf(s, offense), 'HALF_COURT_EXECUTIONER', E.halfCourtRushedRelief, 0) : 1;
}
/** Combined make logit from both benches' perks. */
export function perkMakeLogit(s: GameState, offense: TeamState, defense: TeamState, action: string, zoneIndex: number, ato: boolean): number {
  if (!s.input.env.coachPerks) return 0;
  const o = tiersOf(s, offense), d = tiersOf(s, defense);
  let l = 0;
  if (zoneIndex === 3) {
    l += perkValue(d, 'CLOSEOUT_DISCIPLINE', E.closeoutMakeLogit, 0);
    if (perkTier(o, 'PACE_AND_SPACE')) {
      let spacers = 0;
      for (let i = 0; i < offense.court.length; i++) if (attr(offense.court[i]!, 'catchShoot3') >= E.spacerCatchShoot) spacers++;
      if (spacers >= E.spacersRequired) l += perkValue(o, 'PACE_AND_SPACE', E.paceSpaceThreeLogit, 0);
    }
  } else if (zoneIndex < 2) l += perkValue(d, 'PAINT_FORTRESS', E.paintFortressLogit, 0);
  if (action === 'PNR') l += perkValue(o, 'PNR_SURGEON', E.pnrSurgeonLogit, 0);
  if (ato) l += perkValue(o, 'ATO_SAVANT', E.atoLogit, 0);
  if (s.input.env.playoffs) l += perkValue(o, 'SERIES_CHESSMASTER', E.chessLogit, 0);
  return l;
}
/** Playoff stamina drain multiplier for heavy-minute players in a short rotation (Iron Lungs). */
export function perkDrainFactor(s: GameState, team: TeamState, p: PlayerState): number {
  if (!s.input.env.playoffs || !s.input.env.coachPerks || p.target < E.ironLungsMinTarget) return 1;
  const t = tiersOf(s, team);
  if (!perkTier(t, 'IRON_LUNGS')) return 1;
  let rotation = 0;
  for (let i = 0; i < team.players.length; i++) if (team.players[i]!.target > 0) rotation++;
  return rotation <= E.ironLungsMaxRotation ? perkValue(t, 'IRON_LUNGS', E.ironLungsDrainFactor, 1) : 1;
}
