import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import type { PlayerSimView } from '@nba/engine';
import { calculateSchemeFit, scoutSchemeStars } from './schemeFit.js';

function makePlayer(id: string, name: string, positions: ('PG' | 'SG' | 'SF' | 'PF' | 'C')[], ratings: Partial<Record<string, number>> = {}, usage = 20): PlayerSimView {
  const attrs = new Int16Array(ATTRIBUTE_KEYS.length).fill(50);
  for (const [k, v] of Object.entries(ratings)) {
    const idx = ATTRIBUTE_KEYS.indexOf(k as any);
    if (idx !== -1 && v !== undefined) attrs[idx] = v;
  }
  return {
    playerId: id,
    name,
    positions,
    heightIn: 78,
    attrs,
    freshness: 100,
    available: true,
    usage,
    threePointTendency: 0.35,
  };
}

describe('Coaching Scheme Fit & Adaptation', () => {
  it('grades the same candidate differently for spacing and pick-and-roll', () => {
    const rimRunner = makePlayer('center', 'Rim Runner', ['C'], { catchShoot3: 26, basketballIQ: 60, screenSetting: 87, rimFinishing: 86 });
    const shooter = makePlayer('shooter', 'Stretch Big', ['C'], { catchShoot3: 90, basketballIQ: 78, screenSetting: 55, rimFinishing: 56 });
    expect(scoutSchemeStars(rimRunner, 'SPREAD_PNR')).toBe(5);
    expect(scoutSchemeStars(rimRunner, 'FIVE_OUT_MOTION')).toBe(1);
    expect(scoutSchemeStars(shooter, 'FIVE_OUT_MOTION')).toBe(5);
  });

  it('uses selected target minutes, including a later-ID starter and excluding zero-minute bench players', () => {
    const bench = Array.from({ length: 8 }, (_, i) => makePlayer(`a${i}`, 'Bench', ['PG'], { basketballIQ: 20, composure: 20 }));
    const starter = makePlayer('z-starter', 'Starter', ['PG'], { basketballIQ: 90, composure: 90 });
    const reserve = makePlayer('y-reserve', 'Reserve', ['PG'], { basketballIQ: 50, composure: 50 });
    const rotation = { players: [...bench.map(p => ({ playerId: p.playerId, starter: false, targetMinutes: 0 })),
      { playerId: starter.playerId, starter: true, targetMinutes: 36 }, { playerId: reserve.playerId, starter: false, targetMinutes: 12 }] };
    const fit = calculateSchemeFit([...bench, reserve, starter], 'READ_AND_REACT', rotation);
    expect(fit.fitScore).toBe(0.8);
    expect(calculateSchemeFit([starter, ...bench, reserve], 'READ_AND_REACT', rotation)).toEqual(fit);
    expect(Math.abs(fit.tempoModifier)).toBeLessThanOrEqual(0.08);
    expect(Math.abs(fit.threePointModifier)).toBeLessThanOrEqual(0.10);
    expect(Math.abs(fit.efficiencyModifier)).toBeLessThanOrEqual(0.03);
  });
  it('rewards Pace and Space for high 3PT shooting and speed', () => {
    const shooters: PlayerSimView[] = [
      makePlayer('p1', 'Shooter 1', ['PG'], { catchShoot3: 85, pullUp3: 80, speed: 85, offBallMovement: 80 }),
      makePlayer('p2', 'Shooter 2', ['SG'], { catchShoot3: 88, pullUp3: 82, speed: 80, offBallMovement: 82 }),
      makePlayer('p3', 'Shooter 3', ['SF'], { catchShoot3: 80, pullUp3: 75, speed: 78, offBallMovement: 75 }),
      makePlayer('p4', 'Shooter 4', ['PF'], { catchShoot3: 78, pullUp3: 70, speed: 74, offBallMovement: 70 }),
      makePlayer('p5', 'Shooter 5', ['C'], { catchShoot3: 72, pullUp3: 65, speed: 70, offBallMovement: 68 }),
    ];

    const result = calculateSchemeFit(shooters, 'PACE_AND_SPACE');
    expect(result.fitScore).toBeGreaterThan(0.7);
    expect(result.tempoModifier).toBeGreaterThan(0.04);
    expect(result.threePointModifier).toBeGreaterThan(0.05);
    expect(result.efficiencyModifier).toBeGreaterThan(0);
    expect(result.strengths.length).toBeGreaterThan(0);
  });

  it('penalizes Pace and Space when roster lacks 3PT shooting', () => {
    const nonShooters: PlayerSimView[] = [
      makePlayer('p1', 'Driver 1', ['PG'], { catchShoot3: 40, pullUp3: 40, speed: 50, offBallMovement: 50 }),
      makePlayer('p2', 'Driver 2', ['SG'], { catchShoot3: 45, pullUp3: 40, speed: 52, offBallMovement: 50 }),
      makePlayer('p3', 'Forward 3', ['SF'], { catchShoot3: 42, pullUp3: 40, speed: 50, offBallMovement: 50 }),
      makePlayer('p4', 'Big 4', ['PF'], { catchShoot3: 35, pullUp3: 30, speed: 45, offBallMovement: 45 }),
      makePlayer('p5', 'Big 5', ['C'], { catchShoot3: 30, pullUp3: 25, speed: 40, offBallMovement: 40 }),
    ];

    const result = calculateSchemeFit(nonShooters, 'PACE_AND_SPACE');
    expect(result.fitScore).toBeLessThan(0.45);
    expect(result.efficiencyModifier).toBeLessThan(0);
    expect(result.deficits.length).toBeGreaterThan(0);
  });

  it('evaluates Five-Out Motion based on stretch bigs and basketball IQ', () => {
    const stretchTeam: PlayerSimView[] = [
      makePlayer('p1', 'Guard 1', ['PG'], { catchShoot3: 75, basketballIQ: 75 }),
      makePlayer('p2', 'Guard 2', ['SG'], { catchShoot3: 75, basketballIQ: 75 }),
      makePlayer('p3', 'Wing 3', ['SF'], { catchShoot3: 75, basketballIQ: 75 }),
      makePlayer('p4', 'Stretch 4', ['PF'], { catchShoot3: 82, basketballIQ: 78 }),
      makePlayer('p5', 'Stretch 5', ['C'], { catchShoot3: 80, basketballIQ: 80 }),
    ];

    const result = calculateSchemeFit(stretchTeam, 'FIVE_OUT_MOTION');
    expect(result.fitScore).toBeGreaterThan(0.7);
    expect(result.threePointModifier).toBeGreaterThan(0.08);
  });

  it('evaluates Heliocentric PnR based on dominant high-usage initiator', () => {
    const helioTeam: PlayerSimView[] = [
      makePlayer('luka', 'Star Engine', ['PG'], { playmaking: 95, ballHandling: 92, catchShoot3: 78 }, 34),
      makePlayer('p2', 'Spacer 1', ['SG'], { catchShoot3: 80 }),
      makePlayer('p3', 'Spacer 2', ['SF'], { catchShoot3: 78 }),
      makePlayer('p4', 'Spacer 3', ['PF'], { catchShoot3: 75 }),
      makePlayer('p5', 'Lob Threat', ['C'], { screenSetting: 85, rimFinishing: 88, catchShoot3: 40 }),
    ];

    const result = calculateSchemeFit(helioTeam, 'HELIOCENTRIC_PNR');
    expect(result.fitScore).toBeGreaterThan(0.7);
    expect(result.strengths.some((s) => s.includes('Star Engine'))).toBe(true);
  });

  it('evaluates Grit and Grind based on muscle, rebounding, and interior defense', () => {
    const bruisers: PlayerSimView[] = [
      makePlayer('p1', 'Tough PG', ['PG'], { strength: 75, offRebounding: 65, defRebounding: 70 }),
      makePlayer('p2', 'Tough SG', ['SG'], { strength: 75, offRebounding: 65, defRebounding: 70 }),
      makePlayer('p3', 'Tough SF', ['SF'], { strength: 80, offRebounding: 75, defRebounding: 78, postScoring: 70 }),
      makePlayer('p4', 'Enforcer PF', ['PF'], { strength: 88, offRebounding: 85, defRebounding: 85, postScoring: 78 }),
      makePlayer('p5', 'Anchor C', ['C'], { strength: 92, offRebounding: 88, defRebounding: 90, postScoring: 82 }),
    ];

    const result = calculateSchemeFit(bruisers, 'GRIT_AND_GRIND');
    expect(result.fitScore).toBeGreaterThan(0.7);
    expect(result.tempoModifier).toBeLessThan(0);
    expect(result.threePointModifier).toBeLessThan(0);
  });

  it('strictly bounds all modifiers so bonuses do not overwhelm ratings', () => {
    const godSquad: PlayerSimView[] = Array.from({ length: 12 }, (_, i) =>
      makePlayer(`p${i}`, `Player ${i}`, ['PG', 'SG', 'SF', 'PF', 'C'], Object.fromEntries(ATTRIBUTE_KEYS.map((k) => [k, 100])), 35)
    );

    const result = calculateSchemeFit(godSquad, 'PACE_AND_SPACE');
    expect(result.efficiencyModifier).toBeLessThanOrEqual(0.03);
    expect(result.efficiencyModifier).toBeGreaterThanOrEqual(-0.03);
    expect(result.tempoModifier).toBeLessThanOrEqual(0.08);
    expect(result.tempoModifier).toBeGreaterThanOrEqual(-0.08);
    expect(result.threePointModifier).toBeLessThanOrEqual(0.10);
    expect(result.threePointModifier).toBeGreaterThanOrEqual(-0.10);
  });
});
