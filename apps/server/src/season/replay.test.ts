import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { LeagueFile } from '@nba/league-import';
import { Rng } from '@nba/core';
import { GAME_ENGINE_VERSION, simulateGame, type GameSimInput, type PlayEvent } from '@nba/engine';
import { game, gameSimInput, openSaveDb, playerGameLog, teamGameLog, type SaveHandle } from '@nba/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlayByPlayDto } from '../api/types.js';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { buildTeamSnapshot, loadSnapshotContext } from '../save/exhibition.js';
import { ensureSchedule, playDay } from './loop.js';
import {
  canonicalJson,
  deserializeGameSimInput,
  PlayByPlayError,
  saveSimInput,
  serializeGameSimInput,
  verifyAndReplayGame,
} from './replay.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('Lane F1 Slice 2 - Play-by-play replay and input persistence', () => {
  const handles: SaveHandle[] = [];
  const tempDirs: string[] = [];

  const makeSave = (seed = 42, userTeamId = 'BOS') => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(':memory:', league, { name: 'replay-test', saveSeed: seed, userTeamId });
    ensureSchedule(s);
    handles.push(s);
    return s;
  };

  afterEach(() => {
    while (handles.length) {
      handles.pop()?.close();
    }
    while (tempDirs.length) {
      const d = tempDirs.pop();
      if (d && existsSync(d)) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup error on Windows
        }
      }
    }
  });

  // ── Step 1 Tests ────────────────────────────────────────────────────────────

  it('canonicalJson produces deterministic serialization and round-trips Int16Array attributes', () => {
    const s = makeSave();
    const ctx = loadSnapshotContext(s);
    const snapHome = buildTeamSnapshot(s, 'BOS', { ctx });
    const snapAway = buildTeamSnapshot(s, 'NYK', { ctx });

    const input: GameSimInput = {
      gameId: 'test-game-1',
      engineVersion: GAME_ENGINE_VERSION,
      gameSeed: 12345,
      home: snapHome,
      away: snapAway,
      env: { homeCourtAdvantage: 0.02 },
    };

    const buf = serializeGameSimInput(input);
    expect(buf.length).toBeGreaterThan(0);

    const deserialized = deserializeGameSimInput(buf, 'none');
    expect(deserialized.gameId).toBe('test-game-1');
    expect(deserialized.engineVersion).toBe(GAME_ENGINE_VERSION);
    expect(deserialized.gameSeed).toBe(12345);
    expect(deserialized.home.players[0]!.attrs).toBeInstanceOf(Int16Array);
    expect(deserialized.away.players[0]!.attrs).toBeInstanceOf(Int16Array);
    expect(Array.from(deserialized.home.players[0]!.attrs)).toEqual(Array.from(input.home.players[0]!.attrs));

    // Idempotent canonical serialization
    const reBuf = serializeGameSimInput(deserialized);
    expect(reBuf.toString('utf-8')).toBe(buf.toString('utf-8'));
  });

  it('input row is written exactly once per game in the result transaction', () => {
    const s = makeSave(101);
    const date = '2026-10-21';
    const scheduled = s.db.select().from(game).where(and(eq(game.date, date), eq(game.status, 'SCHEDULED'))).all();
    expect(scheduled.length).toBeGreaterThan(0);

    const played = playDay(s, date, { quiet: true, developmentTick: false });
    expect(played).toBe(scheduled.length);

    for (const g of scheduled) {
      const inputs = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).all();
      expect(inputs).toHaveLength(1);
      const row = inputs[0]!;
      expect(row.engineVersion).toBe(GAME_ENGINE_VERSION);
      expect(row.snapshotCodec).toBe('none');
      expect(row.commandLog).toEqual([]);
      expect(row.snapshot.length).toBeGreaterThan(1000);
    }
  });

  it('transaction rollback leaves no game_sim_input row', () => {
    const s = makeSave(102);
    const date = '2026-10-21';
    const scheduled = s.db.select().from(game).where(and(eq(game.date, date), eq(game.status, 'SCHEDULED'))).all();
    expect(scheduled.length).toBeGreaterThan(0);

    const g = scheduled[0]!;
    const ctx = loadSnapshotContext(s);
    const input: GameSimInput = {
      gameId: g.id,
      engineVersion: GAME_ENGINE_VERSION,
      gameSeed: 999,
      home: buildTeamSnapshot(s, g.homeTeamId, { ctx }),
      away: buildTeamSnapshot(s, g.awayTeamId, { ctx }),
      env: { homeCourtAdvantage: 0.02 },
    };

    expect(() => {
      s.sqlite.transaction(() => {
        saveSimInput(s, input);
        const inside = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).all();
        expect(inside).toHaveLength(1);
        throw new Error('Simulated crash during day loop transaction');
      })();
    }).toThrow('Simulated crash');

    const after = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).all();
    expect(after).toHaveLength(0);
  });

  it('replay/rewind idempotency: rewriting an existing input row succeeds without error', () => {
    const s = makeSave(103);
    const date = '2026-10-21';
    const scheduled = s.db.select().from(game).where(and(eq(game.date, date), eq(game.status, 'SCHEDULED'))).all();
    const g = scheduled[0]!;
    const ctx = loadSnapshotContext(s);
    const input: GameSimInput = {
      gameId: g.id,
      engineVersion: GAME_ENGINE_VERSION,
      gameSeed: 555,
      home: buildTeamSnapshot(s, g.homeTeamId, { ctx }),
      away: buildTeamSnapshot(s, g.awayTeamId, { ctx }),
      env: { homeCourtAdvantage: 0.02 },
    };

    saveSimInput(s, input);
    const first = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).get()!;
    expect(first.gameSeed).toBe(555);

    const updatedInput: GameSimInput = { ...input, gameSeed: 556 };
    expect(() => saveSimInput(s, updatedInput)).not.toThrow();

    const second = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).all();
    expect(second).toHaveLength(1);
    expect(second[0]!.gameSeed).toBe(556);
  });

  it('season-day equivalence test: identical saved results and PRNG traces with input write enabled and disabled', () => {
    const sA = makeSave(777);
    const date = '2026-10-21';

    const traceA: number[] = [];
    const origNextU32 = Rng.prototype.nextU32;
    Rng.prototype.nextU32 = function (this: Rng) {
      const val = origNextU32.call(this);
      traceA.push(val);
      return val;
    };

    let playedA = 0;
    try {
      playedA = playDay(sA, date, { quiet: false, developmentTick: false });
    } finally {
      Rng.prototype.nextU32 = origNextU32;
    }

    const sB = makeSave(777);
    const traceB: number[] = [];
    Rng.prototype.nextU32 = function (this: Rng) {
      const val = origNextU32.call(this);
      traceB.push(val);
      return val;
    };

    const origInsert = sB.db.insert.bind(sB.db);
    (sB.db as any).insert = (table: any) => {
      if (table === gameSimInput) {
        return {
          values: () => ({
            onConflictDoUpdate: () => ({
              run: () => ({ changes: 0 }),
            }),
            run: () => ({ changes: 0 }),
          }),
        };
      }
      return origInsert(table);
    };

    let playedB = 0;
    try {
      playedB = playDay(sB, date, { quiet: false, developmentTick: false });
    } finally {
      Rng.prototype.nextU32 = origNextU32;
    }

    expect(playedA).toBeGreaterThan(0);
    expect(playedA).toBe(playedB);

    expect(traceA.length).toBeGreaterThan(1000);
    expect(traceA).toEqual(traceB);
    const hashA = createHash('sha256').update(JSON.stringify(traceA)).digest('hex');
    const hashB = createHash('sha256').update(JSON.stringify(traceB)).digest('hex');
    expect(hashA).toBe(hashB);

    const gamesA = sA.db.select().from(game).where(eq(game.date, date)).all();
    const gamesB = sB.db.select().from(game).where(eq(game.date, date)).all();
    expect(gamesA).toEqual(gamesB);

    const teamLogsA = sA.db.select().from(teamGameLog).all();
    const teamLogsB = sB.db.select().from(teamGameLog).all();
    expect(teamLogsA).toEqual(teamLogsB);

    const playerLogsA = sA.db.select().from(playerGameLog).all();
    const playerLogsB = sB.db.select().from(playerGameLog).all();
    expect(playerLogsA).toEqual(playerLogsB);
  });

  it('measures and reports per-game storage size', () => {
    const s = makeSave(888);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-23', { quiet: true, developmentTick: false });

    const rows = s.db.select().from(gameSimInput).all();
    expect(rows.length).toBeGreaterThanOrEqual(15);

    const sizes = rows.map((r) => r.snapshot.length);
    const minSize = Math.min(...sizes);
    const maxSize = Math.max(...sizes);
    const avgSize = Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length);

    console.log(`[STORAGE_MEASUREMENT] games=${rows.length} minBytes=${minSize} avgBytes=${avgSize} maxBytes=${maxSize}`);

    expect(minSize).toBeGreaterThan(2000);
    expect(maxSize).toBeLessThan(35000);
  });

  // ── Step 2 Tests ────────────────────────────────────────────────────────────

  it('verified replay reproduces the saved box exactly for a sample of real-dataset games, including overtime', async () => {
    const s = makeSave(901);
    const app = buildApp(s);

    // Simulate several days to collect a rich sample of final games
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-23', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-24', { quiet: true, developmentTick: false });

    // Also craft an intentional overtime game using Slice 1 OT seed 24
    const ctx = loadSnapshotContext(s);
    const otGameId = 'ot-sample-seed-24';
    const otInput: GameSimInput = {
      gameId: otGameId,
      engineVersion: GAME_ENGINE_VERSION,
      gameSeed: 24,
      home: buildTeamSnapshot(s, 'BOS', { ctx }),
      away: buildTeamSnapshot(s, 'MIA', { ctx }),
      env: { homeCourtAdvantage: 0.02 },
    };
    let otSeed = 1;
    let otSim = simulateGame({ ...otInput, gameSeed: otSeed }, { sink: 'stats', seed: otSeed });
    while (otSim.periods <= 4 && otSeed < 1000) {
      otSeed++;
      otSim = simulateGame({ ...otInput, gameSeed: otSeed }, { sink: 'stats', seed: otSeed });
    }
    expect(otSim.periods).toBeGreaterThan(4); // Verify it's an overtime game!
    otInput.gameSeed = otSeed;

    s.sqlite.transaction(() => {
      s.db.insert(game).values({
        id: otGameId,
        season: 2026,
        seasonType: 'REGULAR_SEASON',
        date: '2026-10-25',
        homeTeamId: 'BOS',
        awayTeamId: 'MIA',
        neutralSite: false,
        status: 'FINAL',
        isPlayoffs: false,
        isCupGame: false,
        userInvolved: true,
        homeScore: otSim.box.homeScore,
        awayScore: otSim.box.awayScore,
        periods: otSim.periods,
        engineVersion: GAME_ENGINE_VERSION,
      }).run();

      for (const t of otSim.teamLogs) {
        s.db.insert(teamGameLog).values({
          gameId: otGameId, teamId: t.teamId, season: 2026, isHome: t.teamId === 'BOS',
          pts: t.pts, fgm: t.fgm, fga: t.fga, fg3m: t.fg3m, fg3a: t.fg3a, ftm: t.ftm, fta: t.fta,
          orb: t.orb, drb: t.drb, ast: t.ast, stl: t.stl, blk: t.blk, tov: t.tov, pf: t.pf,
          possessionsExact: t.possessions, possessionsEstimate: t.possessions, chances: t.possessions,
          teamRebounds: t.teamRebounds, timeoutsUsed: 0, teamFoulsByPeriod: [], lineScore: [],
        }).run();
      }

      for (const p of otSim.playerLogs) {
        s.db.insert(playerGameLog).values({
          gameId: otGameId, playerId: p.playerId, season: 2026, teamId: p.teamId,
          opponentId: p.teamId === 'BOS' ? 'MIA' : 'BOS', isHome: p.teamId === 'BOS',
          started: p.started, role: p.started ? 'STARTER' : 'ROTATION', secondsPlayedDs: p.courtTimeDs,
          pts: p.pts, fgm: p.fgm, fga: p.fga, fg3m: p.fg3m, fg3a: p.fg3a, ftm: p.ftm, fta: p.fta,
          orb: p.orb, drb: p.drb, ast: p.ast, stl: p.stl, blk: p.blk, tov: p.tov, pf: p.pf,
          plusMinus: p.plusMinus, onCourtTeamPoss: 100, onCourtOppPoss: 100, onCourtPtsFor: 100,
          onCourtPtsAgainst: 100, fouledOut: p.fouledOut, injuredInGame: false,
        }).run();
      }

      saveSimInput(s, otInput);
    })();

    const finalGames = s.db.select().from(game).where(eq(game.status, 'FINAL')).all();
    expect(finalGames.length).toBeGreaterThanOrEqual(10);

    // Verify both regular games and the overtime game
    const sample = finalGames.slice(0, 8).concat([finalGames.find((g) => g.id === otGameId)!]);
    for (const g of sample) {
      const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
      expect(res.statusCode, `Failed replay for game ${g.id}`).toBe(200);
      const data = res.json() as PlayByPlayDto;
      expect(data.gameId).toBe(g.id);
      expect(data.periods).toBe(g.periods);
      expect(data.events.length).toBeGreaterThan(300);

      // Verify events properties: contiguous indices, monotonic clocks per period
      let prevPeriod = 1;
      let prevClock = 7200;
      for (let i = 0; i < data.events.length; i++) {
        const ev = data.events[i]!;
        expect(ev.index).toBe(i);
        if (ev.period !== prevPeriod) {
          expect(ev.period).toBe(prevPeriod + 1);
          prevPeriod = ev.period;
          prevClock = prevPeriod <= 4 ? 7200 : 3000;
        }
        expect(ev.clockDs).toBeLessThanOrEqual(prevClock);
        prevClock = ev.clockDs;
      }
    }
  });

  it('deliberately corrupted input snapshot yields REPLAY_MISMATCH (HTTP 409)', async () => {
    const s = makeSave(902);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    const origInputRow = s.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, g.id)).get()!;
    const input = deserializeGameSimInput(origInputRow.snapshot, origInputRow.snapshotCodec);

    // Corrupt the input by altering player attributes
    input.home.players[0]!.attrs[0] = 99;
    input.gameSeed = (input.gameSeed + 1) >>> 0;
    const corruptedSnapshot = serializeGameSimInput(input);

    s.db.update(gameSimInput).set({ snapshot: corruptedSnapshot }).where(eq(gameSimInput.gameId, g.id)).run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe('REPLAY_MISMATCH');
    expect(body.message).toMatch(/Replay (simulation failed|(score|team|player).*mismatch)/);
  });

  it('deliberately corrupted player game log yields REPLAY_MISMATCH (HTTP 409)', async () => {
    const s = makeSave(903);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    const log = s.db.select().from(playerGameLog).where(eq(playerGameLog.gameId, g.id)).all()[0]!;

    // Tamper with points in the database
    s.db.update(playerGameLog)
      .set({ pts: log.pts + 1 })
      .where(and(eq(playerGameLog.gameId, g.id), eq(playerGameLog.playerId, log.playerId)))
      .run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe('REPLAY_MISMATCH');
    expect(body.message).toContain('Player box score mismatch');
  });

  it('deliberately corrupted final score yields REPLAY_MISMATCH (HTTP 409)', async () => {
    const s = makeSave(904);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;

    // Tamper with game score
    s.db.update(game)
      .set({ homeScore: g.homeScore! + 2 })
      .where(eq(game.id, g.id))
      .run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(409);
    const body = res.json();
    expect(body.code).toBe('REPLAY_MISMATCH');
    expect(body.message).toContain('Replay score mismatch');
  });

  it('unknown engine version is refused (HTTP 400 UNKNOWN_ENGINE_VERSION)', async () => {
    const s = makeSave(905);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    s.db.update(gameSimInput)
      .set({ engineVersion: '0.99.0' })
      .where(eq(gameSimInput.gameId, g.id))
      .run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.code).toBe('UNKNOWN_ENGINE_VERSION');
    expect(body.message).toContain('Unknown engine version: 0.99.0');
  });

  it('unknown snapshot codec is refused (HTTP 400 UNKNOWN_CODEC)', async () => {
    const s = makeSave(906);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    s.db.update(gameSimInput)
      .set({ snapshotCodec: 'zstd' })
      .where(eq(gameSimInput.gameId, g.id))
      .run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.code).toBe('UNKNOWN_CODEC');
    expect(body.message).toContain('Unknown snapshot codec: zstd');
  });

  it('an older save without inputs reports PLAY_BY_PLAY_UNAVAILABLE (HTTP 404)', async () => {
    const s = makeSave(907);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    // Simulate an older save: game is FINAL but has no game_sim_input row
    s.db.delete(gameSimInput).where(eq(gameSimInput.gameId, g.id)).run();

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.code).toBe('PLAY_BY_PLAY_UNAVAILABLE');
    expect(body.message).toContain(`Play-by-play is unavailable for game ${g.id}`);
  });

  it('GET /api/games/:id/play-by-play performs zero database writes', async () => {
    const s = makeSave(908);
    const app = buildApp(s);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const g = s.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;

    // Capture DB metrics before
    const dataVersionBefore = s.sqlite.pragma('data_version', { simple: true });
    const schemaVersionBefore = s.sqlite.pragma('schema_version', { simple: true });
    const gamesCountBefore = s.db.select({ n: sql<number>`count(*)` }).from(game).get()!.n;
    const simInputsCountBefore = s.db.select({ n: sql<number>`count(*)` }).from(gameSimInput).get()!.n;
    const playerLogsCountBefore = s.db.select({ n: sql<number>`count(*)` }).from(playerGameLog).get()!.n;
    const teamLogsCountBefore = s.db.select({ n: sql<number>`count(*)` }).from(teamGameLog).get()!.n;

    const res = await app.inject({ method: 'GET', url: `/api/games/${g.id}/play-by-play` });
    expect(res.statusCode).toBe(200);

    // Verify zero writes
    const dataVersionAfter = s.sqlite.pragma('data_version', { simple: true });
    const schemaVersionAfter = s.sqlite.pragma('schema_version', { simple: true });
    expect(dataVersionAfter).toBe(dataVersionBefore);
    expect(schemaVersionAfter).toBe(schemaVersionBefore);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(game).get()!.n).toBe(gamesCountBefore);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(gameSimInput).get()!.n).toBe(simInputsCountBefore);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(playerGameLog).get()!.n).toBe(playerLogsCountBefore);
    expect(s.db.select({ n: sql<number>`count(*)` }).from(teamGameLog).get()!.n).toBe(teamLogsCountBefore);
  });

  it('disk reopen: persists to disk, closes, reopens from disk, and successfully replays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-disk-reopen-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'test-save.sqlite');

    // Create live save on disk
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const live = createSaveFromLeague(dbPath, league, { name: 'disk-test', saveSeed: 909, userTeamId: 'BOS' });
    ensureSchedule(live);
    playDay(live, '2026-10-21', { quiet: true, developmentTick: false });

    const finalGame = live.db.select().from(game).where(eq(game.status, 'FINAL')).get()!;
    expect(finalGame).toBeDefined();

    // Close live handle
    live.close();

    // Reopen from disk
    const reopened = openSaveDb(dbPath);
    handles.push(reopened);
    const app = buildApp(reopened);

    const res = await app.inject({ method: 'GET', url: `/api/games/${finalGame.id}/play-by-play` });
    expect(res.statusCode).toBe(200);
    const data = res.json() as PlayByPlayDto;
    expect(data.gameId).toBe(finalGame.id);
    expect(data.events.length).toBeGreaterThan(300);
  });

  it('measures and reports verified replay latency', async () => {
    const s = makeSave(910);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });

    const games = s.db.select().from(game).where(eq(game.status, 'FINAL')).all().slice(0, 10);
    expect(games.length).toBeGreaterThanOrEqual(10);

    const latencies: number[] = [];
    for (const g of games) {
      const t0 = performance.now();
      const result = verifyAndReplayGame(s, g.id);
      const t1 = performance.now();
      expect(result.events.length).toBeGreaterThan(0);
      latencies.push(t1 - t0);
    }

    const minMs = Math.round(Math.min(...latencies) * 10) / 10;
    const maxMs = Math.round(Math.max(...latencies) * 10) / 10;
    const avgMs = Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 10) / 10;

    console.log(`[REPLAY_LATENCY_MEASUREMENT] games=${latencies.length} minMs=${minMs} avgMs=${avgMs} maxMs=${maxMs}`);

    expect(avgMs).toBeLessThan(100); // Fast simulation replay
  });
});
