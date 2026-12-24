import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import * as engine from './index.js';
import type { GameSimInput, GameResult, TeamSnapshot } from './gameTypes.js';
import { resolveGameProfile } from './gameProfile.js';

export function team(id: string, rating = 50, count = 10): TeamSnapshot {
  return {
    id, name: id, tactics: { tempo: 1, threePointBias: 0 },
    players: Array.from({ length: count }, (_, i) => ({
      playerId: `${id}${i}`, name: `${id} player ${i}`, positions: ['PG', 'SG', 'SF', 'PF', 'C'].slice(i % 5, i % 5 + 1) as ['PG'],
      heightIn: 74 + i % 5 * 2, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(rating),
      freshness: 100, available: true, usage: 1, threePointTendency: 0.42,
    })),
    rotation: { players: Array.from({ length: count }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: i < 5 ? 30 : 18, starter: i < 5 })) },
  };
}
export function input(seed = 1): GameSimInput {
  return { gameId: 'test', engineVersion: engine.GAME_ENGINE_VERSION, gameSeed: seed, home: team('H'), away: team('A'), env: { homeCourtAdvantage: 0.02 } };
}
const run = (seed = 1, game = input(seed), sink: 'stats' | 'full' = 'full') => engine.simulateGame(game, { seed, sink });
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function conserve(r: GameResult) {
  expect(r.durationDs).toBe(28800 + (r.periods - 4) * 3000);
  expect(r.box.homeScore).not.toBe(r.box.awayScore);
  for (const [index, id] of [r.homeTeamId, r.awayTeamId].entries()) {
    const players = r.playerLogs.filter(p => p.teamId === id);
    const log = r.teamLogs.find(t => t.teamId === id)!;
    expect(sum(players.map(p => p.courtTimeDs))).toBe(5 * r.durationDs);
    expect(sum(r.stints.filter(s => s.teamId === id).map(s => s.startClockDs - s.endClockDs))).toBe(r.durationDs);
    expect(sum(players.map(p => p.plusMinus))).toBe(5 * (index === 0 ? r.box.homeScore - r.box.awayScore : r.box.awayScore - r.box.homeScore));
    for (const key of ['pts','fgm','fga','fg3m','fg3a','ftm','fta','orb','drb','ast','stl','blk','tov','pf'] as const) {
      expect(sum(players.map(p => p[key]))).toBe(log[key]);
    }
    expect(log.pts).toBe(2 * log.fgm + log.fg3m + log.ftm);
    expect(log.pts).toBe(sum(r.box.periodScores.map(p => index === 0 ? p.home : p.away)));
    const shots = r.shots.filter(s => s.teamId === id);
    expect(shots.length).toBe(log.fga);
    expect(shots.filter(s => s.made).length).toBe(log.fgm);
    expect(shots.filter(s => s.zone === 'THREE').length).toBe(log.fg3a);
    expect(shots.filter(s => s.zone === 'THREE' && s.made).length).toBe(log.fg3m);
    expect(log.ast).toBeLessThanOrEqual(log.fgm);
    for (const p of players) {
      const stints = r.stints.filter(s => s.teamId === id && s.playerIds.includes(p.playerId));
      expect(sum(stints.map(s => s.startClockDs - s.endClockDs))).toBe(p.courtTimeDs);
      expect(sum(stints.map(s => s.pointsFor - s.pointsAgainst))).toBe(p.plusMinus);
      expect(p.courtTimeDs).toBeLessThanOrEqual(r.durationDs);
    }
  }
  for (const stint of r.stints) { expect(new Set(stint.playerIds).size).toBe(5); expect(stint.endClockDs).toBeGreaterThanOrEqual(0); }
  for (const e of [...(r.events ?? []), ...r.shots]) {
    expect(Number.isInteger(e.clockDs)).toBe(true);
    expect(e.clockDs).toBeGreaterThanOrEqual(0);
    expect(e.clockDs).toBeLessThanOrEqual(e.period < 5 ? 7200 : 3000);
    expect(e.shotClockDs).toBeGreaterThanOrEqual(0);
    expect(e.shotClockDs).toBeLessThanOrEqual(240);
  }
}

