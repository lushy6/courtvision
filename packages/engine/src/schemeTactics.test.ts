import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { simulateGame, GAME_ENGINE_VERSION } from './simulateGame.js';
import { LiveGameSession } from './liveGame.js';
import { exposureLevel, foulCaution, nextExposure, resolveSchemeMods } from './schemeTactics.js';
import { rotate } from './gameLineups.js';
import type { GameResult, GameSimInput, PlayEvent, TeamSnapshot, TeamTactics } from './gameTypes.js';

type Extra = Partial<TeamTactics>;

/** H0 is the clear top option; A0 is a weak perimeter defender; one big per side. */
function team(id: string, extra: Extra): TeamSnapshot {
  return {
    id, name: id, tactics: { tempo: 1, threePointBias: 0, ...extra },
    players: Array.from({ length: 10 }, (_, i) => {
      const attrs = new Int16Array(ATTRIBUTE_KEYS.length).fill(60);
      if (i === 1) attrs[ATTRIBUTE_KEYS.indexOf('perimeterContest')] = 10;
      return { playerId: `${id}${i}`, name: `${id}${i}`, positions: i % 5 === 4 ? ['C'] as ['C'] : ['PG'] as ['PG'],
        heightIn: i % 5 === 4 ? 84 : 76, attrs, badgeMask: 0, freshness: 100, available: true, usage: i === 0 ? 3 : 1, threePointTendency: 0.4 };
    }),
    rotation: { players: Array.from({ length: 10 }, (_, i) => ({ playerId: `${id}${i}`, targetMinutes: i < 5 ? 30 : 18, starter: i < 5 })) },
  };
}
const input = (seed: number, home: Extra = {}, away: Extra = {}): GameSimInput => ({
  gameId: 'scheme', engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: team('H', home), away: team('A', away), env: { homeCourtAdvantage: 0 },
});

function traced(game: GameSimInput): { hash: string; draws: number } {
  const spy = vi.spyOn(Rng.prototype, 'nextU32');
  const result = simulateGame(game, { seed: game.gameSeed, sink: 'full' });
  const draws = spy.mock.calls.length;
  spy.mockRestore();
  return { hash: createHash('sha256').update(JSON.stringify(result)).digest('hex'), draws };
}

const NEUTRAL: Extra = { defenseScheme: 'MAN', helpPolicy: 'STANDARD', playbook: 'BALANCED', isoHunt: false, transitionPolicy: 'STANDARD', reboundPolicy: 'NORMAL', foulTroublePolicy: 'STANDARD' };
const ALL_ON: Extra = { defenseScheme: 'ZONE_2_3', helpPolicy: 'NAIL_HELP', playbook: 'SPAIN_PNR', isoHunt: true, transitionPolicy: 'PUSH', reboundPolicy: 'CRASH', foulTroublePolicy: 'CONSERVATIVE' };

