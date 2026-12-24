import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { GAME_ENGINE_VERSION, simulateGame } from './simulateGame.js';
import type { GameSimInput, TeamSnapshot } from './gameTypes.js';
import { PLAYER_BADGE_MASK } from './playerBadges.js';
import { Rng } from '@nba/core';
import { createTeam, type GameState } from './gameState.js';
import { chance } from './gameActions.js';
import { INITIAL_GAME_PROFILE } from './gameProfile.js';

export function tacticalTeam(id: string): TeamSnapshot {
  return {
    id, name: id, tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, name: `${id}${i}`,
      positions: ['PG'] as ['PG'], heightIn: 74 + i % 5 * 2,
      attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(65), badgeMask: PLAYER_BADGE_MASK,
      freshness: 100, available: true, usage: 1, threePointTendency: 0.42 })),
    rotation: { players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: i < 5 ? 30 : 18, starter: i < 5 })) },
  };
}

export function tacticalInput(seed = 1): GameSimInput {
  return { gameId: 'tactics', gameSeed: seed, engineVersion: GAME_ENGINE_VERSION,
    home: tacticalTeam('H'), away: tacticalTeam('A'), env: { homeCourtAdvantage: 0 } };
}

class ScriptedRng extends Rng {
  private index = 0;
  constructor(private readonly draws: number[]) { super(1); }
  override nextFloat(): number { return this.draws[this.index++] ?? 0.99; }
}

function chanceState(draws: number[]): GameState {
  const input = tacticalInput();
  for (const view of [input.home, input.away]) for (const p of view.players) p.badgeMask = 0;
  const teams: GameState['teams'] = [createTeam(input.home), createTeam(input.away)];
  return { input, teams, profile: INITIAL_GAME_PROFILE, period: 1, clock: 6000, shotClock: 240, elapsed: 0, eventIndex: 0,
    source: 'INBOUND', rng: new ScriptedRng(draws), result: { gameId: input.gameId,
      engineVersion: GAME_ENGINE_VERSION, seed: 1, homeTeamId: 'H', awayTeamId: 'A', periods: 0, durationDs: 0,
      box: { homeScore: 0, awayScore: 0, periodScores: [] }, teamLogs: teams.map(t => t.log),
      playerLogs: teams.flatMap(t => t.players.map(p => p.log)), stints: [], shots: [], events: [], energyEnd: [] } };
}

