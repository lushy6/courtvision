import { clamp, sigmoid } from '@nba/core';
import type { ShotZone } from './gameTypes.js';
import { advance, effective, emit, score, stat, z, type GameState, type PlayerState, type TeamState } from './gameState.js';
import { rotate } from './gameLineups.js';
import { foul, freeThrows, inPenalty, rebound } from './gameRules.js';
import { prepareClutchChance, touchInbound, isTwoForOne, shouldIntentionallyFoulUpThree } from './clutchRuntime.js';
import { actionWeight, contestRating, coverageStaminaMultiplier, initiationDelay, makeProbability, pnrCornerWeight,
  pnrRollWeight, recordFieldGoal, selectHuntTarget, turnoverBonus, zoneWeight, type Action } from './possessionTactics.js';
import { PlayerBadgeBit } from './playerBadges.js';
import { insideMakeLogit, isoActionFactor, midZoneFactor, shootingFoulLogit, transitionFactor } from './playoffEffects.js';
import { chemistryAssistFactor, chemistryClutchFactor, chemistryDefenseLogit, chemistryTurnoverFactor } from './atmosphereEffects.js';
import { FAMILIARITY_EFFECTS, unfamiliarityOf } from './familiarity.js';
import { perkMakeLogit, perkRushedFactor, perkShootingFoulLogit, perkStealShare, perkTurnoverFactor } from './coachPerks.js';
import { exposureLevel, HALF_COURT_ACTIONS as halfCourtActions, nextExposure, SCHEME_EFFECTS, schemeMakeLogit, schemeTurnoverBonus } from './schemeTactics.js';

// The versioned profile (s.profile) is selected by ratings source; provider-specific fit is recorded in docs/experiments.md.
const zones: ShotZone[] = ['RIM', 'PAINT', 'MID', 'THREE'];
const blockIntercept = [-2.09, -2.20, -3.48, -4.60];

/**
 * Late-game intentional fouling by the trailing defense, work-queue Item 7 (GAME convention). Clocks are in deciseconds; `deficit`
 * is the defense's score minus the offense's (negative = the defense trails).
 * - Trailing by 1–3: foul only when `clock < shotClock + 40` (the offense could otherwise run the game clock
 *   out). With 38.0 s on the game clock and 24.0 s on the shot clock, the defense defends.
 * - Trailing by 4–8: foul from `clock <= 500` (50.0 s).
 * Both apply in the fourth period and overtime. The leading-by-three foul is the separate Phase 9 clutch
 * policy (`shouldIntentionallyFoulUpThree`); the two windows never overlap because one needs the defense behind.
 */
export const INTENTIONAL_FOUL = { closeMax: 3, closeShotClockMarginDs: 40, wideMax: 8, wideClockDs: 500 } as const;

export function intentionalFoul(state: { period: number; clock: number; shotClock: number; deficit: number }): boolean {
  const F = INTENTIONAL_FOUL;
  const behind = -state.deficit;
  if (state.period < 4 || behind < 1 || behind > F.wideMax) return false;
  if (behind <= F.closeMax) return state.clock < state.shotClock + F.closeShotClockMarginDs;
  return state.clock <= F.wideClockDs;
}

function selectAction(s: GameState, p: PlayerState, offense: TeamState, defense: TeamState): Action {
  const transition = (s.source === 'STEAL' ? 0.60 : s.source === 'DREB' ? 0.22 : 0) * transitionFactor(s)
    * offense.scheme.ownTransition * defense.scheme.oppTransition;
  if (transition > 0 && s.rng.chance(clamp(transition + 0.03 * z(effective(p, 'speed')), 0, 0.9))) return 'TRANSITION';
  if (s.source === 'OREB' && s.rng.chance(0.45)) return 'PUTBACK';
  let total = 0;
  const mix = offense.scheme.ownAction;
  const w = (i: number) => { const a = halfCourtActions[i]!; return actionWeight(a, p) * isoActionFactor(s, offense, p, a) * mix[i]!; };
  for (let i = 0; i < halfCourtActions.length; i++) total += w(i);
  let draw = s.rng.nextFloat() * total;
  for (let i = 0; i < halfCourtActions.length; i++) {
    draw -= w(i);
    if (draw < 0) return halfCourtActions[i]!;
  }
  return 'HANDOFF';
}