describe('neutral identity and replay', () => {
  it('gives byte-identical results and draw counts when neutral values are spelled out', () => {
    for (let seed = 1; seed <= 12; seed++) {
      // Existing blitz/switch games must not start tracking exposure.
      const base: Extra = seed % 2 ? { pnrCoverageScheme: 'BLITZ_AND_RECOVER' } : { pnrCoverageScheme: 'SWITCH_ALL' };
      expect(traced(input(seed, { ...base, ...NEUTRAL }, { ...base, ...NEUTRAL }))).toEqual(traced(input(seed, base, base)));
    }
  });

  it.each(['BLITZ_AND_RECOVER', 'SWITCH_ALL'] as const)('treats a live explicit-neutral SET_TACTIC as absent in a %s game', (coverage) => {
    const play = (extra: Extra) => {
      const session = new LiveGameSession({ ...input(4, { pnrCoverageScheme: coverage }, { pnrCoverageScheme: coverage }), commandLog: [] });
      for (let i = 0; i < 6; i++) session.stepToNextDeadBall();
      session.applyCommand({ teamId: 'H', type: 'SET_TACTIC', payload: { tempo: 1.05, threePointBias: 0.05, ...extra } });
      const echoed = session.getState().home.tactics;
      const result = session.simulateToEnd();
      return { echoed, played: { box: result.box, logs: result.playerLogs, events: result.events, energy: result.energyEnd }, exposure: session.teams.map(t => t.exposure) };
    };
    const spelled = play(NEUTRAL), absent = play({});
    expect(spelled.echoed).toMatchObject({ tempo: 1.05, threePointBias: 0.05, ...NEUTRAL });
    expect(spelled.played).toEqual(absent.played);
    expect(spelled.exposure).toEqual([0, 0]);
  });

  it('replays the same seed identically with every setting on', () => {
    expect(traced(input(5, ALL_ON, ALL_ON))).toEqual(traced(input(5, ALL_ON, ALL_ON)));
  });

  it('applies a live SET_TACTIC without drawing and replays it from the command log', () => {
    const game = { ...input(9), commandLog: [] };
    const session = new LiveGameSession(game);
    for (let i = 0; i < 5; i++) session.stepToNextDeadBall();
    const spy = vi.spyOn(Rng.prototype, 'nextU32');
    session.applyCommand({ teamId: 'H', type: 'SET_TACTIC', payload: ALL_ON });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(session.teams[0].scheme).toEqual(resolveSchemeMods({ tempo: 1, threePointBias: 0, ...ALL_ON }));
    expect(session.getState().home.tactics).toMatchObject(ALL_ON);
    session.stepToNextDeadBall();
    session.applyCommand({ teamId: 'H', type: 'SET_TACTIC', payload: NEUTRAL });
    expect(session.teams[0].exposure).toBe(0);
    session.applyCommand({ teamId: 'H', type: 'SET_TACTIC', payload: { playbook: 'CHICAGO' } });
    const live = session.simulateToEnd();
    // The snapshot is untouched; only the log carries the changes.
    expect(game.home.tactics.playbook).toBeUndefined();
    const replay = simulateGame({ ...game, commandLog: session.getCommandLog() }, { seed: game.gameSeed, sink: 'full' });
    expect(replay.box).toEqual(live.box);
    expect(replay.playerLogs).toEqual(live.playerLogs);
    expect(replay.events).toEqual(live.events);
    expect(live.box).not.toEqual(simulateGame(input(9), { seed: 9, sink: 'full' }).box);
  });

  it('refuses unknown values in snapshots and live commands', () => {
    for (const bad of [{ defenseScheme: 'BOX' }, { helpPolicy: 'X' }, { playbook: 'X' }, { isoHunt: 'yes' }, { transitionPolicy: 'X' }, { reboundPolicy: 'X' }, { foulTroublePolicy: 'X' }]) {
      const key = Object.keys(bad)[0]!;
      expect(() => simulateGame(input(1, bad as Extra), { seed: 1, sink: 'stats' })).toThrow(key);
      const session = new LiveGameSession(input(1));
      expect(() => session.applyCommand({ teamId: 'H', type: 'SET_TACTIC', payload: bad })).toThrow(`Invalid ${key}`);
    }
  });
});

describe('scheme exposure meter', () => {
  const zone = resolveSchemeMods({ tempo: 1, threePointBias: 0, defenseScheme: 'ZONE_2_3' });
  const tag = resolveSchemeMods({ tempo: 1, threePointBias: 0, helpPolicy: 'LOW_MAN_TAG' });
  const plain = resolveSchemeMods({ tempo: 1, threePointBias: 0 });

  it('builds on pressure and zone looks, decays otherwise and stays within 0..40', () => {
    expect(nextExposure(10, 'PNR', 'BLITZ_AND_RECOVER', tag)).toBe(12);
    expect(nextExposure(10, 'PNR', 'HIGH_HEDGE', zone)).toBe(12);
    expect(nextExposure(10, 'PNR', 'SWITCH_ALL', tag)).toBe(11);
    expect(nextExposure(10, 'DRIVE', 'DROP', zone)).toBe(11);
    expect(nextExposure(10, 'DRIVE', 'BLITZ_AND_RECOVER', tag)).toBe(9);
    expect(nextExposure(39, 'PNR', 'BLITZ_AND_RECOVER', tag)).toBe(40);
    expect(nextExposure(0, 'POST', 'DROP', tag)).toBe(0);
    expect(nextExposure(20, 'PNR', 'BLITZ_AND_RECOVER', plain)).toBe(0);
    expect([exposureLevel(16), exposureLevel(28), exposureLevel(40)]).toEqual([0, 0.5, 1]);
  });

  it('tracks only teams that chose a scheme or help rule', () => {
    const run = (away: Extra) => { const s = new LiveGameSession(input(3, {}, away)); for (let i = 0; i < 12; i++) s.stepToNextDeadBall(); return s.teams[1].exposure; };
    expect(run({ pnrCoverageScheme: 'BLITZ_AND_RECOVER' })).toBe(0);
    expect(run({ defenseScheme: 'ZONE_2_3' })).toBeGreaterThan(0);
  });
});

