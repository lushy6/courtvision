import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rng } from '@nba/core';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { GAME_ENGINE_VERSION, simulateGame } from './index.js';
import type { GameResult, GameSimInput, TeamSnapshot } from './gameTypes.js';

export interface GoldenGameSpec {
  gameId: string;
  seed: number;
  category: 'REGULATION' | 'OVERTIME' | 'DOUBLE_OVERTIME' | 'TRIPLE_OVERTIME' | 'BLOWOUT' | 'PROFILE_2K27' | 'TACTICS';
  description: string;
  input: GameSimInput;
}

export interface GoldenGameRecord {
  gameId: string;
  seed: number;
  category: GoldenGameSpec['category'];
  description: string;
  periods: number;
  homeScore: number;
  awayScore: number;
  stats: {
    resultHash: string;
    prngTraceHash: string;
    drawCount: number;
  };
  full: {
    resultHash: string;
    prngTraceHash: string;
    drawCount: number;
  };
}

export interface GoldenFixture {
  schemaVersion: '1.0.0';
  engineVersion: string;
  generatedAt: string;
  gameCount: number;
  games: GoldenGameRecord[];
}

export function buildGoldenTeam(
  id: string,
  rating = 50,
  count = 10,
  gameProfileId?: string,
  tempo = 1,
  threePointBias = 0,
): TeamSnapshot {
  return {
    id,
    name: `Team ${id}`,
    ...(gameProfileId ? { gameProfileId } : {}),
    tactics: { tempo, threePointBias },
    players: Array.from({ length: count }, (_, i) => ({
      playerId: `${id}${i}`,
      name: `${id} player ${i}`,
      positions: ['PG', 'SG', 'SF', 'PF', 'C'].slice(i % 5, (i % 5) + 1) as ['PG'],
      heightIn: 74 + (i % 5) * 2,
      attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(rating),
      freshness: 100,
      available: true,
      usage: 1,
      threePointTendency: 0.42,
    })),
    rotation: {
      players: Array.from({ length: count }, (_, i) => ({
        playerId: `${id}${i}`,
        targetMinutes: i < 5 ? 30 : 18,
        starter: i < 5,
      })),
    },
  };
}

export function buildGoldenGameSpecs(): GoldenGameSpec[] {
  const specs: GoldenGameSpec[] = [];

  // 1-30: Varied seeds under default profile
  for (let s = 1; s <= 30; s++) {
    const id = `golden-${String(specs.length + 1).padStart(3, '0')}`;
    const category = 'REGULATION';
    specs.push({
      gameId: id,
      seed: s,
      category,
      description: `Default profile, regulation seed ${s}`,
      input: {
        gameId: id,
        engineVersion: GAME_ENGINE_VERSION,
        gameSeed: s,
        home: buildGoldenTeam('H', 50),
        away: buildGoldenTeam('A', 50),
        env: { homeCourtAdvantage: 0.02 },
      },
    });
  }

  // 31-40: Overtime games (single, double, triple OT)
  const otConfigs: { seed: number; category: 'OVERTIME' | 'DOUBLE_OVERTIME' | 'TRIPLE_OVERTIME'; desc: string }[] = [
    { seed: 72, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 72)' },
    { seed: 96, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 96)' },
    { seed: 180, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 180)' },
    { seed: 193, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 193)' },
    { seed: 217, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 217)' },
    { seed: 259, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 259)' },
    { seed: 274, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 274)' },
    { seed: 276, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 276)' },
    { seed: 90, category: 'DOUBLE_OVERTIME', desc: 'Default profile, 2 OT double-overtime (seed 90)' },
    // Engine 0.3.0: no triple-overtime seed exists in 1..20000 for this matchup; a further 1 OT keeps ten OT games.
    { seed: 368, category: 'OVERTIME', desc: 'Default profile, 1 OT (seed 368)' },
  ];
  for (const ot of otConfigs) {
    const id = `golden-${String(specs.length + 1).padStart(3, '0')}`;
    specs.push({
      gameId: id,
      seed: ot.seed,
      category: ot.category,
      description: ot.desc,
      input: {
        gameId: id,
        engineVersion: GAME_ENGINE_VERSION,
        gameSeed: ot.seed,
        home: buildGoldenTeam('H', 50),
        away: buildGoldenTeam('A', 50),
        env: { homeCourtAdvantage: 0.02 },
      },
    });
  }

  // 41-50: Blowouts with varied rating imbalances
  const blowoutPairs: [number, number][] = [
    [70, 40],
    [40, 70],
    [75, 35],
    [35, 75],
    [80, 30],
    [30, 80],
    [85, 25],
    [25, 85],
    [68, 42],
    [42, 68],
  ];
  for (let i = 0; i < blowoutPairs.length; i++) {
    const [hRating, aRating] = blowoutPairs[i]!;
    const seed = i + 1;
    const id = `golden-${String(specs.length + 1).padStart(3, '0')}`;
    specs.push({
      gameId: id,
      seed,
      category: 'BLOWOUT',
      description: `Blowout matchup (home ${hRating} vs away ${aRating}, seed ${seed})`,
      input: {
        gameId: id,
        engineVersion: GAME_ENGINE_VERSION,
        gameSeed: seed,
        home: buildGoldenTeam('H', hRating),
        away: buildGoldenTeam('A', aRating),
        env: { homeCourtAdvantage: 0.02 },
      },
    });
  }

  // 51-55: League 2K27 calibrated profile
  for (let i = 0; i < 5; i++) {
    const seed = 101 + i;
    const id = `golden-${String(specs.length + 1).padStart(3, '0')}`;
    specs.push({
      gameId: id,
      seed,
      category: 'PROFILE_2K27',
      description: `League 2K27 profile (nba2k27-v1, seed ${seed})`,
      input: {
        gameId: id,
        engineVersion: GAME_ENGINE_VERSION,
        gameSeed: seed,
        home: buildGoldenTeam('H', 50, 10, 'nba2k27-v1'),
        away: buildGoldenTeam('A', 50, 10, 'nba2k27-v1'),
        env: { homeCourtAdvantage: 0.02 },
      },
    });
  }

  // 56-60: Varied tactics (tempo and threePointBias)
  const tacticsConfigs: { seed: number; tempo: number; bias: number; desc: string }[] = [
    { seed: 201, tempo: 1.15, bias: 0.15, desc: 'High tempo (1.15) and positive 3pt bias (0.15)' },
    { seed: 202, tempo: 0.85, bias: -0.15, desc: 'Low tempo (0.85) and negative 3pt bias (-0.15)' },
    { seed: 203, tempo: 1.15, bias: 0.15, desc: 'High tempo overtime game (seed 203)' },
    { seed: 204, tempo: 0.90, bias: 0.10, desc: 'Slow tempo (0.90) with positive 3pt bias (0.10)' },
    { seed: 205, tempo: 1.10, bias: -0.10, desc: 'Fast tempo (1.10) with negative 3pt bias (-0.10)' },
  ];
  for (const tc of tacticsConfigs) {
    const id = `golden-${String(specs.length + 1).padStart(3, '0')}`;
    specs.push({
      gameId: id,
      seed: tc.seed,
      category: 'TACTICS',
      description: `Tactics: ${tc.desc}`,
      input: {
        gameId: id,
        engineVersion: GAME_ENGINE_VERSION,
        gameSeed: tc.seed,
        home: buildGoldenTeam('H', 50, 10, undefined, tc.tempo, tc.bias),
        away: buildGoldenTeam('A', 50, 10, undefined, tc.tempo, tc.bias),
        env: { homeCourtAdvantage: 0.02 },
      },
    });
  }

  return specs;
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v !== null && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj).sort().filter(k => obj[k] !== undefined);
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export function hashGameResultNonEvents(result: GameResult): string {
  const { events, ...nonEvents } = result;
  return createHash('sha256').update(canonical(nonEvents)).digest('hex');
}

