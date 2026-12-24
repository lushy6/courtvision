import { clamp } from '@nba/core';
import { effective, type PlayerState, type TeamState } from './gameState.js';
import { PlayerBadgeBit as Badge } from './playerBadges.js';

export type Action = 'TRANSITION' | 'PUTBACK' | 'POST' | 'DRIVE' | 'PERIMETER' | 'PNR' | 'OFF_BALL_SCREEN' | 'HANDOFF';
type Hunt = NonNullable<TeamState['view']['tactics']['pnrHuntPolicy']>;
type Coverage = NonNullable<TeamState['view']['tactics']['pnrCoverageScheme']>;

// All helpers scan the existing five-player court or return scalars/references.
// No badge arrays, callbacks, temporary context records or per-chance compilation.
function onCourtBadge(team: TeamState, badge: Badge): boolean {
  for (let i = 0; i < team.court.length; i++) if ((team.court[i]!.badgeMask & badge) !== 0) return true;
  return false;
}

export function coverageStaminaMultiplier(coverage: Coverage | undefined): number {
  return coverage === 'SWITCH_ALL' ? 1.12 : coverage === 'BLITZ_AND_RECOVER' ? 1.25 : coverage === 'HIGH_HEDGE' ? 1.16 : coverage === 'ICE_SIDE_PNR' ? 1.08 : 1;
}

export function selectHuntTarget(defense: TeamState, policy: Hunt | undefined): PlayerState | undefined {
  if (!policy || policy === 'NONE') return undefined;
  let target: PlayerState | undefined;
  let best = -Infinity;
  for (let i = 0; i < defense.court.length; i++) {
    const p = defense.court[i]!;
    const big = p.view.heightIn >= 81 || p.view.positions.includes('PF') || p.view.positions.includes('C');
    if (policy === 'WEAKEST_PERIMETER_DEFENDER' && big) continue;
    if (policy === 'SLOW_FOOTED_BIG' && !big) continue;
    if (policy === 'PLAYER_IN_FOUL_TROUBLE' && p.log.pf < 3) continue;
    const value = policy === 'WEAKEST_PERIMETER_DEFENDER' ? -effective(p, 'perimeterContest')
      : policy === 'SLOW_FOOTED_BIG' ? -0.6 * effective(p, 'lateralQuickness') - 0.4 * effective(p, 'speed') : p.log.pf;
    if (value > best || value === best && p.view.playerId < target!.view.playerId) { best = value; target = p; }
  }
  return target;
}

export function actionWeight(action: Action, p: PlayerState): number {
  switch (action) {
    case 'POST': return 0.12 * (0.5 + effective(p, 'postScoring') / 100);
    // Item 7 blends (GAME convention): DRIVE = 0.5 ballHandling + 0.5 rimFinishing; PERIMETER = 0.6 catchShoot3 + 0.4 midRange.
    case 'DRIVE': return 0.25 * (0.5 + (0.5 * effective(p, 'ballHandling') + 0.5 * effective(p, 'rimFinishing')) / 100);
    case 'PERIMETER': return 0.26 * (0.5 + (0.6 * effective(p, 'catchShoot3') + 0.4 * effective(p, 'midRange')) / 100)
      * ((p.badgeMask & Badge.MICROWAVE_SCORER) !== 0 && p.consecutiveMakes > 0 ? 1.25 : 1);
    case 'PNR': return 0.22 * (0.5 + effective(p, 'playmaking') / 100);
    case 'OFF_BALL_SCREEN': return 0.09 * (0.5 + effective(p, 'offBallMovement') / 100)
      * ((p.badgeMask & Badge.MOVEMENT_SHOOTER) !== 0 ? 1.18 : 1);
    case 'HANDOFF': return 0.06 * (0.5 + effective(p, 'catchShoot3') / 100);
    default: return 0;
  }
}

export function pnrRollWeight(roller: PlayerState, defense: TeamState): number {
  return 0.28 * ((roller.badgeMask & Badge.RIM_RUNNING_LOB_THREAT) !== 0 ? 1.15 : 1)
    * (defense.view.tactics.pnrCoverageScheme === 'BLITZ_AND_RECOVER' ? 1.4 : defense.view.tactics.pnrCoverageScheme === 'HIGH_HEDGE' ? 1.2 : 1);
}

export function pnrCornerWeight(defense: TeamState, lobGravity: boolean): number {
  return 0.22 * (lobGravity ? 1.15 : 1) * (defense.view.tactics.pnrCoverageScheme === 'BLITZ_AND_RECOVER' ? 1.55 : defense.view.tactics.pnrCoverageScheme === 'HIGH_HEDGE' ? 1.15 : 1);
}

export function initiationDelay(action: Action, defender: PlayerState): number {
  return action !== 'TRANSITION' && action !== 'PUTBACK' && (defender.badgeMask & Badge.POINT_OF_ATTACK_PEST) !== 0 ? 12 : 0;
}