describe('foul trouble policy', () => {
  const POLICIES = ['STANDARD', 'CONSERVATIVE', 'IGNORE'] as const;
  it('penalizes earlier when conservative and never when ignored', () => {
    const at = (policy: typeof POLICIES[number]) => [[1, 1], [2, 1], [2, 2], [3, 3], [4, 3]].map(([pf, period]) => foulCaution(policy, pf!, period!, 4000));
    expect(at('STANDARD')).toEqual([0, 350, 0, 0, 350]);
    expect(at('CONSERVATIVE')).toEqual([0, 900, 900, 900, 900]);
    expect(at('IGNORE')).toEqual([0, 0, 0, 0, 0]);
    expect([foulCaution('CONSERVATIVE', 5, 4, 4000), foulCaution('CONSERVATIVE', 5, 4, 2000), foulCaution('STANDARD', 5, 4, 4000)]).toEqual([900, 0, 0]);
  });

  /** Third quarter, everyone on his minutes plan; the first starter has `pf` fouls. */
  const after = (foulTroublePolicy: typeof POLICIES[number], pf: number, benched = false) => {
    const session = new LiveGameSession(input(1, { foulTroublePolicy }));
    const s = session.s, team = session.teams[0];
    s.period = 3; s.clock = 5000; s.elapsed = 18000;
    for (const p of team.players) p.log.courtTimeDs = Math.round(p.target / 48 * s.elapsed);
    const starter = team.court[0]!;
    starter.log.pf = pf;
    if (benched) {
      starter.log.courtTimeDs -= 600;
      team.court = [...team.court.slice(1), team.players.find(p => !team.court.includes(p))!];
    }
    rotate(s);
    return team.court.includes(starter);
  };

  it('changes who is on the floor after the next stoppage', () => {
    expect(after('STANDARD', 3)).toBe(true);
    expect(after('CONSERVATIVE', 3)).toBe(false);
    expect(after('STANDARD', 4, true)).toBe(false);
    expect(after('IGNORE', 4, true)).toBe(true);
  });
});

/** Totals for the home offense (H) over many seeds; `away` is the defense it faces. */
interface Totals { shots: PlayEvent[]; tov: number; opponentTov: number; orb: number; opponentDrb: number; ast: number; fgm: number; possessions: number; energy: number; opponentEnergy: number }
const SEEDS = 250;
const cache = new Map<string, Totals>();
function totals(home: Extra = {}, away: Extra = {}): Totals {
  const key = JSON.stringify([home, away]);
  const hit = cache.get(key);
  if (hit) return hit;
  const t: Totals = { shots: [], tov: 0, opponentTov: 0, orb: 0, opponentDrb: 0, ast: 0, fgm: 0, possessions: 0, energy: 0, opponentEnergy: 0 };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r: GameResult = simulateGame(input(seed, home, away), { seed, sink: 'full' });
    const [h, a] = r.teamLogs as [GameResult['teamLogs'][number], GameResult['teamLogs'][number]];
    for (const e of r.events!) if (e.type === 'SHOT' && e.teamId === 'H') t.shots.push(e);
    t.tov += h.tov; t.opponentTov += a.tov; t.orb += h.orb; t.opponentDrb += a.drb; t.ast += h.ast; t.fgm += h.fgm; t.possessions += h.possessions;
    for (const e of r.energyEnd) if (e.playerId.startsWith('H')) t.energy += e.energy; else t.opponentEnergy += e.energy;
  }
  cache.set(key, t);
  return t;
}
const share = (t: Totals, f: (e: PlayEvent) => boolean) => t.shots.filter(f).length / t.shots.length;
const pct = (t: Totals, f: (e: PlayEvent) => boolean) => { const s = t.shots.filter(f); return s.filter(e => e.made).length / s.length; };
const three = (e: PlayEvent) => e.zone === 'THREE';
const inside = (e: PlayEvent) => e.zone === 'RIM' || e.zone === 'PAINT';
const action = (a: PlayEvent['action']) => (e: PlayEvent) => e.action === a;

