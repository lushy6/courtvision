import { describe, expect, it } from 'vitest';
import { buildGoldenTeam } from './goldenFixture.generator.js';
import { GAME_ENGINE_VERSION, simulateGame } from './index.js';
import type { GameSimInput, TeamSnapshot } from './gameTypes.js';

// A star-led team: player 0 has double usage so the star-iso effect has a target.
const team = (id: string): TeamSnapshot => {
  const t = buildGoldenTeam(id, 55);
  return { ...t, players: t.players.map((p, i) => (i === 0 ? { ...p, usage: 2 } : p)) };
};
const input = (seed: number, playoffs?: boolean): GameSimInput => ({
  gameId: `po-${seed}`, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: team('H'), away: team('A'),
  env: { homeCourtAdvantage: 0.02, ...(playoffs === undefined ? {} : { playoffs }) },
});
const run = (seed: number, playoffs?: boolean) => simulateGame(input(seed, playoffs), { sink: 'full', seed });

describe('P11-4c playoff possession effects', () => {
  it('leave regular-season games byte-identical (flag absent or false)', () => {
    for (const seed of [1, 2, 3]) expect(JSON.stringify(run(seed, false))).toBe(JSON.stringify(run(seed)));
  });

  it('are deterministic for a playoff seed', () => {
    expect(JSON.stringify(run(9, true))).toBe(JSON.stringify(run(9, true)));
  });

  it('cut transition, lift mid-range and offensive rebounding, and blow fewer shooting fouls', () => {
    const N = 60;
    const agg = (playoffs: boolean) => {
      let shots = 0; let transition = 0; let mid = 0; let located = 0; let fga = 0; let orb = 0; let fta = 0; let starIso = 0; let starShots = 0;
      for (let seed = 1; seed <= N; seed++) {
        const r = run(seed, playoffs);
        for (const e of r.events ?? []) {
          if (e.type !== 'SHOT') continue;
          shots++;
          if (e.action === 'TRANSITION') transition++;
          if (e.playerId === 'H0' || e.playerId === 'A0') { starShots++; if (e.action === 'PERIMETER' || e.action === 'DRIVE') starIso++; }
        }
        for (const sh of r.shots) { located++; if (sh.zone === 'MID') mid++; }
        for (const t of r.teamLogs) { fga += t.fga; orb += t.orb; fta += t.fta; }
      }
      return { transition: transition / shots, mid: mid / located, fga, orb: orb / fga, fta: fta / fga, starIso: starIso / starShots };
    };
    const reg = agg(false);
    const po = agg(true);
    expect(po.transition).toBeLessThan(reg.transition);
    expect(po.mid).toBeGreaterThan(reg.mid);
    expect(po.orb).toBeGreaterThan(reg.orb);
    expect(po.fta).toBeLessThan(reg.fta);
    expect(po.starIso).toBeGreaterThan(reg.starIso);
    console.log(JSON.stringify({ reg, po }));
  });
});
