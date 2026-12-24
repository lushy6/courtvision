import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import type { GameResult, GameSimInput, TeamSnapshot } from './gameTypes.js';
import { advance, createTeam, GAME_ENGINE_VERSION, validateGame, type GameState } from './gameState.js';
import * as clutch from './clutchRuntime.js';
import { chance } from './gameActions.js';
import { INITIAL_GAME_PROFILE } from './gameProfile.js';

function fixture(): GameState {
  const team = (id: string): TeamSnapshot => ({
    id, name: id, tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: 6 }, (_, i) => ({ playerId: `${id}${i}`, name: `${id}${i}`, positions: ['PG'],
      heightIn: 78, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(50), freshness: 100, available: true, usage: 1, threePointTendency: 0.4 })),
    rotation: { players: Array.from({ length: 6 }, (_, i) => ({ playerId: `${id}${i}`, starter: i < 5, targetMinutes: 30 })) },
  });
  const input: GameSimInput = { gameId: 'clutch', engineVersion: GAME_ENGINE_VERSION, gameSeed: 1, home: team('H'), away: team('A'), env: { homeCourtAdvantage: 0 } };
  const teams: GameState['teams'] = [createTeam(input.home), createTeam(input.away)];
  const result: GameResult = { gameId: 'clutch', engineVersion: GAME_ENGINE_VERSION, seed: 1, homeTeamId: 'H', awayTeamId: 'A', periods: 0, durationDs: 0,
    box: { homeScore: 0, awayScore: 0, periodScores: [] }, teamLogs: teams.map(t => t.log), playerLogs: teams.flatMap(t => t.players.map(p => p.log)), stints: [], shots: [], events: [], energyEnd: [] };
  return { input, teams, result, profile: INITIAL_GAME_PROFILE, period: 4, clock: 60, shotClock: 240, elapsed: 0, eventIndex: 0, rng: new Rng(1), source: 'INBOUND' };
}

describe('compiled clutch and defensive game state', () => {
  it('resolves coach policies once and preserves explicit false overrides', () => {
    const s = fixture();
    s.input.home.tactics.coachClutch = { twoForOne: true, foulUpThree: 'ALWAYS' };
    s.input.home.tactics.clutch = { twoForOnePolicy: { mode: 'USER_LOCKED', value: false } };
    const t = createTeam(s.input.home);
    expect(t.clutch.twoForOne).toBe(false); expect(t.clutch.foulUpThree).toBe('ALWAYS');
    s.input.home.tactics.coachClutch.foulUpThree = 'NEVER';
    expect(t.clutch.foulUpThree).toBe('ALWAYS');
    expect(t.timeoutsRemaining).toBe(7);
  });
  it('applies coverage stamina cost only while the team defends', () => {
    const s = fixture(); const [home, away] = s.teams;
    home.coverageStaminaMultiplier = 1.25; away.coverageStaminaMultiplier = 1.25;
    s.activeOffense = home; advance(s, 100);
    expect(home.court[0]!.energy).toBeCloseTo(99.5725, 5);
    expect(away.court[0]!.energy).toBeCloseTo(99.465625, 5);
  });
  it.each([
    { pnrHuntPolicy: 'BAD' }, { pnrCoverageScheme: 'BAD' },
    { clutch: { foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'BAD' } } },
    { clutch: { twoForOnePolicy: { mode: 'USER_LOCKED', value: 1 } } },
    { clutch: { atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: '' } } },
    { clutch: { atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'unknown' } } },
    { clutch: { twoForOnePolicy: { mode: 'BAD' } } },
    { coachClutch: { foulUpThree: 'BAD' } },
  ])('rejects invalid tactical input %j', tactics => {
    const s = fixture(); Object.assign(s.input.home.tactics, tactics);
    expect(() => validateGame(s.input, { seed: 1, sink: 'stats' })).toThrow('Invalid game input');
  });
});