describe('each setting moves results in its direction, with a cost', () => {
  it('2-3 zone: protects the paint, concedes threes and offensive boards', () => {
    const base = totals(), zone = totals({}, { defenseScheme: 'ZONE_2_3' });
    expect(pct(zone, inside)).toBeLessThan(pct(base, inside));
    expect(share(zone, three)).toBeGreaterThan(share(base, three));
    expect(pct(zone, three)).toBeGreaterThan(pct(base, three));
    expect(zone.orb / (zone.orb + zone.opponentDrb)).toBeGreaterThan(base.orb / (base.orb + base.opponentDrb));
  });

  it('match-up zone: softer paint protection for extra legs spent', () => {
    const base = totals(), zone = totals({}, { defenseScheme: 'MATCHUP_ZONE' });
    expect(pct(zone, inside)).toBeLessThan(pct(base, inside));
    expect(share(zone, three)).toBeGreaterThan(share(base, three));
    expect(zone.opponentEnergy).toBeLessThan(base.opponentEnergy);
  });

  it('low-man tag: fewer roll looks inside, more corner threes off the pick-and-roll', () => {
    const base = totals(), tag = totals({}, { helpPolicy: 'LOW_MAN_TAG' });
    const pnrThrees = (t: Totals) => t.shots.filter(e => e.action === 'PNR' && three(e)).length / t.shots.filter(action('PNR')).length;
    expect(pnrThrees(tag)).toBeGreaterThan(pnrThrees(base));
  });

  it('nail help: stops drives and forces drive turnovers, leaving kick-out shooters', () => {
    const base = totals(), nail = totals({}, { helpPolicy: 'NAIL_HELP' });
    const catchThree = (e: PlayEvent) => three(e) && (e.action === 'OFF_BALL_SCREEN' || e.action === 'HANDOFF');
    expect(pct(nail, action('DRIVE'))).toBeLessThan(pct(base, action('DRIVE')));
    expect(nail.tov).toBeGreaterThan(base.tov);
    expect(pct(nail, catchThree)).toBeGreaterThan(pct(base, catchThree));
  });

  it('stay home: fewer threes, easier drives', () => {
    const base = totals(), home = totals({}, { helpPolicy: 'STAY_HOME' });
    expect(share(home, three)).toBeLessThan(share(base, three));
    expect(pct(home, action('DRIVE'))).toBeGreaterThan(pct(base, action('DRIVE')));
  });

  it('playbooks reshape the shot diet and pay for it', () => {
    const base = totals();
    const horns = totals({ playbook: 'HORNS' });
    expect(share(horns, action('PNR'))).toBeGreaterThan(share(base, action('PNR')));
    expect(share(horns, action('HANDOFF'))).toBeLessThan(share(base, action('HANDOFF')));
    const five = totals({ playbook: 'FIVE_OUT' });
    expect(share(five, action('DRIVE'))).toBeGreaterThan(share(base, action('DRIVE')));
    expect(share(five, action('POST'))).toBeLessThan(share(base, action('POST')));
    expect(share(five, three)).toBeGreaterThan(share(base, three));
    expect(five.orb).toBeLessThan(base.orb);
    const chicago = totals({ playbook: 'CHICAGO' });
    expect(share(chicago, action('HANDOFF'))).toBeGreaterThan(share(base, action('HANDOFF')) * 1.4);
    expect(share(chicago, action('POST'))).toBeLessThan(share(base, action('POST')));
    expect(chicago.tov / chicago.possessions).toBeGreaterThan(base.tov / base.possessions);
    const spain = totals({ playbook: 'SPAIN_PNR' });
    expect(share(spain, action('PNR'))).toBeGreaterThan(share(base, action('PNR')));
    expect(spain.tov / spain.possessions).toBeGreaterThan(base.tov / base.possessions);
  });

  it('iso hunt: the top option beats up the weak defender, slower and with fewer assists', () => {
    const base = totals(), iso = totals({ isoHunt: true });
    const star = (e: PlayEvent) => e.playerId === 'H0' && (e.action === 'DRIVE' || e.action === 'PERIMETER');
    expect(pct(iso, star)).toBeGreaterThan(pct(base, star));
    expect(iso.possessions).toBeLessThan(base.possessions);
    expect(iso.ast / iso.fgm).toBeLessThan(base.ast / base.fgm);
  });

  it('push runs more and tires; set walks it up and protects the ball', () => {
    const base = totals(), push = totals({ transitionPolicy: 'PUSH' }), set = totals({ transitionPolicy: 'SET' });
    expect(share(push, action('TRANSITION'))).toBeGreaterThan(share(base, action('TRANSITION')));
    expect(share(set, action('TRANSITION'))).toBeLessThan(share(base, action('TRANSITION')));
    expect(push.energy).toBeLessThan(base.energy);
    expect(push.tov / push.possessions).toBeGreaterThan(base.tov / base.possessions);
    expect(set.tov / set.possessions).toBeLessThan(base.tov / base.possessions);
    expect(set.possessions).toBeLessThan(base.possessions);
  });

  it('crashing trades offensive boards against transition defense', () => {
    const base = totals(), crash = totals({ reboundPolicy: 'CRASH' }), back = totals({ reboundPolicy: 'GET_BACK' });
    expect(crash.orb).toBeGreaterThan(base.orb);
    expect(back.orb).toBeLessThan(base.orb);
    // The away offense's transition share, read by putting the setting on the defense.
    const allowedCrash = totals({}, { reboundPolicy: 'CRASH' }), allowedBack = totals({}, { reboundPolicy: 'GET_BACK' });
    expect(share(allowedCrash, action('TRANSITION'))).toBeGreaterThan(share(base, action('TRANSITION')));
    expect(share(allowedBack, action('TRANSITION'))).toBeLessThan(share(base, action('TRANSITION')));
  });
});