function playerWeight(p: PlayerState, kind: 'SHOOTER' | 'DEFENDER' | 'PASSER', reference?: PlayerState): number {
  if (kind === 'SHOOTER') return p.view.usage * (0.6 + p.energy / 250);
  if (kind === 'DEFENDER') return 1 + Math.max(0, 12 - Math.abs(p.view.heightIn - reference!.view.heightIn)) / 8;
  return p === reference ? 0 : 1 + effective(p, 'playmaking') / 30;
}

function pick(s: GameState, players: PlayerState[], kind: 'SHOOTER' | 'DEFENDER' | 'PASSER', reference?: PlayerState): PlayerState {
  let total = 0;
  for (let i = 0; i < players.length; i++) total += playerWeight(players[i]!, kind, reference);
  let draw = s.rng.nextFloat() * total;
  for (let i = 0; i < players.length; i++) {
    draw -= playerWeight(players[i]!, kind, reference);
    if (draw < 0) return players[i]!;
  }
  for (let i = players.length - 1; i >= 0; i--) if (playerWeight(players[i]!, kind, reference) > 0) return players[i]!;
  return players[0]!;
}

/** The highest-usage player on the floor (ties count). */
function isTopOption(offense: TeamState, p: PlayerState): boolean {
  for (let i = 0; i < offense.court.length; i++) if (offense.court[i]!.view.usage > p.view.usage) return false;
  return true;
}

