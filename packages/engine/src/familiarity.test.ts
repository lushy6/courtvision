import { describe, expect, it, vi } from 'vitest';
import { Rng } from '@nba/core';
import { FAMILIARITY_EFFECTS } from './familiarity.js';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { simulateGame, GAME_ENGINE_VERSION } from './simulateGame.js';
import type { GameSimInput, TeamSnapshot } from './gameTypes.js';

const team = (id: string): TeamSnapshot => ({
  id, name: id, tactics: { tempo: 1, threePointBias: 0 },
  players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, name: `${id}${i}`, positions: i % 5 === 4 ? ['C'] as ['C'] : ['PG'] as ['PG'],
    heightIn: 78, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(60), badgeMask: 0, freshness: 100, available: true, usage: 1, threePointTendency: 0.4 })),
  rotation: { players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: i < 5 ? 30 : 18, starter: i < 5 })) },
});
const input = (seed: number, familiarity?: GameSimInput['env']['familiarity']): GameSimInput => ({
  gameId: 'fam', engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: team('H'), away: team('A'),
  env: { homeCourtAdvantage: 0, ...(familiarity ? { familiarity } : {}) },
});
const play = (g: GameSimInput) => simulateGame(g, { seed: g.gameSeed, sink: 'full' });

describe('familiarity cost', () => {
  it('changes nothing when absent or zero', () => {
    for (const seed of [1, 2, 3]) {
      const base = play(input(seed));
      expect(play(input(seed, {}))).toEqual(base);
      expect(play(input(seed, { home: 0, away: 0 }))).toEqual(base);
    }
  });

  /** Every probability the engine rolls against, in order. */
  const rolls = (seed: number, familiarity?: GameSimInput['env']['familiarity']) => {
    const spy = vi.spyOn(Rng.prototype, 'chance');
    play(input(seed, familiarity));
    const out = spy.mock.calls.map(c => c[0]);
    spy.mockRestore();
    return out;
  };

  it('raises the unsettled side turnover chance by exactly the tuned amount, scaled by the cost', () => {
    expect(FAMILIARITY_EFFECTS).toEqual({ turnover: 0.002, opponentMakeLogit: 0.007 });
    for (const cost of [1, 0.45]) {
      // Both sides unsettled, so the first rolls of either team shift; outcomes only split once a draw falls in the gap.
      const base = rolls(7), fresh = rolls(7, { home: cost, away: cost });
      const shifts = base.slice(0, 40).map((p, i) => fresh[i]! - p);
      expect(shifts.some(d => Math.abs(d - FAMILIARITY_EFFECTS.turnover * cost) < 1e-9)).toBe(true);
      expect(shifts.every(d => d > -1e-12)).toBe(true);
    }
  });

  it('costs the unsettled side turnovers on offense and points on defense', { timeout: 120_000 }, () => {
    const sum = (familiarity?: GameSimInput['env']['familiarity']) => {
      let tov = 0, allowed = 0;
      for (let seed = 1; seed <= 8000; seed++) {
        const r = simulateGame(input(seed, familiarity), { seed, sink: 'stats' });
        tov += r.teamLogs.find(t => t.teamId === 'H')!.tov;
        allowed += r.box.awayScore;
      }
      return { tov, allowed };
    };
    const settled = sum(), fresh = sum({ home: 1 });
    expect(fresh.tov).toBeGreaterThan(settled.tov * 1.007);
    expect(fresh.allowed).toBeGreaterThan(settled.allowed * 1.001);
  });

  it('rejects values outside 0..1', () => {
    expect(() => play(input(1, { away: 1.2 }))).toThrow(/familiarity/);
  });
});
