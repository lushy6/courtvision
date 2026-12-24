import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS, type Position } from '@nba/schema/enums';
import { describe, expect, it } from 'vitest';
import type { GameResult, GameSimInput, TeamSnapshot } from './gameTypes.js';
import * as state from './gameState.js';
import { advance, createTeam, GAME_ENGINE_VERSION, type GameState } from './gameState.js';
import { openStint, rotate } from './gameLineups.js';
import { chance } from './gameActions.js';
import { foul, inPenalty, rebound } from './gameRules.js';
import { simulateGame } from './simulateGame.js';
import { resolveGameProfile } from './gameProfile.js';

function fixture(count = 10): GameState {
  const team = (id: string): TeamSnapshot => ({
    id, name: id, players: Array.from({ length: count }, (_, i) => ({
      playerId: id + i, name: id + i, attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(50),
      positions: ['C'] as Position[], heightIn: 80, freshness: 100, usage: 1, threePointTendency: 0,
      available: true,
    })), tactics: { tempo: 1, threePointBias: 0 },
    rotation: { players: Array.from({ length: count }, (_, i) => ({ playerId: id + i, starter: i < 5, targetMinutes: 24 })) },
  });
  const input: GameSimInput = { gameId: 'rules', engineVersion: GAME_ENGINE_VERSION, gameSeed: 1, home: team('H'), away: team('A'), env: { homeCourtAdvantage: 0 } };
  const teams: GameState['teams'] = [createTeam(input.home), createTeam(input.away)];
  const result: GameResult = { gameId: 'rules', engineVersion: GAME_ENGINE_VERSION, seed: 1, homeTeamId: 'H', awayTeamId: 'A', periods: 0, durationDs: 0,
    box: { homeScore: 0, awayScore: 0, periodScores: [] }, teamLogs: teams.map(t => t.log), playerLogs: teams.flatMap(t => t.players.map(p => p.log)),
    stints: [], shots: [], events: [], energyEnd: [] };
  const s: GameState = { input, teams, result, profile: resolveGameProfile(input.home.gameProfileId), period: 1, clock: 6000, shotClock: 100, elapsed: 1200, eventIndex: 0, rng: new Rng(1), source: 'INBOUND' };
  for (const t of teams) openStint(s, t);
  return s;
}

