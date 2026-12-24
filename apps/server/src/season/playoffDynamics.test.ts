import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { GAME_ENGINE_VERSION, simulateGame, type TeamSnapshot } from '@nba/engine';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { applyPlayoffDynamics, PLAYOFF_RULES, playoffLiability, playoffRotation, seriesAdjustedTactics, type PlayoffContext, type SeriesMemory } from './playoffDynamics.js';

const MINUTES = [35, 34, 33, 32, 30, 24, 20, 16, 10, 6];
const rotation = (): TeamSnapshot['rotation'] => ({ players: MINUTES.map((m, i) => ({ playerId: `p${i}`, starter: i < 5, targetMinutes: m })) });
const normal: PlayoffContext = { round: 'R1', gameNumber: 2, elimination: false };
const elim: PlayoffContext = { round: 'R1', gameNumber: 7, elimination: true };
const sum = (r: TeamSnapshot['rotation']) => r.players.reduce((s, p) => s + p.targetMinutes, 0);
const used = (r: TeamSnapshot['rotation']) => r.players.filter((p) => p.targetMinutes > 0);

describe('playoff rotation', () => {
  it('shortens to 8 (7 when facing elimination), keeps all starters and every player dressed, and keeps 240 minutes', () => {
    const r8 = playoffRotation(rotation(), normal);
    expect(used(r8).map((p) => p.playerId)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
    expect(r8.players).toHaveLength(10);
    expect(sum(r8)).toBeCloseTo(240, 6);
    const r7 = playoffRotation(rotation(), elim);
    expect(used(r7)).toHaveLength(7);
    expect(sum(r7)).toBeCloseTo(240, 6);
  });

  it('gives the freed minutes to the kept players in proportion, never above the caps', () => {
    const r8 = playoffRotation(rotation(), normal);
    const m = new Map(r8.players.map((p) => [p.playerId, p.targetMinutes]));
    expect(m.get('p0')!).toBeGreaterThan(35);
    expect(Math.max(...r8.players.filter((p) => p.starter).map((p) => p.targetMinutes))).toBeLessThanOrEqual(PLAYOFF_RULES.starterCap);
    expect(Math.max(...r8.players.filter((p) => !p.starter).map((p) => p.targetMinutes))).toBeLessThanOrEqual(PLAYOFF_RULES.benchCap);
    const r7 = playoffRotation(rotation(), elim);
    expect(r7.players[0]!.targetMinutes).toBeGreaterThan(m.get('p0')!);
    expect(Math.max(...r7.players.map((p) => p.targetMinutes))).toBeLessThanOrEqual(PLAYOFF_RULES.eliminationStarterCap);
  });

  it('leaves a rotation already at or under the playoff size unchanged', () => {
    const short = { players: rotation().players.slice(0, 7) };
    expect(playoffRotation(short, normal)).toBe(short);
  });

  it('is deterministic', () => {
    expect(playoffRotation(rotation(), elim)).toEqual(playoffRotation(rotation(), elim));
  });
});

const hasLeague = existsSync(DEFAULT_LEAGUE);
describe.skipIf(!hasLeague)('playoff snapshots in the engine', () => {
  const save = hasLeague ? createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile, { name: 'p114', saveSeed: 11 }) : undefined!;

  it('regular-season snapshots are untouched (no playoff context)', () => {
    const snap = buildTeamSnapshot(save, 'BOS');
    expect(applyPlayoffDynamics(save, snap, null)).toBe(snap);
  });

  it('plays tighter rotations, heavier star minutes and a slower pace than the same matchup in the regular season', () => {
    const home = buildTeamSnapshot(save, 'BOS');
    const away = buildTeamSnapshot(save, 'NYK');
    const run = (ctx: PlayoffContext | null) => {
      const h = applyPlayoffDynamics(save, home, ctx);
      const a = applyPlayoffDynamics(save, away, ctx);
      let rotationPlayers = 0; let topMinutes = 0; let possessions = 0;
      const N = 30;
      for (let i = 0; i < N; i++) {
        const seed = 1000 + i;
        const r = simulateGame({ gameId: `p114-${i}`, engineVersion: GAME_ENGINE_VERSION, gameSeed: seed, home: h, away: a, env: { homeCourtAdvantage: 0.02 } }, { sink: 'stats', seed });
        for (const teamId of ['BOS', 'NYK']) {
          const logs = r.playerLogs.filter((p) => p.teamId === teamId);
          rotationPlayers += logs.filter((p) => p.courtTimeDs >= 6000).length; // 10+ minutes
          topMinutes += Math.max(...logs.map((p) => p.courtTimeDs)) / 600;
        }
        possessions += r.teamLogs.reduce((s, t) => s + t.possessions, 0) / 2;
      }
      return { rotationPlayers: rotationPlayers / (2 * N), topMinutes: topMinutes / (2 * N), possessions: possessions / N };
    };
    const regular = run(null);
    const playoff = run(normal);
    const g7 = run(elim);
    expect(playoff.rotationPlayers).toBeLessThan(regular.rotationPlayers);
    expect(playoff.rotationPlayers).toBeLessThanOrEqual(8.5);
    expect(playoff.topMinutes).toBeGreaterThan(regular.topMinutes);
    expect(g7.topMinutes).toBeGreaterThanOrEqual(playoff.topMinutes - 0.5);
    expect(playoff.possessions).toBeLessThan(regular.possessions);
    console.log(JSON.stringify({ regular, playoff, g7 }));
  });
});

