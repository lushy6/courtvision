import { describe, expect, it } from 'vitest';
import { buildGoldenTeam } from './goldenFixture.generator.js';
import { GAME_ENGINE_VERSION, simulateGame } from './index.js';
import type { GameSimInput } from './gameTypes.js';

type Env = Partial<GameSimInput['env']>;
const input = (seed: number, env: Env = {}): GameSimInput => ({
  gameId: `atm-${seed}`, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: buildGoldenTeam('H', 55), away: buildGoldenTeam('A', 55),
  env: { homeCourtAdvantage: 0.02, ...env },
});
const run = (seed: number, env?: Env) => simulateGame(input(seed, env), { sink: 'full', seed });
const N = 60;
function agg(env: Env) {
  let pts = 0, poss = 0, ast = 0, fgm = 0, tov = 0;
  for (let seed = 1; seed <= N; seed++) for (const t of run(seed, env).teamLogs) { pts += t.pts; poss += t.possessions; ast += t.ast; fgm += t.fgm; tov += t.tov; }
  return { ortg: (100 * pts) / poss, astRate: ast / fgm, tovRate: tov / poss };
}

describe('P14-2 chemistry / P14-3 grudge atmosphere effects', () => {
  it('leave games without the inputs byte-identical, and mid-band chemistry inert', () => {
    for (const seed of [1, 2, 3]) {
      const base = JSON.stringify(run(seed));
      expect(JSON.stringify(run(seed, { chemistry: { home: 60, away: 60 }, rivalryIntensity: 40 }))).toBe(base);
    }
  });

  it('High chemistry lifts assists and trims turnovers; league ORtg stays inside 112.0-116.5 at every tier', () => {
    const base = agg({}), hi = agg({ chemistry: { home: 95, away: 95 } }), lo = agg({ chemistry: { home: 10, away: 10 } });
    expect(hi.astRate).toBeGreaterThan(base.astRate);
    expect(hi.tovRate).toBeLessThan(base.tovRate);
    for (const r of [base, hi, lo]) { expect(r.ortg).toBeGreaterThanOrEqual(112); expect(r.ortg).toBeLessThanOrEqual(116.5); }
    console.log(JSON.stringify({ base, hi, lo }));
  }, 300_000);

  it('a grudge match is deterministic and changes late-game play', () => {
    const g = (seed: number) => JSON.stringify(run(seed, { rivalryIntensity: 90 }));
    expect(g(5)).toBe(g(5));
    expect([1, 2, 3, 4, 5, 6].some((seed) => g(seed) !== JSON.stringify(run(seed)))).toBe(true);
  });
});