describe('single game simulation', () => {
  it('selects a distinct fixed profile for the League 2K27 ratings source', () => {
    expect(resolveGameProfile().id).toBe('initial-imported-2026-27-fit-1');
    const profile = resolveGameProfile('nba2k27-v1');
    expect(profile.id).toBe('nba2k27-v1');
    expect(profile).not.toEqual(resolveGameProfile());
  });

  it('exports the versioned pure simulator', () => { expect(engine.simulateGame).toBeTypeOf('function'); expect(engine.GAME_ENGINE_VERSION).toBeTypeOf('string'); });
  it('replays exactly and does not mutate immutable snapshots or attribute buffers', () => {
    const game = input(); const before = structuredClone(game);
    const first = run(1, game); expect(run(1, game)).toEqual(first); expect(game).toEqual(before);
    expect(run(2).shots).not.toEqual(first.shots);
  });
  it('conserves all box, score, shot, stint, time and plus-minus totals across seeds', () => { for (let seed = 0; seed < 30; seed++) conserve(run(seed)); });
  it('emits full events without changing outcomes or consuming extra random draws', () => {
    const { events, ...full } = run(); expect(events!.length).toBeGreaterThan(300); expect(run(1, input(), 'stats')).toEqual(full);
  });
  it('replays independently of snapshot roster and rotation entry ordering', () => {
    const game = input(); const first = run(1, game);
    game.home = { ...game.home, players: [...game.home.players].reverse(), rotation: { players: [...game.home.rotation.players].reverse() } };
    game.away = { ...game.away, players: [...game.away.players].reverse(), rotation: { players: [...game.away.rotation.players].reverse() } };
    expect(run(1, game)).toEqual(first);
  });
  it('rotates bench players at stoppages while excluding unavailable players', () => {
    const game = input(); game.home.players[9]!.available = false;
    const r = run(1, game); expect(r.playerLogs.find(p => p.playerId === 'H9')!.courtTimeDs).toBe(0);
    expect(r.playerLogs.filter(p => p.teamId === 'H' && p.courtTimeDs > 0).length).toBeGreaterThan(5);
    expect(r.events!.some(e => e.type === 'SUBSTITUTION')).toBe(true);
    expect(r.energyEnd.every(p => p.energy >= 0 && p.energy <= 100)).toBe(true);
  });
  it('keeps omitted and zero-target reserves out of normal rotations', () => {
    for (let seed = 0; seed < 5; seed++) {
      const game = input(seed);
      for (const side of ['home', 'away'] as const) {
        game[side] = team(side === 'home' ? 'H' : 'A', 50, 15);
        game[side].rotation.players = game[side].rotation.players.slice(0, 11).map((p, i) => ({ ...p, targetMinutes: i < 5 ? 32 : i < 10 ? 16 : 0 }));
      }
      const r = run(seed, game);
      expect(r.playerLogs.filter(p => Number(p.playerId.slice(1)) >= 10).every(p => p.courtTimeDs === 0)).toBe(true);
    }
  });
  it('continues tied regulation through complete overtime periods', () => {
    let overtime: GameResult | undefined;
    for (let seed = 0; seed < 300 && !overtime; seed++) { const r = run(seed); if (r.periods > 4) overtime = r; }
    expect(overtime).toBeDefined(); conserve(overtime!);
    expect(sum(overtime!.box.periodScores.slice(0, 4).map(p => p.home - p.away))).toBe(0);
  });
  it('gives a substantially stronger roster a reliable advantage over a seeded batch', () => {
    let wins = 0; let margin = 0;
    for (let seed = 0; seed < 80; seed++) { const game = input(seed); game.home = team('H', 80); game.away = team('A', 30); const r = run(seed, game, 'stats'); wins += Number(r.box.homeScore > r.box.awayScore); margin += r.box.homeScore - r.box.awayScore; }
    expect(wins).toBeGreaterThan(65); expect(margin / 80).toBeGreaterThan(15);
  });
  it('rejects invalid versions, seeds, identities, rotations and attributes', () => {
    for (const mutate of [
      (g: GameSimInput) => { g.engineVersion = 'future'; },
      (g: GameSimInput) => { g.gameSeed = -1; },
      (g: GameSimInput) => { g.away.id = g.home.id; },
      (g: GameSimInput) => { g.away.players[0]!.playerId = g.home.players[0]!.playerId; },
      (g: GameSimInput) => { g.home.players[0]!.attrs = new Int16Array(1); },
      (g: GameSimInput) => { g.home.players[0]!.attrs[0] = 101; },
      (g: GameSimInput) => { g.home.rotation.players[0]!.playerId = 'missing'; },
      (g: GameSimInput) => { g.home.players.forEach(p => { p.available = false; }); },
    ]) { const game = input(); mutate(game); expect(() => run(1, game)).toThrow(); }
    expect(() => run(NaN)).toThrow(); expect(() => run(2, input(1))).toThrow();
  });
});