/** One chance may retain the possession following a foul or an offensive rebound. */
export function chance(s: GameState, offense: TeamState, defense: TeamState): boolean {
  const atoTarget = prepareClutchChance(s, offense, defense);
  touchInbound(s);
  const foulUpThreeNow = shouldIntentionallyFoulUpThree(s, defense, offense);
  // Catch-and-shoot requires 0.3s, but a live-ball intentional foul can precede it.
  if (s.clock < 3 && !foulUpThreeNow) { advance(s, s.clock); return false; }
  const shooter = atoTarget ?? pick(s, offense.court, 'SHOOTER');
  if (!foulUpThreeNow && s.shotClock < 3 && s.clock > s.shotClock) {
    advance(s, s.shotClock); stat(offense, shooter, 'tov');
    emit(s, 'TURNOVER', offense, 'Shot clock violation', shooter, 0, undefined, { turnoverType: 'SHOT_CLOCK_VIOLATION', stolen: false });
    rotate(s); s.source = 'INBOUND'; return false;
  }
  let defender = pick(s, defense.court, 'DEFENDER', shooter);
  const action = selectAction(s, shooter, offense, defense);
  const huntTarget = action === 'PNR' ? selectHuntTarget(defense, offense.view.tactics.pnrHuntPolicy) : undefined;
  if (huntTarget) defender = huntTarget;
  const isoTarget = offense.scheme.isoHunt && (action === 'DRIVE' || action === 'PERIMETER') && isTopOption(offense, shooter)
    ? selectHuntTarget(defense, 'WEAKEST_PERIMETER_DEFENDER') : undefined;
  if (isoTarget) defender = isoTarget;
  defense.exposure = nextExposure(defense.exposure, action, defense.view.tactics.pnrCoverageScheme, defense.scheme);
  // Scheme fatigue applies to the defending team for this possession's screen action.
  offense.coverageStaminaMultiplier = 1;
  defense.coverageStaminaMultiplier = (action === 'PNR' ? coverageStaminaMultiplier(defense.view.tactics.pnrCoverageScheme) : 1) * defense.scheme.defenseStamina;
  s.source = 'INBOUND';
  const late = s.period >= 4 && s.clock <= 1200;
  const deficit = defense.log.pts - offense.log.pts;
  // Defense trailing by 1-8 fouls to extend a close game (Item 7 timing); leading by 3 is the clutch policy.
  let intentional = (late && intentionalFoul({ period: s.period, clock: s.clock, shotClock: s.shotClock, deficit })) || foulUpThreeNow;
  let upThreeFoul = foulUpThreeNow;
  const spread = s.rng.nextInt(0, s.profile.halfcourtSpreadDs);
  let duration = Math.round((s.profile.halfcourtBaseDs + spread) / offense.view.tactics.tempo * offense.scheme.ownHalfcourtDuration);
  if (action === 'TRANSITION') duration = s.rng.nextInt(25, 65);
  if (action === 'PUTBACK') duration = s.rng.nextInt(5, 25);
  if (isTwoForOne(s, offense)) duration = s.rng.nextInt(30, 65);
  if (late && offense.log.pts < defense.log.pts) duration = Math.min(duration, s.rng.nextInt(35, 85));
  if (s.clock <= 240 && offense.log.pts >= defense.log.pts) duration = Math.max(1, Math.min(s.clock - 4, s.shotClock - 5));
  if (intentional) duration = Math.min(s.rng.nextInt(8, 25), s.clock - 1);
  if (!intentional) {
    duration += initiationDelay(action, defender);
    // Setup consumes 2.0–3.5s of available clock. Near expiry the total is bounded
    // by the existing release window; hunting cannot create extra shot-clock time.
    if (huntTarget) duration += s.rng.nextInt(20, 35);
    // The iso hunt reuses the duration draw so it never adds one.
    if (isoTarget) duration += SCHEME_EFFECTS.isoSetupMinDs + spread % SCHEME_EFFECTS.isoSetupSpreadDs;
  }
  // Shoot before an active shot-clock expires. Inactive clock is represented by the game clock.
  duration = Math.max(intentional ? 0 : 1, Math.min(duration, s.shotClock > 0 ? Math.max(1, s.shotClock - 3) : 1, intentional ? s.clock - 1 : s.clock));
  // A live possession can enter the policy window during its planned buildup.
  // Interrupt at 6.9s rather than resolving a full action past the eligibility tick.
  if (!intentional && s.clock >= 70 && duration >= s.clock - 69 && shouldIntentionallyFoulUpThree(s, defense, offense, 69)) {
    duration = s.clock - 69;
    intentional = true;
    upThreeFoul = true;
  }
  advance(s, duration);
  if (!intentional && s.shotClock === 0 && s.clock > 0) {
    stat(offense, shooter, 'tov');
    emit(s, 'TURNOVER', offense, 'Shot clock violation', shooter, 0, undefined, { turnoverType: 'SHOT_CLOCK_VIOLATION', stolen: false });
    rotate(s); return false;
  }
  const turnProb = clamp(sigmoid(s.profile.turnoverIntercept - 0.35 * z(effective(shooter, 'ballSecurity')) + 0.30 * z(effective(defender, 'stealDeflection')))
    + turnoverBonus(action, defender, defense) + schemeTurnoverBonus(action, offense.scheme, defense.scheme) + FAMILIARITY_EFFECTS.turnover * unfamiliarityOf(s, offense), 0, 1) * chemistryTurnoverFactor(s, offense) * perkTurnoverFactor(s, offense, defense, huntTarget !== undefined);
  if (!intentional && s.rng.chance(turnProb)) {
    stat(offense, shooter, 'tov');
    const stolen = s.rng.chance(0.57 + perkStealShare(s, defense));
    if (stolen) { stat(defense, defender, 'stl'); s.source = 'STEAL'; }
    emit(s, 'TURNOVER', offense, stolen ? `${defender.view.name} steals from ${shooter.view.name}` : `${shooter.view.name} turnover`, shooter, 0, stolen ? defender : undefined, {
      turnoverType: 'BALL_HANDLING', stolen, stealerId: stolen ? defender.view.playerId : undefined,
    });
    if (!stolen) {
      if (s.rng.chance(0.18)) foul(s, offense, shooter, defense, true, 'Offensive foul');
      rotate(s);
    }
    return false;
  }
  if (intentional || s.rng.chance(sigmoid(s.profile.nonShootingFoulIntercept - 0.25 * z(effective(defender, 'foulDiscipline'))))) {
    foul(s, defense, defender, offense, false, upThreeFoul ? 'Up-three foul to deny a tying three' : intentional ? 'Intentional personal foul' : 'Non-shooting personal foul', shooter);
    if (inPenalty(defense, s.period)) return freeThrows(s, offense, defense, shooter, 2);
    rotate(s);
    s.shotClock = Math.max(s.shotClock, 140);
    s.source = 'INBOUND';
    return s.clock > 0;
  }
  if (action !== 'PNR') return shot(s, offense, defense, shooter, defender, action, false, false, false, atoTarget !== undefined, isoTarget !== undefined);
  // A real PnR has a handler, a distinct roller and a weak-side outlet. Gravity
  // affects roll frequency and the tagged corner's closeout, never unrelated shots.
  let roller = offense.court[0] === shooter ? offense.court[1]! : offense.court[0]!;
  for (let i = 0; i < offense.court.length; i++) {
    const p = offense.court[i]!;
    if (p !== shooter && effective(p, 'rimFinishing') + p.view.heightIn > effective(roller, 'rimFinishing') + roller.view.heightIn) roller = p;
  }
  const lobGravity = (roller.badgeMask & PlayerBadgeBit.RIM_RUNNING_LOB_THREAT) !== 0;
  const rollWeight = pnrRollWeight(roller, defense) * offense.scheme.ownRollWeight * defense.scheme.oppRollWeight;
  const cornerWeight = pnrCornerWeight(defense, lobGravity) * defense.scheme.oppCornerWeight
    * (1 + SCHEME_EFFECTS.exposureCornerBoost * exposureLevel(defense.exposure));
  const outcome = s.rng.nextFloat() * (rollWeight + cornerWeight + 0.50);
  if (!atoTarget && outcome < rollWeight) {
    let rimDefender = defender;
    if ((defense.view.tactics.pnrCoverageScheme ?? 'DROP') === 'DROP') {
      for (let i = 0; i < defense.court.length; i++) if (effective(defense.court[i]!, 'rimProtection') > effective(rimDefender, 'rimProtection')) rimDefender = defense.court[i]!;
    }
    return shot(s, offense, defense, roller, rimDefender, action, false, lobGravity, true);
  }
  if (!atoTarget && outcome < rollWeight + cornerWeight) {
    let corner = offense.court[0]!;
    for (let i = 0; i < offense.court.length; i++) {
      const p = offense.court[i]!;
      if (p !== shooter && p !== roller && (corner === shooter || corner === roller || effective(p, 'catchShoot3') > effective(corner, 'catchShoot3'))) corner = p;
    }
    return shot(s, offense, defense, corner, pick(s, defense.court, 'DEFENDER', corner), action, true, lobGravity, false);
  }
  return shot(s, offense, defense, shooter, defender, action, false, lobGravity, false, atoTarget !== undefined);
}

