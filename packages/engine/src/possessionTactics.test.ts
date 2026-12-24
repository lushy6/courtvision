import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { createTeam } from './gameState.js';
import { PlayerBadgeBit as B } from './playerBadges.js';
import * as tactics from './possessionTactics.js';
import type { TeamSnapshot } from './gameTypes.js';

function team() {
  const view: TeamSnapshot = { id: 'T', name: 'T', tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: 5 }, (_, i) => ({ playerId: `${i}`, name: `${i}`, positions: [i === 4 ? 'C' : 'PG'],
      heightIn: i === 4 ? 84 : 76, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(50), badgeMask: 0,
      freshness: 100, available: true, usage: 1, threePointTendency: 0.4 })),
    rotation: { players: Array.from({ length: 5 }, (_, i) => ({ playerId: `${i}`, starter: true, targetMinutes: 48 })) } };
  return createTeam(view);
}
const set = (p: ReturnType<typeof team>['court'][number], key: AttributeKey, value: number) => { p.view.attrs[ATTRIBUTE_KEYS.indexOf(key)] = value; };

describe('badge and coverage possession modifiers', () => {
  it('rewards movement shooting only on off-ball screens and handoffs', () => {
    const offense = team(), defense = team(), shooter = offense.court[0]!;
    const baseWeight = tactics.actionWeight('OFF_BALL_SCREEN', shooter);
    shooter.badgeMask = B.MOVEMENT_SHOOTER;
    expect(tactics.actionWeight('OFF_BALL_SCREEN', shooter)).toBeCloseTo(baseWeight * 1.18);
    for (const action of ['OFF_BALL_SCREEN', 'HANDOFF'] as const) {
      expect(tactics.makeProbability(0.4, 3, action, shooter, offense, defense, false, false)).toBeCloseTo(0.44);
    }
    expect(tactics.makeProbability(0.4, 3, 'PERIMETER', shooter, offense, defense, false, false)).toBe(0.4);
    expect(tactics.makeProbability(0.4, 2, 'HANDOFF', shooter, offense, defense, false, false)).toBe(0.4);
  });

  it('gives a lob roller gravity and reduces a tagged corner closeout by 35 percent', () => {
    const offense = team(), defense = team(), roller = offense.court[4]!, shooter = offense.court[0]!;
    const baseWeight = tactics.pnrRollWeight(roller, defense);
    roller.badgeMask = B.RIM_RUNNING_LOB_THREAT;
    expect(tactics.pnrRollWeight(roller, defense)).toBeCloseTo(baseWeight * 1.15);
    expect(tactics.contestRating(80, 'PNR', 3, shooter, defense.court[0]!, defense, true, true)).toBe(52);
    expect(tactics.contestRating(80, 'PNR', 3, shooter, defense.court[0]!, defense, false, true)).toBe(80);
    expect(tactics.contestRating(80, 'PERIMETER', 3, shooter, defense.court[0]!, defense, true, true)).toBe(80);
  });

  it('applies drop rim protection and anchor only in drop PnR, conceding pull-ups', () => {
    const offense = team(), defense = team(), shooter = offense.court[0]!;
    defense.view.tactics.pnrCoverageScheme = 'DROP';
    expect(tactics.makeProbability(0.6, 0, 'PNR', shooter, offense, defense, false, false)).toBeCloseTo(0.53);
    const mid = tactics.zoneWeight(2, 'PNR', shooter, offense, defense, false, false, 0.94);
    defense.court[4]!.badgeMask = B.DROP_COVERAGE_ANCHOR;
    expect(tactics.makeProbability(0.6, 0, 'PNR', shooter, offense, defense, false, false)).toBeCloseTo(0.45);
    expect(tactics.zoneWeight(2, 'PNR', shooter, offense, defense, false, false, 0.94)).toBeCloseTo(mid * 1.06);
    expect(tactics.makeProbability(0.6, 1, 'PNR', shooter, offense, defense, false, false)).toBe(0.6);
    defense.view.tactics.pnrCoverageScheme = 'SWITCH_ALL';
    expect(tactics.makeProbability(0.6, 0, 'PNR', shooter, offense, defense, false, false)).toBe(0.6);
  });

  it('adds pest handler turnovers and 1.2 seconds only in the half court', () => {
    const defense = team(), defender = defense.court[0]!;
    defender.badgeMask = B.POINT_OF_ATTACK_PEST;
    expect(tactics.turnoverBonus('DRIVE', defender, defense)).toBe(0.022);
    expect(tactics.initiationDelay('PNR', defender)).toBe(12);
    expect(tactics.initiationDelay('TRANSITION', defender)).toBe(0);
    expect(tactics.initiationDelay('PUTBACK', defender)).toBe(0);
  });

  it('uses one floor-general ORtg boost and suppresses low value midrange weights', () => {
    const offense = team(), defense = team(), shooter = offense.court[0]!;
    const mid = tactics.zoneWeight(2, 'DRIVE', shooter, offense, defense, false, false, 0.94);
    offense.court[1]!.badgeMask = B.FLOOR_GENERAL;
    expect(tactics.zoneWeight(2, 'DRIVE', shooter, offense, defense, false, false, 0.94)).toBeCloseTo(mid * 0.85);
    // 0.9 FGA opportunities/possession x 3 points x probability increment = 0.02 pts/possession.
    expect(tactics.makeProbability(0.4, 3, 'PERIMETER', shooter, offense, defense, false, false)).toBeCloseTo(0.4074074074);
    offense.court[2]!.badgeMask = B.FLOOR_GENERAL;
    expect(tactics.makeProbability(0.4, 3, 'PERIMETER', shooter, offense, defense, false, false)).toBeCloseTo(0.4074074074);
  });

  it('caps microwave make stacks, weights heat checks and clears the streak on an actual miss', () => {
    const offense = team(), defense = team(), shooter = offense.court[0]!;
    const perimeter = tactics.actionWeight('PERIMETER', shooter);
    shooter.badgeMask = B.MICROWAVE_SCORER;
    expect(tactics.actionWeight('PERIMETER', shooter)).toBe(perimeter);
    for (let makes = 1; makes <= 4; makes++) {
      tactics.recordFieldGoal(shooter, true);
      expect(tactics.makeProbability(0.4, 3, 'PERIMETER', shooter, offense, defense, false, false)).toBeCloseTo(0.4 + Math.min(makes, 3) * 0.025);
    }
    expect(tactics.actionWeight('PERIMETER', shooter)).toBeCloseTo(perimeter * 1.25);
    tactics.recordFieldGoal(shooter, false);
    expect(shooter.consecutiveMakes).toBe(0);
    expect(tactics.makeProbability(0.4, 3, 'PERIMETER', shooter, offense, defense, false, false)).toBe(0.4);
  });

  it('gives high hedge pressure and recovery costs distinct from ice and blitz', () => {
    const offense = team(), defense = team(), shooter = offense.court[4]!, defender = defense.court[0]!;
    defense.view.tactics.pnrCoverageScheme = 'HIGH_HEDGE';
    const hedge = { turnover: tactics.turnoverBonus('PNR', defender, defense), roll: tactics.pnrRollWeight(shooter, defense), corner: tactics.pnrCornerWeight(defense, false), fatigue: tactics.coverageStaminaMultiplier('HIGH_HEDGE') };
    defense.view.tactics.pnrCoverageScheme = 'ICE_SIDE_PNR';
    expect(hedge.turnover).toBeGreaterThan(tactics.turnoverBonus('PNR', defender, defense));
    expect(hedge.roll).toBeGreaterThan(tactics.pnrRollWeight(shooter, defense));
    expect(hedge.fatigue).toBeGreaterThan(tactics.coverageStaminaMultiplier('ICE_SIDE_PNR'));
    defense.view.tactics.pnrCoverageScheme = 'BLITZ_AND_RECOVER';
    expect(hedge.turnover).toBeLessThan(tactics.turnoverBonus('PNR', defender, defense));
    expect(hedge.corner).toBeLessThan(tactics.pnrCornerWeight(defense, false));
    expect(hedge.fatigue).toBeLessThan(tactics.coverageStaminaMultiplier('BLITZ_AND_RECOVER'));
  });

  it('makes switch, blitz and ice tradeoffs affect their appropriate PnR outcomes', () => {
    const offense = team(), defense = team(), shooter = offense.court[4]!, defender = defense.court[0]!;
    defense.view.tactics.pnrCoverageScheme = 'SWITCH_ALL';
    expect(tactics.makeProbability(0.4, 3, 'OFF_BALL_SCREEN', shooter, offense, defense, false, false)).toBeCloseTo(0.38);
    expect(tactics.contestRating(80, 'PNR', 0, shooter, defender, defense, false, false)).toBeLessThan(80);
    defense.view.tactics.pnrCoverageScheme = 'BLITZ_AND_RECOVER';
    expect(tactics.turnoverBonus('PNR', defender, defense)).toBe(0.04);
    expect(tactics.turnoverBonus('DRIVE', defender, defense)).toBe(0);
    const blitzRoll = tactics.pnrRollWeight(shooter, defense);
    const blitzCorner = tactics.pnrCornerWeight(defense, false);
    defense.view.tactics.pnrCoverageScheme = 'ICE_SIDE_PNR';
    expect(tactics.zoneWeight(0, 'PNR', shooter, offense, defense, false, false, 0.94)).toBeLessThan(tactics.zoneWeight(0, 'DRIVE', shooter, offense, defense, false, false, 0.94));
    expect(tactics.pnrRollWeight(shooter, defense)).toBeLessThan(blitzRoll);
    expect(tactics.pnrCornerWeight(defense, false)).toBeLessThan(blitzCorner);
    expect(['DROP', 'SWITCH_ALL', 'BLITZ_AND_RECOVER', 'ICE_SIDE_PNR'].map(scheme => tactics.coverageStaminaMultiplier(scheme as 'DROP'))).toEqual([1, 1.12, 1.25, 1.08]);
  });

  it('hunts eligible weak perimeter defenders, slow bigs and players in foul trouble with stable ties', () => {
    const defense = team();
    set(defense.court[0]!, 'perimeterContest', 20);
    set(defense.court[4]!, 'speed', 10);
    defense.court[2]!.log.pf = 4;
    expect(tactics.selectHuntTarget(defense, 'NONE')).toBeUndefined();
    expect(tactics.selectHuntTarget(defense, 'WEAKEST_PERIMETER_DEFENDER')).toBe(defense.court[0]);
    expect(tactics.selectHuntTarget(defense, 'SLOW_FOOTED_BIG')).toBe(defense.court[4]);
    expect(tactics.selectHuntTarget(defense, 'PLAYER_IN_FOUL_TROUBLE')).toBe(defense.court[2]);
    defense.court[2]!.log.pf = 0;
    expect(tactics.selectHuntTarget(defense, 'PLAYER_IN_FOUL_TROUBLE')).toBeUndefined();
    defense.court[4]!.view.heightIn = 76;
    defense.court[4]!.view.positions = ['PG'];
    expect(tactics.selectHuntTarget(defense, 'SLOW_FOOTED_BIG')).toBeUndefined();
  });
});