export function turnoverBonus(action: Action, defender: PlayerState, defense: TeamState): number {
  return ((defender.badgeMask & Badge.POINT_OF_ATTACK_PEST) !== 0 ? 0.022 : 0)
    + (action === 'PNR' ? defense.view.tactics.pnrCoverageScheme === 'BLITZ_AND_RECOVER' ? 0.04 : defense.view.tactics.pnrCoverageScheme === 'HIGH_HEDGE' ? 0.02 : 0 : 0);
}

/** Unnormalized shot mix; MID is the low-EV proxy until spatial shot quality exists. */
export function zoneWeight(zone: number, action: Action, p: PlayerState, offense: TeamState, defense: TeamState, corner: boolean, roll: boolean, threePointTendencyMultiplier: number): number {
  if (corner) return zone === 3 ? 1 : 0;
  const perimeter = action === 'PERIMETER' || action === 'OFF_BALL_SCREEN' || action === 'HANDOFF';
  const factor = perimeter ? 1.45 : action === 'POST' ? 0.35 : action === 'PUTBACK' || roll ? 0.15 : 0.5;
  const three = clamp((p.view.threePointTendency + offense.view.tactics.threePointBias) * factor * threePointTendencyMultiplier, 0, 1);
  let weight = zone === 3 ? three : (1 - three) * (action === 'POST'
    ? (zone === 0 ? 0.15 : zone === 1 ? 0.70 : 0.15)
    : perimeter ? (zone === 0 ? 0.25 : zone === 1 ? 0.20 : 0.55)
      : roll ? (zone === 0 ? 0.80 : zone === 1 ? 0.18 : 0.02)
        : (zone === 0 ? 0.60 : zone === 1 ? 0.28 : 0.12));
  if (zone === 2 && onCourtBadge(offense, Badge.FLOOR_GENERAL)) weight *= 0.85;
  if (action === 'PNR') {
    const coverage = defense.view.tactics.pnrCoverageScheme ?? 'DROP';
    if (coverage === 'DROP' && !roll) {
      if (zone >= 2) weight *= 1.12; // drop concedes pull-up jumpers
      if (zone === 2 && onCourtBadge(defense, Badge.DROP_COVERAGE_ANCHOR)) weight *= 1.06;
    }
    // PnR location is not stored yet: ICE uses the side-action assumption and
    // reduces the handler's middle/rim route while preserving the roller outlet.
    if (coverage === 'ICE_SIDE_PNR' && zone === 0 && !roll) weight *= 0.70;
    // GAME high hedge: meet the handler above the screen, allowing a short-roll recovery gap.
    // ICE instead takes away the side handler's route to the rim; it is a separate coverage.
    if (coverage === 'HIGH_HEDGE' && zone === 3 && !roll) weight *= 0.75;
  }
  return weight;
}

export function contestRating(base: number, action: Action, zone: number, shooter: PlayerState, defender: PlayerState, defense: TeamState, corner: boolean, lobGravity: boolean): number {
  let contest = base;
  // Closeout speed has no spatial state yet: contest strength is its bounded proxy.
  if (action === 'PNR' && corner && zone === 3 && lobGravity) contest *= 0.65;
  if (action === 'PNR' && defense.view.tactics.pnrCoverageScheme === 'SWITCH_ALL' && zone < 2) {
    contest -= Math.max(0, shooter.view.heightIn - defender.view.heightIn) * 1.5;
  }
  return clamp(contest, 0, 100);
}

export function makeProbability(base: number, zone: number, action: Action, p: PlayerState, offense: TeamState, defense: TeamState, _corner: boolean, _lobGravity: boolean): number {
  let probability = base;
  if (zone === 3 && (action === 'OFF_BALL_SCREEN' || action === 'HANDOFF') && (p.badgeMask & Badge.MOVEMENT_SHOOTER) !== 0) probability += 0.04;
  if ((p.badgeMask & Badge.MICROWAVE_SCORER) !== 0) probability += Math.min(p.consecutiveMakes, 3) * 0.025;
  if (onCourtBadge(offense, Badge.FLOOR_GENERAL)) {
    // +2 ORtg = +0.02 expected points/possession, not +2 percentage points.
    // Approximate 0.90 FGA opportunities per possession; free throws/OREBs and
    // better shot selection mean the final measured ORtg uplift needs calibration.
    probability += 0.02 / (0.90 * (zone === 3 ? 3 : 2));
  }
  const coverage = defense.view.tactics.pnrCoverageScheme ?? 'DROP';
  if (action === 'PNR' && coverage === 'DROP' && zone === 0) {
    probability -= 0.07;
    if (onCourtBadge(defense, Badge.DROP_COVERAGE_ANCHOR)) probability -= 0.08;
  }
  if (coverage === 'SWITCH_ALL' && zone === 3 && (action === 'PNR' || action === 'OFF_BALL_SCREEN' || action === 'HANDOFF')) probability -= 0.02;
  return clamp(probability, 0, 1);
}

/** Only call for an actual FGA: missed shooting-foul non-attempts retain the streak. */
export function recordFieldGoal(p: PlayerState, made: boolean): void {
  p.consecutiveMakes = made ? Math.min(3, p.consecutiveMakes + 1) : 0;
}
