import { describe, expect, it } from 'vitest';
import { buildGoldenTeam } from './goldenFixture.generator.js';
import { GAME_ENGINE_VERSION, simulateGame } from './index.js';
import { COACH_PERK_EFFECTS as E, perkDrainFactor, perkMakeLogit, perkTurnoverFactor, type CoachPerkTiers } from './coachPerks.js';
import type { GameState, PlayerState, TeamState } from './gameState.js';
import type { GameSimInput } from './gameTypes.js';

type Env = Partial<GameSimInput['env']>;
const input = (seed: number, env: Env = {}): GameSimInput => ({
  gameId: `perk-${seed}`, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: buildGoldenTeam('H', 55), away: buildGoldenTeam('A', 55),
  env: { homeCourtAdvantage: 0.02, ...env },
});
const run = (seed: number, env?: Env) => simulateGame(input(seed, env), { sink: 'full', seed });
const N = 60;
const both = (t: CoachPerkTiers): Env => ({ coachPerks: { home: t, away: t } });
function agg(env: Env) {
  let pts = 0, poss = 0, tov = 0, stl = 0, fg3a = 0, fg3m = 0, fta = 0;
  for (let seed = 1; seed <= N; seed++) for (const t of run(seed, env).teamLogs) {
    pts += t.pts; poss += t.possessions; tov += t.tov; stl += t.stl; fg3a += t.fg3a; fg3m += t.fg3m; fta += t.fta;
  }
  return { ortg: (100 * pts) / poss, tovRate: tov / poss, stlShare: stl / tov, fg3: fg3m / fg3a, ftaRate: fta / poss };
}

describe('COACH-4 offense/defense perks', () => {
  it('leave games without perks byte-identical and replay perk games identically', () => {
    for (const seed of [1, 2]) {
      const base = JSON.stringify(run(seed));
      expect(JSON.stringify(run(seed, { coachPerks: {} }))).toBe(base);
      const gold = both({ PNR_SURGEON: 3, PAINT_FORTRESS: 3 });
      expect(JSON.stringify(run(seed, gold))).toBe(JSON.stringify(run(seed, gold)));
    }
  });

  it('Passing Lane Hawks raises turnovers and the stolen share; Closeout Discipline trims 3PT% and foul shots', () => {
    const base = agg({}), hawks = agg(both({ PASSING_LANE_HAWKS: 3 })), closeout = agg(both({ CLOSEOUT_DISCIPLINE: 3 }));
    expect(hawks.tovRate).toBeGreaterThan(base.tovRate);
    expect(hawks.stlShare).toBeGreaterThan(base.stlShare);
    expect(closeout.fg3).toBeLessThan(base.fg3);
    expect(closeout.ftaRate).toBeLessThan(base.ftaRate);
  });

  it('Gold offense perks stay bounded: league ORtg moves under 3 points and stays in 105-125', () => {
    const base = agg({}), off = agg(both({ PACE_AND_SPACE: 3, PNR_SURGEON: 3, MISMATCH_HUNTER: 3 }));
    expect(off.ortg).toBeGreaterThan(base.ortg);
    expect(off.ortg - base.ortg).toBeLessThan(3);
    expect(off.ortg).toBeGreaterThan(105);
    expect(off.ortg).toBeLessThan(125);
  });

  it('bounds combined Gold tactical and fatigue perks in regular games and short playoff rotations', () => {
    const gold: CoachPerkTiers = { PACE_AND_SPACE: 3, PNR_SURGEON: 3, MISMATCH_HUNTER: 3, HALF_COURT_EXECUTIONER: 3,
      PAINT_FORTRESS: 3, PASSING_LANE_HAWKS: 3, CLOSEOUT_DISCIPLINE: 3, ATO_SAVANT: 3, SERIES_CHESSMASTER: 3, IRON_LUNGS: 3, LATE_GAME_POISE: 3 };
    const aggregate = (playoffs: boolean, perks: boolean) => {
      let points = 0, possessions = 0, turnovers = 0;
      for (let seed = 1; seed <= N; seed++) {
        const game = input(seed, { playoffs, ...(perks ? both(gold) : {}) });
        if (playoffs) for (const team of [game.home, game.away]) team.rotation.players.forEach((p,i) => { p.targetMinutes = i < 4 ? 40 : i < 8 ? 20 : 0; });
        const before = seed === 1 ? JSON.stringify(game) : null;
        const result = simulateGame(game, { sink: 'full', seed });
        if (before) expect(JSON.stringify(game)).toBe(before);
        for (const t of result.teamLogs) { points += t.pts; possessions += t.possessions; turnovers += t.tov; }
      }
      return { ortg: 100 * points / possessions, turnoverRate: turnovers / possessions };
    };
    for (const playoffs of [false, true]) {
      const baseline = aggregate(playoffs, false), combined = aggregate(playoffs, true);
      expect(Math.abs(combined.ortg - baseline.ortg)).toBeLessThan(4);
      expect(combined.ortg).toBeGreaterThan(100); expect(combined.ortg).toBeLessThan(125);
      expect(combined.turnoverRate).toBeGreaterThan(0.08); expect(combined.turnoverRate).toBeLessThan(0.22);
    }
  });
});

