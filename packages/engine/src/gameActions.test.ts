import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { INTENTIONAL_FOUL, intentionalFoul } from './gameActions.js';
import { actionWeight } from './possessionTactics.js';
import { simulateGame } from './simulateGame.js';
import { GAME_ENGINE_VERSION, type PlayerState } from './gameState.js';
import type { GameSimInput, TeamSnapshot } from './gameTypes.js';

function team(id: string, rating: number): TeamSnapshot {
  return {
    id, name: id, tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: 10 }, (_, i) => ({
      playerId: `${id}${i}`, name: `${id} player ${i}`, positions: ['PG', 'SG', 'SF', 'PF', 'C'].slice(i % 5, i % 5 + 1) as ['PG'],
      heightIn: 74 + i % 5 * 2, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(rating),
      freshness: 100, available: true, usage: 1, threePointTendency: 0.42,
    })),
    rotation: { players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: i < 5 ? 30 : 18, starter: i < 5 })) },
  };
}
const input = (seed: number): GameSimInput => ({ gameId: 'item7', engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: team('H', 50), away: team('A', 50),
  env: { homeCourtAdvantage: 0.02 } });

function player(over: Partial<Record<AttributeKey, number>>, base = 60): PlayerState {
  const attrs = new Int16Array(ATTRIBUTE_KEYS.length).map((_, i) => over[ATTRIBUTE_KEYS[i]!] ?? base);
  const view = { playerId: 'p', name: 'p', positions: ['SF'] as const, heightIn: 79, attrs, freshness: 100, available: true, usage: 1, threePointTendency: 0.4 };
  return { view, badgeMask: 0, energy: 100, target: 30, starter: true, enteredAtDs: 0, consecutiveMakes: 0, rank: 0,
    log: { pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, playerId: 'p', teamId: 'T', name: 'p', started: true, courtTimeDs: 0, plusMinus: 0, fouledOut: false } };
}

describe('action selection blends (work-queue Item 7, inside Phase 9 action weights)', () => {
  it('weights DRIVE by ball handling and rim finishing, PERIMETER by catch-and-shoot and mid-range', () => {
    const p = player({ postScoring: 70, ballHandling: 80, rimFinishing: 60, catchShoot3: 90, midRange: 40 });
    expect(actionWeight('POST', p)).toBeCloseTo(0.12 * (0.5 + 70 / 100));
    expect(actionWeight('DRIVE', p)).toBeCloseTo(0.25 * (0.5 + (0.5 * 80 + 0.5 * 60) / 100));
    expect(actionWeight('PERIMETER', p)).toBeCloseTo(0.26 * (0.5 + (0.6 * 90 + 0.4 * 40) / 100));
  });

  it('a pure ball handler who cannot finish drives less than one who can', () => {
    expect(actionWeight('DRIVE', player({ ballHandling: 90, rimFinishing: 90 }))).toBeGreaterThan(actionWeight('DRIVE', player({ ballHandling: 90, rimFinishing: 30 })));
  });

  it('a mid-range specialist with no catch-and-shoot range still gets perimeter looks', () => {
    const before = 0.26 * (0.5 + 30 / 100); // pre-Item-7 weight: catchShoot3 alone
    expect(actionWeight('PERIMETER', player({ catchShoot3: 30, midRange: 90 }))).toBeGreaterThan(before);
  });

  it('every half-court weight stays positive across the rating range', () => {
    for (const v of [0, 25, 50, 75, 99]) for (const a of ['POST', 'DRIVE', 'PERIMETER', 'PNR', 'OFF_BALL_SCREEN', 'HANDOFF'] as const) {
      expect(actionWeight(a, player({}, v))).toBeGreaterThan(0);
    }
  });
});

describe('late-game intentional fouling (work-queue Item 7)', () => {
  const at = (clock: number, shotClock: number, deficit: number, period = 4) => intentionalFoul({ period, clock, shotClock, deficit });

  it('pins the documented thresholds', () => {
    expect(INTENTIONAL_FOUL).toEqual({ closeMax: 3, closeShotClockMarginDs: 40, wideMax: 8, wideClockDs: 500 });
  });

  it('trailing by 1-3, fouls only once the game clock is within 4.0 s of the shot clock', () => {
    for (const deficit of [-1, -2, -3]) {
      expect(at(380, 240, deficit)).toBe(false); // the spec example: 38 s left, 24 s shot clock, defend
      expect(at(280, 240, deficit)).toBe(false); // exactly shot clock + 4.0 s: still defend
      expect(at(279, 240, deficit)).toBe(true);
      expect(at(150, 140, deficit)).toBe(true);
      expect(at(50, 240, deficit)).toBe(true); // shot clock off: the offense can hold for the last shot
    }
  });

  it('trailing by 4-8, fouls from 50.0 s', () => {
    for (const deficit of [-4, -6, -8]) {
      expect(at(500, 240, deficit)).toBe(true);
      expect(at(501, 240, deficit)).toBe(false);
      expect(at(450, 240, deficit)).toBe(true); // before Item 7 this waited for 40.0 s
    }
  });

  it('never fouls when tied, leading, down 9+ or outside the fourth quarter and overtime', () => {
    for (const deficit of [0, 2, -9, -20]) expect(at(100, 90, deficit)).toBe(false);
    for (const period of [1, 2, 3]) expect(at(100, 90, -2, period)).toBe(false);
    expect(at(100, 90, -2, 5)).toBe(true); // overtime
  });

  it('in simulated games, every intentional foul matches the window it was called in', () => {
    let close = 0, wide = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const game = input(seed);
      game.away = team('A', 47); // a weaker visitor makes late deficits common
      const r = simulateGame(game, { seed, sink: 'full' });
      for (const e of r.events ?? []) {
        // Leading-by-three fouls are the separate Phase 9 clutch policy, described as 'Up-three foul ...'.
        if (e.type !== 'FOUL' || !e.description.startsWith('Intentional')) continue;
        const fouling = e.teamId === r.homeTeamId ? e.homeScore : e.awayScore;
        const other = e.teamId === r.homeTeamId ? e.awayScore : e.homeScore;
        const behind = other - fouling;
        expect(e.period).toBeGreaterThanOrEqual(4);
        expect(behind).toBeGreaterThanOrEqual(1);
        expect(behind).toBeLessThanOrEqual(8);
        // The event clock is read after the possession ran, so it is at or below the decision clock.
        // Trailing by 1-3: the decision clock was below shot clock + 4.0 s <= 28.0 s.
        if (behind <= 3) { close++; expect(e.clockDs).toBeLessThan(280); }
        else { wide++; expect(e.clockDs).toBeLessThanOrEqual(500); }
      }
    }
    expect(close).toBeGreaterThan(0);
    expect(wide).toBeGreaterThan(0);
  });
});