describe('live clutch possession controls', () => {
  it('executes an ordinary nonshooting up-three foul only after the inbound touch', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    offense.timeoutsRemaining = 0; defense.log.pts = 3; defense.clutch.foulUpThree = 'ALWAYS';
    defense.periodFouls = 4; defense.lastTwoFouls = 1;
    chance(s, offense, defense);
    const events = s.result.events!;
    const touch = events.findIndex(e => e.type === 'INBOUND_TOUCH');
    const foul = events.findIndex(e => e.type === 'FOUL');
    expect(touch).toBeGreaterThanOrEqual(0); expect(foul).toBeGreaterThan(touch);
    expect(s.result.shots).toHaveLength(0); expect(offense.log.fta).toBe(2);
    expect(events.filter(e => e.type === 'FREE_THROW')).toHaveLength(2);
    expect(s.clock).toBeGreaterThan(0);
  });
  it('whistles an up-three foul before the horn when less than the normal foul delay remains', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    s.clock = 3; offense.timeoutsRemaining = 0; defense.log.pts = 3; defense.clutch.foulUpThree = 'ALWAYS';
    chance(s, offense, defense);
    const foul = s.result.events!.find(e => e.type === 'FOUL');
    expect(foul).toBeDefined(); expect(foul!.clockDs).toBeGreaterThan(0);
  });
  it('routes actual out-of-timeout shot chances to the locked target', () => {
    let shots = 0;
    for (let seed = 0; seed < 20; seed++) {
      const s = fixture(); const [offense, defense] = s.teams;
      s.clock = 1000; s.rng = new Rng(seed); offense.clutch.atoPrimaryTargetPlayerId = 'H3';
      chance(s, offense, defense);
      expect(s.result.events!.some(e => e.type === 'TIMEOUT')).toBe(true);
      for (const shot of s.result.shots) { expect(shot.playerId).toBe('H3'); shots++; }
    }
    expect(shots).toBeGreaterThan(5);
  });
  it('changes actual quarter-end pace only when the resolved two-for-one policy enables it', () => {
    const elapsed = [0, 0];
    for (let seed = 0; seed < 30; seed++) for (let enabled = 0; enabled < 2; enabled++) {
      const s = fixture(); s.period = 1; s.clock = 330; s.rng = new Rng(seed);
      s.teams[0].clutch.twoForOne = !!enabled;
      chance(s, ...s.teams); elapsed[enabled]! += 330 - s.clock;
    }
    expect(elapsed[0]! / 30 - elapsed[1]! / 30).toBeGreaterThan(50);
  });
  it('uses an explicit inbound touch before a live up-three foul', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    defense.log.pts = 3; defense.clutch.foulUpThree = 'ALWAYS';
    offense.timeoutsRemaining = 0;
    clutch.prepareClutchChance(s, offense, defense);
    expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(false);
    clutch.touchInbound(s);
    expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(true);
    expect(s.result.events!.map(e => e.type)).toEqual(['INBOUND_TOUCH']);
    expect(s.clock).toBe(60); expect(s.elapsed).toBe(0);
    s.clock = 70; expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(false);
    s.clock = 0; expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(false);
  });
  it('consults real opponent timeouts and clears the touch on a new chance', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    defense.log.pts = 3; defense.clutch.foulUpThree = 'UNDER_7_SEC_NO_TIMEOUTS';
    s.source = 'DREB'; offense.timeoutsRemaining = 1;
    clutch.prepareClutchChance(s, offense, defense); clutch.touchInbound(s);
    expect(s.result.events).toHaveLength(0);
    expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(false);
    s.source = 'INBOUND'; clutch.prepareClutchChance(s, offense, defense); clutch.touchInbound(s);
    expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(true);
    expect(offense.timeoutsRemaining).toBe(0);
    s.source = 'OREB'; clutch.prepareClutchChance(s, offense, defense);
    expect(clutch.shouldIntentionallyFoulUpThree(s, defense, offense)).toBe(false);
  });
  it('routes a real timeout to the designated on-court player without running the clock', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    offense.clutch.atoPrimaryTargetPlayerId = 'H3';
    expect(clutch.prepareClutchChance(s, offense, defense)?.view.playerId).toBe('H3');
    expect(offense.timeoutsRemaining).toBe(1);
    expect(s.result.events![0]!.type).toBe('TIMEOUT');
    expect(s.result.events![0]!.playerId).toBe('H3');
    expect(s.clock).toBe(60); expect(s.shotClock).toBe(240); expect(s.elapsed).toBe(0);
    clutch.touchInbound(s); clutch.touchInbound(s);
    expect(s.result.events!.filter(e => e.type === 'INBOUND_TOUCH')).toHaveLength(1);
    clutch.prepareClutchChance(s, offense, defense);
    expect(offense.timeoutsRemaining).toBe(0);
    expect(clutch.prepareClutchChance(s, offense, defense)).toBeUndefined();
    expect(offense.timeoutsRemaining).toBe(0);
  });
  it('falls back from benched/unavailable targets to stable best on-court clutch scorer', () => {
    const s = fixture(); const [offense, defense] = s.teams;
    offense.clutch.atoPrimaryTargetPlayerId = 'H5';
    offense.court[2]!.view.attrs[ATTRIBUTE_KEYS.indexOf('clutch')] = 90;
    offense.court[3]!.view.attrs[ATTRIBUTE_KEYS.indexOf('clutch')] = 90;
    offense.court.reverse();
    expect(clutch.prepareClutchChance(s, offense, defense)?.view.playerId).toBe('H2');
    offense.clutch.atoPrimaryTargetPlayerId = 'H2'; offense.court.find(p => p.view.playerId === 'H2')!.view.available = false;
    expect(clutch.prepareClutchChance(s, offense, defense)?.view.playerId).toBe('H3');
  });
  it('caps fourth quarter timeouts and resets two for every overtime', () => {
    const s = fixture(); s.clock = 7200;
    clutch.startClutchPeriod(s); expect(s.teams[0].timeoutsRemaining).toBe(4);
    s.clock = 1800; s.source = 'DREB'; clutch.prepareClutchChance(s, ...s.teams);
    expect(s.teams.map(t => t.timeoutsRemaining)).toEqual([2, 2]);
    s.teams[0].timeoutsRemaining = 0; s.period = 5; clutch.startClutchPeriod(s);
    expect(s.teams.map(t => t.timeoutsRemaining)).toEqual([2, 2]);
    s.teams[1].timeoutsRemaining = 0; s.period = 6; clutch.startClutchPeriod(s);
    expect(s.teams.map(t => t.timeoutsRemaining)).toEqual([2, 2]);
  });
  it('honors the inclusive 29-to-37 second two-for-one window in every quarter', () => {
    const s = fixture(); const offense = s.teams[0]; s.period = 1;
    offense.clutch.twoForOne = true;
    for (const [clock, expected] of [[289, false], [290, true], [370, true], [371, false]] as const) {
      s.clock = clock; expect(clutch.isTwoForOne(s, offense)).toBe(expected);
    }
    offense.clutch.twoForOne = false; s.clock = 330; expect(clutch.isTwoForOne(s, offense)).toBe(false);
  });
});