describe('possession tactical integration', () => {
  it('burns hunt setup clock and brings the chosen defender into a real PnR', () => {
    const hunts = ['NONE', 'WEAKEST_PERIMETER_DEFENDER', 'SLOW_FOOTED_BIG', 'PLAYER_IN_FOUL_TROUBLE'] as const;
    const targets = ['A0', 'A1', 'A4', 'A2'];
    let noHuntElapsed = 0;
    for (let i = 0; i < hunts.length; i++) {
      // Handler, defender, PnR action, base timing; subsequent zeros cause a steal.
      const s = chanceState([0, 0, 0.75, 0, 0, 0, 0]);
      const [offense, defense] = s.teams;
      offense.view.tactics.pnrHuntPolicy = hunts[i]!;
      defense.court[1]!.view.attrs[ATTRIBUTE_KEYS.indexOf('perimeterContest')] = 10;
      defense.court[4]!.view.positions = ['C'];
      defense.court[4]!.view.attrs[ATTRIBUTE_KEYS.indexOf('speed')] = 10;
      defense.court[2]!.log.pf = 4;
      chance(s, offense, defense);
      if (i === 0) noHuntElapsed = s.elapsed;
      else expect(s.elapsed - noHuntElapsed).toBe(20);
      expect(s.result.events!.find(e => e.type === 'TURNOVER')!.secondaryPlayerId).toBe(targets[i]);
    }
    const ordinaryBaseline = chanceState([0, 0, 0.4, 0, 0, 0]);
    chance(ordinaryBaseline, ...ordinaryBaseline.teams);
    const ordinary = chanceState([0, 0, 0.4, 0, 0, 0]);
    ordinary.teams[0].view.tactics.pnrHuntPolicy = 'WEAKEST_PERIMETER_DEFENDER';
    chance(ordinary, ...ordinary.teams);
    expect(ordinary.elapsed).toBe(ordinaryBaseline.elapsed);
  });

  it('updates microwave streaks only for actual FGA including blocks and and-ones', () => {
    for (const outcome of ['MAKE', 'MISS', 'BLOCK', 'FOULED_MISS', 'AND_ONE'] as const) {
      const blocked = outcome === 'BLOCK';
      const fouled = outcome === 'FOULED_MISS' || outcome === 'AND_ONE';
      const made = outcome === 'MAKE' || outcome === 'AND_ONE';
      // A perimeter three; the last draws control block, shooting foul and make.
      const s = chanceState([0, 0, 0.4, 0, 0.99, 0.99, 0.99, blocked ? 0 : 0.99, fouled ? 0 : 0.99, made ? 0 : 0.99]);
      const shooter = s.teams[0].court[0]!;
      shooter.consecutiveMakes = 2;
      chance(s, ...s.teams);
      expect(shooter.consecutiveMakes, outcome).toBe(made ? 3 : fouled ? 2 : 0);
      expect(shooter.log.fga, outcome).toBe(outcome === 'FOULED_MISS' ? 0 : 1);
      expect(s.teams[1].log.blk, outcome).toBe(blocked ? 1 : 0);
    }
  });

  it('whistles an intentional foul before the horn when 0.3 seconds remain', () => {
    const s = chanceState([0, 0, 0.4, 0]);
    s.period = 4; s.clock = 3;
    s.teams[1].log.pts = 3;
    s.teams[0].timeoutsRemaining = 0;
    s.teams[1].clutch.foulUpThree = 'ALWAYS';
    chance(s, ...s.teams);
    expect(s.result.events!.find(e => e.type === 'FOUL')!.clockDs).toBeGreaterThan(0);
  });

  it('interrupts a live inbound possession on the first eligible foul-up-three tick', () => {
    for (const clock of [70, 71, 80, 100]) {
      const s = chanceState([0, 0, 0.4, 0.99, 0.99]);
      s.period = 4; s.clock = clock;
      s.teams[1].log.pts = 3;
      s.teams[0].timeoutsRemaining = 0;
      s.teams[1].clutch.foulUpThree = 'ALWAYS';
      chance(s, ...s.teams);
      const foul = s.result.events!.find(e => e.type === 'FOUL');
      expect(foul?.description, `start ${clock}`).toBe('Up-three foul to deny a tying three');
      expect(foul!.clockDs, `start ${clock}`).toBe(69);
      expect(s.elapsed).toBe(clock - 69);
      expect(s.result.events!.find(e => e.type === 'INBOUND_TOUCH')!.index).toBeLessThan(foul!.index);
    }
  });

  it('keeps future foul checks subject to the policy, timeouts and actual inbound touch', () => {
    for (const scenario of ['NEVER', 'NO_TIMEOUTS', 'HAS_TIMEOUTS', 'LIVE_REBOUND'] as const) {
      const s = chanceState([0, 0, 0.4, 0.99, 0.99]);
      s.period = 4; s.clock = 80;
      s.teams[1].log.pts = 3;
      s.teams[0].timeoutsRemaining = scenario === 'HAS_TIMEOUTS' ? 2 : 0;
      s.teams[1].clutch.foulUpThree = scenario === 'NEVER' ? 'NEVER' : 'UNDER_7_SEC_NO_TIMEOUTS';
      if (scenario === 'LIVE_REBOUND') s.source = 'DREB';
      chance(s, ...s.teams);
      const intentional = s.result.events!.find(e => e.type === 'FOUL' && e.description === 'Up-three foul to deny a tying three');
      expect(Boolean(intentional), scenario).toBe(scenario === 'NO_TIMEOUTS');
      if (intentional) expect(intentional.clockDs).toBe(69);
    }
  });

  it('allows a touched-inbound foul with 0.1 or 0.2 seconds and terminates the retained chance loop', () => {
    for (const clock of [1, 2]) {
      const s = chanceState([0, 0, 0.4, 0]);
      s.period = 4; s.clock = clock;
      s.teams[1].log.pts = 3;
      s.teams[0].timeoutsRemaining = 0;
      s.teams[1].clutch.foulUpThree = 'ALWAYS';
      let retained = true;
      let chances = 0;
      while (retained && chances < 5) { retained = chance(s, ...s.teams); chances++; }
      const fouls = s.result.events!.filter(e => e.type === 'FOUL');
      expect(fouls.length, `${clock}ds`).toBeGreaterThan(0);
      expect(fouls.every(e => e.clockDs > 0)).toBe(true);
      expect(retained).toBe(false);
      expect(chances).toBeLessThan(5);
      expect(s.result.shots).toHaveLength(0);
    }
  });

  it('runs real screen and handoff actions alongside ordinary basketball actions', () => {
    const game = tacticalInput();
    const result = simulateGame(game, { seed: 1, sink: 'full' });
    for (const action of ['PNR', 'OFF_BALL_SCREEN', 'HANDOFF', 'POST', 'DRIVE', 'PERIMETER']) {
      expect(result.events!.some(e => e.type === 'SHOT' && e.description.includes(` ${action} `)), action).toBe(true);
    }
  });

  it('preserves seeded replay, immutable inputs and scoring under every coverage and hunt policy', () => {
    const coverages = ['DROP', 'SWITCH_ALL', 'BLITZ_AND_RECOVER', 'ICE_SIDE_PNR', 'HIGH_HEDGE'] as const;
    const hunts = ['NONE', 'WEAKEST_PERIMETER_DEFENDER', 'SLOW_FOOTED_BIG', 'PLAYER_IN_FOUL_TROUBLE'] as const;
    for (let i = 0; i < coverages.length; i++) {
      const game = tacticalInput(17 + i);
      game.home.tactics.pnrHuntPolicy = hunts[i % hunts.length]!;
      game.away.tactics.pnrCoverageScheme = coverages[i]!;
      const before = structuredClone(game);
      const result = simulateGame(game, { seed: game.gameSeed, sink: 'full' });
      expect(simulateGame(game, { seed: game.gameSeed, sink: 'full' })).toEqual(result);
      const { events: _, ...stats } = result;
      expect(simulateGame(game, { seed: game.gameSeed, sink: 'stats' })).toEqual(stats);
      expect(game).toEqual(before);
      expect(result.durationDs).toBe(28800 + (result.periods - 4) * 3000);
      for (const team of result.teamLogs) {
        const players = result.playerLogs.filter(p => p.teamId === team.teamId);
        expect(players.reduce((n, p) => n + p.courtTimeDs, 0)).toBe(result.durationDs * 5);
        expect(team.pts).toBe(2 * team.fgm + team.fg3m + team.ftm);
        expect(result.shots.filter(s => s.teamId === team.teamId).length).toBe(team.fga);
      }
    }
  });
});