describe('series adjustments (CPU staff)', () => {
  const base = { tempo: 1, threePointBias: 0, pnrHuntPolicy: 'NONE' as const, pnrCoverageScheme: 'DROP' as const };
  const mem = (m: Partial<SeriesMemory>): SeriesMemory => ({ games: 2, oppThreeRate: 0.35, oppTopScorerId: 'x', oppTopScorerPpg: 22, ...m });

  it('Game 1 only adds mismatch hunting; coverage waits for evidence', () => {
    expect(seriesAdjustedTactics(base, mem({ games: 0, oppTopScorerPpg: 40, oppThreeRate: 0.6 }))).toMatchObject({ pnrHuntPolicy: 'WEAKEST_PERIMETER_DEFENDER', pnrCoverageScheme: 'DROP' });
  });

  it('blitzes a star averaging 30+ in the series, ahead of the three-point rule', () => {
    expect(seriesAdjustedTactics(base, mem({ oppTopScorerPpg: 31, oppThreeRate: 0.5 })).pnrCoverageScheme).toBe('BLITZ_AND_RECOVER');
  });

  it('switches out of drop against a high-volume three-point opponent, and leaves other schemes alone', () => {
    expect(seriesAdjustedTactics(base, mem({ oppThreeRate: 0.45 })).pnrCoverageScheme).toBe('SWITCH_ALL');
    expect(seriesAdjustedTactics({ ...base, pnrCoverageScheme: 'ICE_SIDE_PNR' }, mem({ oppThreeRate: 0.45 })).pnrCoverageScheme).toBe('ICE_SIDE_PNR');
    expect(seriesAdjustedTactics(base, mem({})).pnrCoverageScheme).toBe('DROP');
  });

  it('stays home against that three-point volume, alongside a blitz, without overriding a chosen help rule', () => {
    expect(seriesAdjustedTactics(base, mem({ oppThreeRate: 0.42 })).helpPolicy).toBe('STAY_HOME');
    expect(seriesAdjustedTactics(base, mem({ oppTopScorerPpg: 31, oppThreeRate: 0.5 }))).toMatchObject({ pnrCoverageScheme: 'BLITZ_AND_RECOVER', helpPolicy: 'STAY_HOME' });
    expect(seriesAdjustedTactics({ ...base, helpPolicy: 'NAIL_HELP' }, mem({ oppThreeRate: 0.5 })).helpPolicy).toBe('NAIL_HELP');
    expect(seriesAdjustedTactics(base, mem({ oppThreeRate: 0.41 })).helpPolicy).toBeUndefined();
    expect(seriesAdjustedTactics(base, mem({ games: 0, oppThreeRate: 0.6 })).helpPolicy).toBeUndefined();
  });

  it('keeps an explicit hunt policy', () => {
    expect(seriesAdjustedTactics({ ...base, pnrHuntPolicy: 'SLOW_FOOTED_BIG' }, mem({})).pnrHuntPolicy).toBe('SLOW_FOOTED_BIG');
  });
});

describe('playoff unplayable trim', () => {
  const view = (playerId: string, o: { pos?: 'SG' | 'C'; cs3?: number; tend?: number; contest?: number; lat?: number } = {}): TeamSnapshot['players'][number] => {
    const attrs = new Int16Array(ATTRIBUTE_KEYS.length).fill(60);
    attrs[ATTRIBUTE_KEYS.indexOf('catchShoot3')] = o.cs3 ?? 60;
    attrs[ATTRIBUTE_KEYS.indexOf('perimeterContest')] = o.contest ?? 60;
    attrs[ATTRIBUTE_KEYS.indexOf('lateralQuickness')] = o.lat ?? 60;
    return { playerId, name: playerId, positions: [o.pos ?? 'SG'], heightIn: 78, attrs, freshness: 100, available: true, usage: 20, threePointTendency: o.tend ?? 0.35 };
  };
  const players = MINUTES.map((_, i) => view(`p${i}`));

  it('flags non-shooting perimeter players and extreme perimeter defensive liabilities, not non-shooting bigs', () => {
    expect(playoffLiability(view('a', { cs3: 30, tend: 0.05 }))).toBe('NON_SHOOTER');
    expect(playoffLiability(view('b', { pos: 'C', cs3: 20, tend: 0.01 }))).toBeNull();
    expect(playoffLiability(view('c', { contest: 30, lat: 35 }))).toBe('DEFENSIVE_LIABILITY');
    expect(playoffLiability(view('d'))).toBeNull();
  });

  it('drops a liable eighth man for the next playable bench player; starters are never trimmed', () => {
    const withLiability = players.map((p) => (p.playerId === 'p7' ? view('p7', { cs3: 30, tend: 0.05 }) : p.playerId === 'p0' ? view('p0', { contest: 30, lat: 30 }) : p));
    const kept = used(playoffRotation(rotation(), normal, withLiability)).map((p) => p.playerId);
    expect(kept).toContain('p0');
    expect(kept).toContain('p8');
    expect(kept).not.toContain('p7');
    expect(used(playoffRotation(rotation(), normal, players)).map((p) => p.playerId)).toContain('p7');
  });
});