function shot(s: GameState, offense: TeamState, defense: TeamState, shooter: PlayerState, defender: PlayerState, action: Action, corner: boolean, lobGravity: boolean, roll: boolean, ato = false, iso = false): boolean {
  let total = 0;
  const zw = (i: number) => zoneWeight(i, action, shooter, offense, defense, corner, roll, s.profile.threePointTendencyMultiplier) * midZoneFactor(s, i)
    * (i === 3 ? offense.scheme.ownThreeWeight * defense.scheme.oppThreeWeight : 1);
  for (let i = 0; i < 4; i++) total += zw(i);
  let draw = s.rng.nextFloat() * total;
  let zoneIndex = 3;
  for (let i = 0; i < 4; i++) { draw -= zw(i); if (draw < 0) { zoneIndex = i; break; } }
  const zone = zones[zoneIndex]!;
  const isThree = zone === 'THREE';
  const inside = zoneIndex < 2;
  const offRating = zone === 'RIM' ? effective(shooter, 'rimFinishing') * 0.6 + effective(shooter, 'strength') * 0.2 + effective(shooter, 'vertical') * 0.2
    : zone === 'PAINT' ? effective(shooter, 'rimFinishing') * 0.5 + effective(shooter, 'postScoring') * 0.3 + effective(shooter, 'midRange') * 0.2
      : zone === 'MID' ? effective(shooter, 'midRange') : effective(shooter, 'catchShoot3') * 0.7 + effective(shooter, 'pullUp3') * 0.3;
  const contest = contestRating(effective(defender, inside ? 'rimProtection' : 'perimeterContest'), action, zoneIndex, shooter, defender, defense, corner, lobGravity);
  const blocked = s.rng.chance(sigmoid(blockIntercept[zoneIndex]! + 0.50 * z(contest) - 0.30 * z(offRating) + 0.04 * (defender.view.heightIn - shooter.view.heightIn)));
  const fouled = !blocked && s.rng.chance(sigmoid(s.profile.shootingFoulIntercept[zoneIndex]! + shootingFoulLogit(s) + perkShootingFoulLogit(s, defense, isThree) + 0.40 * z(effective(shooter, 'foulDrawing')) - 0.30 * z(effective(defender, 'foulDiscipline'))));
  const home = offense === s.teams[0] ? s.input.env.homeCourtAdvantage : 0;
  const clutch = s.period >= 4 && s.clock <= 3000 && Math.abs(offense.log.pts - defense.log.pts) <= 5 ? 0.03 * z(effective(shooter, 'clutch')) : 0;
  const rushed = s.shotClock < 40 ? -0.25 * perkRushedFactor(s, offense) : 0;
  const actionBonus = action === 'TRANSITION' ? 0.18 : action === 'PUTBACK' ? -0.15 : 0;
  const probability = makeProbability(sigmoid(s.profile.makeIntercept[zoneIndex]! + (isThree ? 0.16 : 0.22) * z(offRating) - (inside ? 0.16 : 0.07) * z(contest) + home + clutch + rushed + actionBonus + insideMakeLogit(s, inside) + chemistryDefenseLogit(s, defense, action) + perkMakeLogit(s, offense, defense, action, zoneIndex, ato)
    + schemeMakeLogit(defense.scheme, action, zoneIndex, corner, roll) + (zoneIndex === 0 ? SCHEME_EFFECTS.exposureRimLogit * exposureLevel(defense.exposure) : 0) + FAMILIARITY_EFFECTS.opponentMakeLogit * unfamiliarityOf(s, defense)),
    zoneIndex, action, shooter, offense, defense, corner, lobGravity) * chemistryClutchFactor(s, offense, defense);
  const made = !blocked && s.rng.chance(probability * (fouled ? 0.55 : 1));
  // League scoring: a missed fouled attempt is not an FGA; a made and-one is.
  if (made || !fouled) {
    recordFieldGoal(shooter, made);
    stat(offense, shooter, 'fga'); if (isThree) stat(offense, shooter, 'fg3a');
    if (blocked) stat(defense, defender, 'blk');
    if (made) {
      stat(offense, shooter, 'fgm'); if (isThree) stat(offense, shooter, 'fg3m');
      score(s, offense, shooter, isThree ? 3 : 2);
    }
    s.result.shots.push({ period: s.period, clockDs: s.clock, shotClockDs: s.shotClock, teamId: offense.view.id,
      playerId: shooter.view.playerId, zone, made, blocked, points: made ? (isThree ? 3 : 2) : 0 });
    let passer: PlayerState | undefined;
    if (made && s.rng.chance(Math.min(1, (isThree ? 0.83 : 0.54) * chemistryAssistFactor(s, offense)) * (iso ? SCHEME_EFFECTS.isoAssistFactor : 1))) {
      passer = pick(s, offense.court, 'PASSER', shooter);
      stat(offense, passer, 'ast');
    }
    emit(s, 'SHOT', offense, `${shooter.view.name} ${made ? 'makes' : blocked ? 'has blocked' : 'misses'} ${action} ${zone}`, shooter, made ? (isThree ? 3 : 2) : 0, passer ?? (blocked ? defender : undefined), {
      zone, made, blocked, action, points: made ? (isThree ? 3 : 2) : 0,
      assisterId: passer?.view.playerId, blockerId: blocked ? defender.view.playerId : undefined,
    });
  }
  if (fouled) {
    foul(s, defense, defender, offense, false, made ? 'Shooting foul, basket counts (and-one)' : `Shooting foul on ${zone} attempt`, shooter);
    return freeThrows(s, offense, defense, shooter, made ? 1 : isThree ? 3 : 2);
  }
  if (made || s.clock === 0) return false;
  // Blocked balls have not hit the rim, so an offensive recovery retains the remaining shot clock.
  return rebound(s, offense, defense, false, !blocked);
}