describe('COACH-4 tactical perks', () => {
  const player = (target: number) => ({ target }) as PlayerState;
  const team = (pts: number, targets: number[]) => ({ log: { pts }, court: [], players: targets.map(player) }) as unknown as TeamState;
  const state = (perks: CoachPerkTiers, env: Partial<GameSimInput['env']>, period = 2, clock = 6000) => {
    const home = team(100, [40, 38, 36, 34, 30, 30, 20, 12]), away = team(98, [40, 38, 36, 34, 30, 30, 20, 12, 0, 0]);
    return { s: { input: { env: { homeCourtAdvantage: 0, ...env, coachPerks: { home: perks } } }, teams: [home, away], period, clock } as unknown as GameState, home, away };
  };

  it('ATO Savant lifts only the after-timeout shot; Series Chessmaster only in playoff inputs', () => {
    const { s, home, away } = state({ ATO_SAVANT: 2, SERIES_CHESSMASTER: 1 }, {});
    expect(perkMakeLogit(s, home, away, 'POST', 2, false)).toBe(0);
    expect(perkMakeLogit(s, home, away, 'POST', 2, true)).toBe(E.atoLogit[1]);
    const po = state({ SERIES_CHESSMASTER: 3 }, { playoffs: true });
    expect(perkMakeLogit(po.s, po.home, po.away, 'POST', 2, false)).toBe(E.chessLogit[2]);
    expect(perkMakeLogit(po.s, po.away, po.home, 'POST', 2, false)).toBe(0);
  });

  it('Late-Game Poise trims turnovers only in the clutch window', () => {
    const early = state({ LATE_GAME_POISE: 3 }, {});
    expect(perkTurnoverFactor(early.s, early.home, early.away, false)).toBe(1);
    const c = state({ LATE_GAME_POISE: 3 }, {}, 4, 1200);
    expect(perkTurnoverFactor(c.s, c.home, c.away, false)).toBe(E.poiseTurnoverFactor[2]);
  });

  it('Iron Lungs softens drain for 38+ MPG targets in a <= 8-man playoff rotation only', () => {
    const po = state({ IRON_LUNGS: 1 }, { playoffs: true });
    expect(perkDrainFactor(po.s, po.home, player(40))).toBe(E.ironLungsDrainFactor[0]);
    expect(perkDrainFactor(po.s, po.home, player(36))).toBe(1);
    const reg = state({ IRON_LUNGS: 1 }, {});
    expect(perkDrainFactor(reg.s, reg.home, player(40))).toBe(1);
    const deep = state({ IRON_LUNGS: 3 }, { playoffs: true });
    deep.home.players.push(player(10));
    expect(perkDrainFactor(deep.s, deep.home, player(40))).toBe(1);
  });
});