export function hashPrngTrace(trace: number[]): string {
  return createHash('sha256').update(canonical(trace)).digest('hex');
}

export function runWithPrngSpy(
  input: GameSimInput,
  opts: { seed: number; sink: 'stats' | 'full' },
): { result: GameResult; trace: number[]; resultHash: string; prngTraceHash: string } {
  const trace: number[] = [];
  const original = Rng.prototype.nextU32;
  Rng.prototype.nextU32 = function (this: Rng) {
    const val = original.call(this);
    trace.push(val);
    return val;
  };
  try {
    const result = simulateGame(input, opts);
    const resultHash = hashGameResultNonEvents(result);
    const prngTraceHash = hashPrngTrace(trace);
    return { result, trace, resultHash, prngTraceHash };
  } finally {
    Rng.prototype.nextU32 = original;
  }
}

export function generateGoldenFixture(): GoldenFixture {
  const specs = buildGoldenGameSpecs();
  const games: GoldenGameRecord[] = [];

  for (const spec of specs) {
    const statsRun = runWithPrngSpy(spec.input, { seed: spec.seed, sink: 'stats' });
    const fullRun = runWithPrngSpy(spec.input, { seed: spec.seed, sink: 'full' });

    if (statsRun.resultHash !== fullRun.resultHash) {
      throw new Error(`Sink result hash mismatch for game ${spec.gameId}`);
    }
    if (statsRun.prngTraceHash !== fullRun.prngTraceHash) {
      throw new Error(`Sink PRNG trace hash mismatch for game ${spec.gameId}`);
    }
    if (statsRun.trace.length !== fullRun.trace.length) {
      throw new Error(`Sink PRNG trace length mismatch for game ${spec.gameId}`);
    }

    games.push({
      gameId: spec.gameId,
      seed: spec.seed,
      category: spec.category,
      description: spec.description,
      periods: statsRun.result.periods,
      homeScore: statsRun.result.box.homeScore,
      awayScore: statsRun.result.box.awayScore,
      stats: {
        resultHash: statsRun.resultHash,
        prngTraceHash: statsRun.prngTraceHash,
        drawCount: statsRun.trace.length,
      },
      full: {
        resultHash: fullRun.resultHash,
        prngTraceHash: fullRun.prngTraceHash,
        drawCount: fullRun.trace.length,
      },
    });
  }

  return {
    schemaVersion: '1.0.0',
    engineVersion: GAME_ENGINE_VERSION,
    generatedAt: '2026-11-07T00:00:00.000Z',
    gameCount: games.length,
    games,
  };
}

// CLI generator execution
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const fixture = generateGoldenFixture();
  const outPath = resolve(fileURLToPath(new URL('./goldenFixture.json', import.meta.url)));
  writeFileSync(outPath, JSON.stringify(fixture, null, 2) + '\n', 'utf8');
  console.log(`Generated golden fixture with ${fixture.gameCount} games at ${outPath}`);
}
