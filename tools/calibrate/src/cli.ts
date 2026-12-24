import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { deriveSeed } from '@nba/core';
import { GAME_ENGINE_VERSION, simulateGame, type GameResult } from '@nba/engine';
import type { LeagueFile } from '@nba/league-import';
import { buildTeamSnapshot, createSaveFromLeague } from '@nba/server';
import { assessTargets, summarizeGames } from './metrics.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { values } = parseArgs({ options: {
  games: { type: 'string', default: '1000' }, seed: { type: 'string', default: '1' },
  league: { type: 'string', default: join(root, 'data/league-2026-27.json') },
  out: { type: 'string' }, check: { type: 'boolean', default: false },
} });

const games = Number(values.games);
const seed = Number(values.seed);
if (!Number.isInteger(games) || games < 1 || games > 100_000) throw new Error('--games must be an integer from 1 to 100000');
if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('--seed must be a uint32 integer');
const raw = readFileSync(values.league, 'utf8');
const league = JSON.parse(raw) as LeagueFile;
const save = createSaveFromLeague(':memory:', league, { name: 'calibration', saveSeed: seed });
const snapshots = (() => {
  try { return [...league.teams].sort((a, b) => a.id.localeCompare(b.id)).map((t) => buildTeamSnapshot(save, t.id)); }
  finally { save.close(); }
})();
if (snapshots.length < 2) throw new Error('Calibration needs at least two team snapshots');

let overtimeGames = 0;
const started = performance.now();
function verifyAccounting(result: GameResult): void {
  const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`Accounting failure: ${what}`); };
  check(result.durationDs === 28_800 + (result.periods - 4) * 3000, 'game duration');
  check(result.box.homeScore !== result.box.awayScore, 'final tie');
  const fields = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'stl', 'blk', 'tov', 'pf'] as const;
  for (const team of result.teamLogs) {
    const players = result.playerLogs.filter((p) => p.teamId === team.teamId);
    const opponent = result.teamLogs.find((t) => t.teamId !== team.teamId);
    check(opponent !== undefined, 'opponent');
    for (const key of fields) check(players.reduce((sum, p) => sum + p[key], 0) === team[key], `${team.teamId} ${key}`);
    check(players.reduce((sum, p) => sum + p.courtTimeDs, 0) === result.durationDs * 5, `${team.teamId} playing time`);
    check(players.reduce((sum, p) => sum + p.plusMinus, 0) === (team.pts - opponent!.pts) * 5, `${team.teamId} plus-minus`);
    check(team.pts === 2 * team.fgm + team.fg3m + team.ftm, `${team.teamId} points`);
    const shots = result.shots.filter((s) => s.teamId === team.teamId);
    check(shots.length === team.fga && shots.filter((s) => s.made).length === team.fgm, `${team.teamId} shot records`);
    const stints = result.stints.filter((s) => s.teamId === team.teamId);
    check(stints.reduce((sum, s) => sum + s.startClockDs - s.endClockDs, 0) === result.durationDs, `${team.teamId} lineup time`);
    check(stints.every((s) => s.playerIds.length === 5 && new Set(s.playerIds).size === 5), `${team.teamId} five-player stints`);
    const home = team.teamId === result.homeTeamId;
    check(result.box.periodScores.reduce((sum, p) => sum + (home ? p.home : p.away), 0) === team.pts, `${team.teamId} period scores`);
  }
}
function* results(): Generator<GameResult> {
  for (let index = 0; index < games; index++) {
    const homeIndex = index % snapshots.length;
    const offset = 1 + Math.floor(index / snapshots.length) % (snapshots.length - 1);
    const home = snapshots[homeIndex]!;
    const away = snapshots[(homeIndex + offset) % snapshots.length]!;
    const gameSeed = deriveSeed(seed, 'calibration', index);
    let result: GameResult;
    try {
      result = simulateGame({ gameId: `calibration-${index}`, engineVersion: GAME_ENGINE_VERSION, gameSeed, home, away, env: { homeCourtAdvantage: 0.02 } }, { sink: 'stats', seed: gameSeed });
      verifyAccounting(result);
    } catch (error) {
      throw new Error(`Simulation failed at index ${index}, ${home.id} vs ${away.id}, seed ${gameSeed}`, { cause: error });
    }
    if (result.periods > 4) overtimeGames++;
    yield result;
  }
}
const metrics = summarizeGames(results());
const elapsedMs = performance.now() - started;
const targets = assessTargets(metrics);
const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
const report = {
  createdAt: new Date().toISOString(),
  code: { commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain']).length > 0, engineVersion: GAME_ENGINE_VERSION },
  data: { name: basename(values.league), asOf: league.meta.asOf, sha256: createHash('sha256').update(raw).digest('hex') },
  config: { games, rootSeed: seed, teamCount: snapshots.length, pairing: 'round-robin offsets, deterministic home order', sink: 'stats', node: process.version },
  metrics, targets, overtimeGames, accountingCheckedForEveryGame: true,
  performance: { elapsedMs, gamesPerSecond: games / (elapsedMs / 1000) },
  calibrationPassed: games >= 20_000 && targets.every((t) => t.pass),
  note: 'Diagnostic run. M2 calibration requires at least 20000 games and all six targets within the fixed research tolerances. This does not certify season progression or full-week performance.',
};
const json = JSON.stringify(report, null, 2);
console.log(json);
if (values.out) {
  const output = resolve(values.out);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${json}\n`);
}
if (values.check && !report.calibrationPassed) process.exitCode = 1;