describe('League foul and rebound boundaries', () => {
  it('scales on-court fatigue and preserves neutral legacy inputs', () => {
    const energy = (rate?: number) => { const s = fixture(); if (rate !== undefined) s.input.env.fatigueRate = rate; advance(s, 1000); return s.teams[0].court[0]!.energy; };
    expect(energy(1)).toBe(energy());
    expect(energy(0)).toBe(100);
    expect(energy(2)).toBeLessThan(energy(1));
    const s = fixture(); s.input.env.fatigueRate = NaN;
    expect(() => state.validateGame(s.input, { seed: 1, sink: 'stats' })).toThrow('fatigueRate');
  });
  it('allows halfcourt buildup to take longer than the initial transition-heavy timing profile', () => {
    let elapsed = 0;
    for (let seed = 0; seed < 300; seed++) {
      const s = fixture(); s.shotClock = 240; s.rng = new Rng(seed); const start = s.clock;
      chance(s, ...s.teams); elapsed += start - s.clock;
    }
    expect(elapsed / 300).toBeGreaterThan(145);
    expect(elapsed / 300).toBeLessThan(190);
  });
  it('creates faster transition chances after live steals than dead-ball inbounds', () => {
    let stealElapsed = 0; let inboundElapsed = 0; let transitionShots = 0;
    for (let seed = 0; seed < 100; seed++) {
      for (const source of ['STEAL', 'INBOUND'] as const) {
        const s = fixture(); s.rng = new Rng(seed); s.source = source; const start = s.clock;
        chance(s, ...s.teams);
        if (source === 'STEAL') stealElapsed += start - s.clock; else inboundElapsed += start - s.clock;
        transitionShots += s.result.events!.filter(e => e.type === 'SHOT' && e.description.includes('TRANSITION')).length;
      }
    }
    expect(transitionShots).toBeGreaterThan(10); expect(stealElapsed).toBeLessThan(inboundElapsed * 0.8);
  });
  it('does not attempt an unmodeled tip with less than 0.3 seconds left', () => {
    for (let seed = 0; seed < 10; seed++) {
      const s = fixture(); s.clock = 2; s.rng = new Rng(seed); chance(s, ...s.teams);
      expect(s.clock).toBe(0); expect(s.result.shots).toHaveLength(0); expect(s.teams[0].log.fta).toBe(0);
    }
  });
  it('keeps normal substitutions on court at least two minutes', () => {
    const s = fixture(); s.elapsed = 0;
    for (const t of s.teams) for (const p of t.court) p.energy = 0;
    const original = [...s.teams[0].court]; rotate(s);
    expect(s.teams[0].court).toEqual(original);
    advance(s, 1200); rotate(s); expect(s.teams[0].court).not.toEqual(original);
  });
  it('preserves a guard and a big when their eligible alternatives are available', () => {
    const s = fixture();
    for (const t of s.teams) {
      t.players[0]!.view.positions = ['PG']; t.players[5]!.view.positions = ['PG'];
      t.players[0]!.energy = 0; t.players[5]!.energy = 0;
      rotate(s);
      expect(t.court.some(p => p.view.positions.includes('PG'))).toBe(true);
      expect(t.court.some(p => p.view.positions.includes('C'))).toBe(true);
    }
  });
  it('recovers energy at quarter, halftime and overtime breaks without adding court time', () => {
    expect(state.recoverBetweenPeriods).toBeTypeOf('function');
    const s = fixture(5); const p = s.teams[0].court[0]!;
    p.energy = 50; s.period = 2; state.recoverBetweenPeriods(s); expect(p.energy).toBe(58);
    p.energy = 50; s.period = 3; state.recoverBetweenPeriods(s); expect(p.energy).toBe(85);
    p.energy = 50; s.period = 5; state.recoverBetweenPeriods(s); expect(p.energy).toBe(55);
    expect(p.log.courtTimeDs).toBe(0); expect(s.elapsed).toBe(1200);
  });
  it('lets stamina reduce energy drain and resting players recover', () => {
    const s = fixture(); const [home] = s.teams; const strong = home.court[0]!; const weak = home.court[1]!; const bench = home.players[8]!;
    strong.view.attrs[ATTRIBUTE_KEYS.indexOf('stamina')] = 100; weak.view.attrs[ATTRIBUTE_KEYS.indexOf('stamina')] = 0;
    bench.energy = 50; advance(s, 1000);
    expect(strong.energy).toBeGreaterThan(weak.energy); expect(bench.energy).toBeGreaterThan(50);
    expect(bench.log.courtTimeDs).toBe(0); expect(strong.log.courtTimeDs).toBe(1000);
  });
  it('caps recovery at pregame freshness rather than healing a tired snapshot to 100', () => {
    const s = fixture(); const p = s.teams[0].players[8]!; p.view.freshness = 40; p.energy = 40;
    advance(s, 1000); expect(p.energy).toBe(40);
  });
  it('uses fifth regulation / fourth OT / second last-two-minute defensive foul bonus', () => {
    const s = fixture(); const [home, away] = s.teams;
    for (let i = 0; i < 4; i++) foul(s, home, home.court[0]!, away, false, 'personal');
    expect(inPenalty(home, 1)).toBe(false); expect(inPenalty(home, 5)).toBe(true);
    foul(s, home, home.court[0]!, away, false, 'personal'); expect(inPenalty(home, 1)).toBe(true);
    home.periodFouls = 0; home.lastTwoFouls = 0; s.clock = 1200;
    foul(s, home, home.court[1]!, away, false, 'personal'); expect(inPenalty(home, 1)).toBe(false);
    foul(s, home, home.court[1]!, away, false, 'personal'); expect(inPenalty(home, 1)).toBe(true);
  });
  it('counts offensive fouls as personal fouls without moving defensive bonus counters', () => {
    const s = fixture(); const [home, away] = s.teams; const p = home.court[0]!;
    foul(s, home, p, away, true, 'offensive'); expect(p.log.pf).toBe(1); expect(home.periodFouls).toBe(0);
  });
  it('removes a sixth-foul player when a substitute is eligible', () => {
    const s = fixture(); const [home, away] = s.teams; const p = home.court[0]!; p.log.pf = 5;
    foul(s, home, p, away, false, 'sixth');
    expect(p.log.fouledOut).toBe(true); expect(home.court).not.toContain(p); expect(home.log.foulLimitExceptions).toBe(0);
  });
  it('uses an emergency reserve when planned foulouts leave fewer than five eligible players', () => {
    const s = fixture(6); const [home, away] = s.teams;
    home.players[5]!.target = 0;
    const p = home.court[0]!; p.log.pf = 5;
    foul(s, home, p, away, false, 'sixth');
    expect(home.court).toContain(home.players[5]); expect(home.court).not.toContain(p);
    expect(home.court.length).toBe(5); expect(home.log.foulLimitExceptions).toBe(0);
  });
  it('selects available positive-target starters before zero-target designated starters', () => {
    const s = fixture(6); const view = s.input.home;
    view.rotation.players[0]!.targetMinutes = 0;
    const t = createTeam(view);
    expect(t.court.some(p => p.target === 0)).toBe(false);
    expect(t.court).toContain(t.players[5]);
  });
  it('keeps five on court with a shortage technical on the sixth and each later personal foul', () => {
    const s = fixture(5); const [home, away] = s.teams; const p = home.court[0]!; p.log.pf = 5;
    foul(s, home, p, away, false, 'sixth'); foul(s, home, p, away, true, 'seventh');
    expect(home.court).toContain(p); expect(home.court.length).toBe(5); expect(p.log.pf).toBe(7);
    expect(home.log.foulLimitExceptions).toBe(2); expect(away.log.fta).toBe(2); expect(home.periodFouls).toBe(2);
  });
  it('waits until the final live free throw for optional substitutions', () => {
    const s = fixture(); const [home, away] = s.teams;
    for (const t of s.teams) for (const p of t.court) p.energy = 0;
    const original = [...home.court];
    foul(s, home, home.court[0]!, away, false, 'shooting foul', away.court[0]);
    expect(home.court).toEqual(original);
  });
  it('sets rim offensive rebounds to exactly 14 seconds and preserves clock on blocked recoveries', () => {
    let rimRecovery = false; let blockRecovery = false;
    for (let seed = 0; seed < 40; seed++) {
      const s = fixture(); s.rng = new Rng(seed); s.shotClock = 190;
      if (rebound(s, ...s.teams)) { expect(s.shotClock).toBe(140); rimRecovery = true; }
      s.rng = new Rng(seed); s.shotClock = 70;
      if (rebound(s, ...s.teams, false, false)) { expect(s.shotClock).toBe(70); blockRecovery = true; }
    }
    expect(rimRecovery && blockRecovery).toBe(true);
  });
  it('does not invent a rebound after the horn', () => {
    const s = fixture(); s.clock = 0; expect(rebound(s, ...s.teams)).toBe(false);
    expect(s.result.playerLogs.every(p => p.orb + p.drb === 0)).toBe(true);
  });
  it('accounts FT attempts, and-ones, blocks, rebounds and player assists from full events', () => {
    for (let seed = 0; seed < 20; seed++) {
      const s = fixture(); s.input.gameSeed = seed; const r = simulateGame(s.input, { seed, sink: 'full' });
      for (const t of r.teamLogs) {
        const events = r.events!.filter(e => e.teamId === t.teamId);
        expect(events.filter(e => e.type === 'FREE_THROW').length).toBe(t.fta);
        expect(events.filter(e => e.type === 'FREE_THROW' && e.points === 1).length).toBe(t.ftm);
        expect(events.filter(e => e.type === 'SHOT').length).toBe(t.fga);
        expect(events.filter(e => e.type === 'SHOT' && e.points > 0 && e.secondaryPlayerId).length).toBe(t.ast);
        expect(events.filter(e => e.type === 'REBOUND').length).toBe(t.orb + t.drb);
        expect(r.shots.filter(e => e.teamId !== t.teamId && e.blocked).length).toBe(t.blk);
      }
    }
  });
});
