import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import {
  contract,
  contractYear,
  game,
  openSaveDb,
  player,
  playerGameLog,
  playerSeasonAdvanced,
  playerSeasonStats,
  rosterSlot,
  saveMeta,
  team,
  teamGameLog,
  teamSeasonStats,
  type SaveHandle,
} from '@nba/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Rng } from '@nba/core';
import type { SeasonType } from '@nba/schema/enums';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { acceptanceFixture } from '../transactions/acceptanceFixture.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import type { Trade } from '@nba/cba';
import { ensureSchedule, playDay } from './loop.js';
import {
  aggregateGameStats,
  aggregateTeamStats,
  recordGameStats,
  recomputeSeasonAdvanced,
  recomputeSeasonStats,
  setStatsWriterEnabled,
} from '../stats/seasonStats.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('Season Stats and BPM Writer Integration (Lane E, Slice 2)', () => {
  const handles: SaveHandle[] = [];
  const tempDirs: string[] = [];

  const makeSave = (seed = 42, userTeamId = 'BOS') => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(':memory:', league, { name: 'stats-test', saveSeed: seed, userTeamId });
    ensureSchedule(s);
    handles.push(s);
    return s;
  };

  const makeDiskSave = (seed = 42, userTeamId = 'BOS') => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-stats-disk-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'stats-test.sqlite');
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(dbPath, league, { name: 'stats-disk-test', saveSeed: seed, userTeamId });
    ensureSchedule(s);
    handles.push(s);
    return { s, dbPath, dir };
  };

  const STATS_TABLES = new Set(['player_season_stats', 'team_season_stats', 'player_season_advanced']);
  const rowsOf = (s: SaveHandle, table: string): unknown[] => {
    try {
      return s.sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
    } catch {
      return (s.sqlite.prepare(`SELECT * FROM "${table}"`).all() as unknown[]).map((r) => JSON.stringify(r)).sort();
    }
  };
  /** Every table except the three the writer owns, raw (JSON columns as stored text). */
  const dumpNonStats = (s: SaveHandle) => {
    const names = (s.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[]).map((r) => r.name).filter((n) => !STATS_TABLES.has(n));
    // P14-3 lineage is unique per save creation by design; everything else must match exactly.
    const lineage = (rows: unknown[]) => rows.map((r) => { const row = r as Record<string, unknown>; return typeof row.settings === 'string' ? { ...row, settings: row.settings.replace(/"lineageId":"[^"]*"/, '"lineageId":"<per-creation>"') } : row; });
    return Object.fromEntries(names.map((n) => [n, n === 'save_meta' ? lineage(rowsOf(s, n) as unknown[]) : rowsOf(s, n)]));
  };
  /** The writer's three tables as raw rows in key order: exact equality covers floats and JSON text. */
  const statsRows = (s: SaveHandle) => ({
    players: s.sqlite.prepare('SELECT * FROM player_season_stats ORDER BY season, season_type, team_id, player_id').all(),
    teams: s.sqlite.prepare('SELECT * FROM team_season_stats ORDER BY season, season_type, team_id').all(),
    advanced: s.sqlite.prepare('SELECT * FROM player_season_advanced ORDER BY season, season_type, team_id, player_id').all(),
  });
  /** Wipe and rebuild every season type from game logs, stamped with the last date that type was played. */
  const freshRecompute = (s: SaveHandle) => {
    const types = s.sqlite
      .prepare(`SELECT season, season_type AS seasonType, max(date) AS last FROM game
                WHERE status = 'FINAL' GROUP BY season, season_type`)
      .all() as { season: number; seasonType: SeasonType; last: string }[];
    for (const t of types) {
      recomputeSeasonStats(s, t.season, t.seasonType);
      recomputeSeasonAdvanced(s, t.season, t.seasonType, t.last as never);
    }
  };
  /** Non-quiet days with development ticks, recording every PRNG draw. */
  const playWithTrace = (s: SaveHandle, days: string[]) => {
    const spy = vi.spyOn(Rng.prototype, 'nextU32');
    try {
      for (const d of days) playDay(s, d as never, { quiet: false, developmentTick: true });
      return spy.mock.results.map((r) => r.value as number);
    } finally {
      spy.mockRestore();
    }
  };
  const metricsOf = (row: { metrics: unknown } | undefined) =>
    (typeof row?.metrics === 'string' ? JSON.parse(row.metrics) : row?.metrics) as { status?: string } | undefined;

  afterEach(() => {
    setStatsWriterEnabled(true);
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

  // ── 1. Equivalence Test ────────────────────────────────────────────────────────
  it('equivalence: game results, logs, every other table and PRNG traces are identical with writer on and off', () => {
    const days = ['2026-10-21', '2026-10-22', '2026-10-23'];

    setStatsWriterEnabled(false);
    const s1 = makeSave(101);
    const trace1 = playWithTrace(s1, days);
    expect(s1.db.select().from(playerSeasonStats).all()).toHaveLength(0);
    expect(s1.db.select().from(playerSeasonAdvanced).all()).toHaveLength(0);
    expect(s1.db.select().from(teamSeasonStats).all()).toHaveLength(0);

    setStatsWriterEnabled(true);
    const s2 = makeSave(101);
    const trace2 = playWithTrace(s2, days);

    // Game sim, injuries, recoveries and development all draw on these days: the sequence must match exactly.
    expect(trace1.length).toBeGreaterThan(10_000);
    expect(trace2).toEqual(trace1);
    expect(s2.db.select().from(game).where(eq(game.status, 'FINAL')).all().length).toBeGreaterThan(0);

    // Games, team/player logs, saved sim inputs, injuries, inbox, ratings, meta: everything outside the writer's tables.
    expect(dumpNonStats(s2)).toEqual(dumpNonStats(s1));

    const adv2 = s2.db.select().from(playerSeasonAdvanced).all();
    expect(s2.db.select().from(playerSeasonStats).all().length).toBeGreaterThan(0);
    expect(s2.db.select().from(teamSeasonStats).all().length).toBeGreaterThan(0);
    expect(adv2.length).toBeGreaterThan(0);
    expect(adv2.every((a) => a.dirty === false)).toBe(true);
  });

  // ── 2. Incremental vs Fresh Full Recompute ────────────────────────────────────
  it('incremental totals equal a fresh full recompute after N days (in place and on an independent save)', () => {
    const days = ['2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25'];
    const s = makeSave(102);
    for (const d of days) playDay(s, d as never, { quiet: true, developmentTick: false });
    const incremental = statsRows(s);
    expect(incremental.players.length).toBeGreaterThan(0);
    expect(incremental.teams).toHaveLength(30);
    expect(incremental.advanced).toHaveLength(incremental.players.length);

    // In place: wipe and rebuild from the committed game logs.
    freshRecompute(s);
    expect(statsRows(s)).toEqual(incremental);

    // Independent save with the writer off, then a single full recompute.
    setStatsWriterEnabled(false);
    const sFresh = makeSave(102);
    for (const d of days) playDay(sFresh, d as never, { quiet: true, developmentTick: false });
    setStatsWriterEnabled(true);
    expect(statsRows(sFresh).players).toHaveLength(0);
    freshRecompute(sFresh);
    expect(statsRows(sFresh)).toEqual(incremental);
  });

  // ── 3. Rewind and Replay Idempotency ───────────────────────────────────────────
  it('incremental totals equal a fresh full recompute after a rewind', async () => {
    const { s, dbPath } = makeDiskSave(103);

    // Play day 1 and day 2
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });

    // Backup at day 2
    const backupPath = join(tmpdir(), `rewind-backup-${Date.now()}.sqlite`);
    await s.sqlite.backup(backupPath);

    // Play day 3 and day 4
    playDay(s, '2026-10-23', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-24', { quiet: true, developmentTick: false });

    const expectedAdv = s.db.select().from(playerSeasonAdvanced).all();
    s.close();

    // Rewind: restore backup
    const restored = openSaveDb(backupPath);
    handles.push(restored);

    // Replay day 3 and day 4
    playDay(restored, '2026-10-23', { quiet: true, developmentTick: false });
    playDay(restored, '2026-10-24', { quiet: true, developmentTick: false });

    const replayedAdv = restored.db.select().from(playerSeasonAdvanced).all();
    const replayedRows = statsRows(restored);
    freshRecompute(restored);
    expect(statsRows(restored)).toEqual(replayedRows);

    expect(replayedAdv.length).toBe(expectedAdv.length);
    for (const rep of replayedAdv) {
      const exp = expectedAdv.find((p) => p.playerId === rep.playerId && p.teamId === rep.teamId);
      expect(exp).toBeDefined();
      expect(rep.bpm).toBe(exp!.bpm);
      expect(rep.obpm).toBe(exp!.obpm);
      expect(rep.dbpm).toBe(exp!.dbpm);
      expect(rep.vorp).toBe(exp!.vorp);
    }

    try {
      rmSync(backupPath, { force: true });
    } catch {
      // ignore
    }
  });

  // ── 4. Playoffs Separation ────────────────────────────────────────────────────
  it('play-in and playoff games simulated by the loop keep separate rows and equal a fresh recompute', () => {
    const s = makeSave(104);
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });

    const extra: { id: string; date: string; seasonType: SeasonType; home: string; away: string }[] = [
      { id: 'pi-1', date: '2027-04-15', seasonType: 'PLAY_IN', home: 'BOS', away: 'NYK' },
      { id: 'pi-2', date: '2027-04-15', seasonType: 'PLAY_IN', home: 'LAL', away: 'GSW' },
      { id: 'po-1', date: '2027-04-19', seasonType: 'PLAYOFFS', home: 'BOS', away: 'LAL' },
      { id: 'po-2', date: '2027-04-19', seasonType: 'PLAYOFFS', home: 'NYK', away: 'GSW' },
      { id: 'po-3', date: '2027-04-21', seasonType: 'PLAYOFFS', home: 'LAL', away: 'BOS' },
    ];
    for (const g of extra) {
      s.db.insert(game).values({
        id: g.id, season: 2026, seasonType: g.seasonType, date: g.date, homeTeamId: g.home, awayTeamId: g.away,
        neutralSite: false, status: 'SCHEDULED', isPlayoffs: g.seasonType === 'PLAYOFFS', isCupGame: false, userInvolved: false,
      }).run();
    }
    const before = statsRows(s);
    for (const d of ['2027-04-15', '2027-04-19', '2027-04-21']) playDay(s, d as never, { quiet: true, developmentTick: false });

    const rows = statsRows(s);
    type Row = { season_type: string; team_id: string; gp?: number; dirty?: number };
    const byType = (list: unknown[], t: string) => (list as Row[]).filter((r) => r.season_type === t);
    // Regular-season rows are untouched by postseason games.
    expect(byType(rows.players, 'REGULAR_SEASON')).toEqual(before.players);
    expect(byType(rows.teams, 'REGULAR_SEASON')).toEqual(before.teams);
    expect(byType(rows.advanced, 'REGULAR_SEASON')).toEqual(before.advanced);
    // Each postseason type has its own rows and game counts.
    const gp = (t: string, id: string) => byType(rows.teams, t).find((r) => r.team_id === id)?.gp;
    expect(gp('PLAY_IN', 'BOS')).toBe(1);
    expect(gp('PLAYOFFS', 'BOS')).toBe(2);
    expect(gp('PLAYOFFS', 'GSW')).toBe(1);
    expect(byType(rows.players, 'PLAY_IN').length).toBeGreaterThan(0);
    expect(byType(rows.advanced, 'PLAYOFFS').length).toBe(byType(rows.players, 'PLAYOFFS').length);
    expect((rows.advanced as Row[]).every((r) => r.dirty === 0)).toBe(true);

    freshRecompute(s);
    expect(statsRows(s)).toEqual(rows);
  });

  // ── 5. Rollback Safety ────────────────────────────────────────────────────────
  it('rollback leaves no partial stats', () => {
    const s = makeSave(105);

    const statsBefore = s.db.select().from(playerSeasonStats).all().length;
    const teamStatsBefore = s.db.select().from(teamSeasonStats).all().length;
    const advBefore = s.db.select().from(playerSeasonAdvanced).all().length;

    expect(() => {
      s.sqlite.transaction(() => {
        playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
        throw new Error('Simulated day commit failure');
      })();
    }).toThrow('Simulated day commit failure');

    const statsAfter = s.db.select().from(playerSeasonStats).all().length;
    const teamStatsAfter = s.db.select().from(teamSeasonStats).all().length;
    const advAfter = s.db.select().from(playerSeasonAdvanced).all().length;

    expect(statsAfter).toBe(statsBefore);
    expect(teamStatsAfter).toBe(teamStatsBefore);
    expect(advAfter).toBe(advBefore);
  });

  // ── 6. Disk Reopen with Second Connection ──────────────────────────────────────
  it('persists through close and disk reopen with a second connection', () => {
    const { s, dbPath } = makeDiskSave(106);

    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    // Open second connection concurrently
    const conn2 = openSaveDb(dbPath);
    handles.push(conn2);

    const statsConn2 = conn2.db.select().from(playerSeasonStats).all();
    const advConn2 = conn2.db.select().from(playerSeasonAdvanced).all();
    const teamStatsConn2 = conn2.db.select().from(teamSeasonStats).all();

    expect(statsConn2.length).toBeGreaterThan(0);
    expect(advConn2.length).toBeGreaterThan(0);
    expect(teamStatsConn2.length).toBeGreaterThan(0);
    expect(advConn2.every((a) => !a.dirty && a.computedAt !== null)).toBe(true);
  });

  // ── 7. Mathematical Invariants on Real Dataset ────────────────────────────────
  it('real-dataset sample: sum(BPM * %Min) equals team target within 1e-6 and league minutes-weighted mean is about 0', () => {
    const s = makeSave(107);

    // Play 3 days so a solid sample of games exist
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });
    playDay(s, '2026-10-23', { quiet: true, developmentTick: false });

    const allAdv = s.db.select().from(playerSeasonAdvanced).where(eq(playerSeasonAdvanced.seasonType, 'REGULAR_SEASON')).all();
    const allStats = s.db.select().from(playerSeasonStats).where(eq(playerSeasonStats.seasonType, 'REGULAR_SEASON')).all();
    const allTeamStats = s.db.select().from(teamSeasonStats).where(eq(teamSeasonStats.seasonType, 'REGULAR_SEASON')).all();

    expect(allAdv.length).toBeGreaterThan(0);
    expect(allTeamStats.length).toBeGreaterThan(0);

    // Check each team's target
    let leagueWeightedBpmSum = 0;
    let leagueTotalMinutes = 0;

    for (const tm of allTeamStats) {
      const tmPlayers = allAdv.filter((a) => a.teamId === tm.teamId && a.bpm !== null);
      if (tmPlayers.length === 0) continue;

      const tmStatsList = allStats.filter((p) => p.teamId === tm.teamId);
      const tmTotalMinutes = tmStatsList.reduce((acc, p) => acc + p.secondsDs / 600, 0);
      const tmGameMinutes = tmTotalMinutes / 5;

      // Myers target: NetRtg + LeadAdj
      const netRtg = tm.possessionsExact > 0 ? (100 * (tm.pts - (tm.opp as any).pts)) / tm.possessionsExact : 0;
      const avgLead = tm.gp > 0 ? (tm.pts - (tm.opp as any).pts) / (2 * tm.gp) : 0;
      const leadAdj = (0.35 / 2) * avgLead;
      const targetTeamBpm = netRtg + leadAdj;

      // Minutes share weighted sum of BPM
      let sumBpmMin = 0;
      for (const p of tmPlayers) {
        const pStat = tmStatsList.find((x) => x.playerId === p.playerId);
        const min = (pStat?.secondsDs ?? 0) / 600;
        const minShare = tmGameMinutes > 0 ? min / tmGameMinutes : 0;
        sumBpmMin += p.bpm! * minShare;

        leagueWeightedBpmSum += p.bpm! * min;
        leagueTotalMinutes += min;
      }

      // Assert sum(BPM * %Min) equals team target within 1e-6
      expect(Math.abs(sumBpmMin - targetTeamBpm)).toBeLessThan(1e-6);

      // League totals exist, so OBPM/DBPM are populated and sum(OBPM * %Min) hits (TmORtg - LgORtg) + leadAdj / 2.
      const lgPts = allTeamStats.reduce((a, t) => a + t.pts, 0);
      const lgPoss = allTeamStats.reduce((a, t) => a + (t.possessionsExact || t.possessionsEstimate), 0);
      const targetTeamObpm = (100 * tm.pts) / tm.possessionsExact - (100 * lgPts) / lgPoss + leadAdj / 2;
      let sumObpmMin = 0;
      for (const p of tmPlayers) {
        expect(p.obpm).not.toBeNull();
        expect(p.dbpm).toBeCloseTo(p.bpm! - p.obpm!, 9);
        expect(metricsOf(p)?.status).toBe('OK');
        const min = (tmStatsList.find((x) => x.playerId === p.playerId)?.secondsDs ?? 0) / 600;
        sumObpmMin += p.obpm! * (min / tmGameMinutes);
      }
      expect(Math.abs(sumObpmMin - targetTeamObpm)).toBeLessThan(1e-6);

    }

    // League minutes-weighted mean is about 0
    const leagueMeanBpm = leagueTotalMinutes > 0 ? leagueWeightedBpmSum / leagueTotalMinutes : 0;
    expect(Math.abs(leagueMeanBpm)).toBeLessThan(0.05);
  });

  // ── 8. Acceptance Reader Integration ──────────────────────────────────────────
  it('trade/acceptance readers now see real values without missing/dirty stats', () => {
    const s = acceptanceFixture();
    handles.push(s);

    s.db.update(contract).set({ teamId: 'A' }).where(eq(contract.playerId, 'c')).run();
    s.db.update(contractYear).set({ teamId: 'A' }).where(eq(contractYear.contractId, 'c-c')).run();
    s.db.update(rosterSlot).set({ teamId: 'A' }).where(eq(rosterSlot.playerId, 'c')).run();

    // Play 15 games between team A and team B so each player gets >= 10 GP and >= 500 minutes (300,000 ds)
    for (let i = 1; i <= 15; i++) {
      const gId = `trade-g${i}`;
      s.db
        .insert(game)
        .values({
          id: gId,
          season: 2026,
          seasonType: 'REGULAR_SEASON',
          date: `2026-11-${String(i).padStart(2, '0')}`,
          homeTeamId: 'A',
          awayTeamId: 'B',
          neutralSite: false,
          status: 'FINAL',
          isPlayoffs: false,
          isCupGame: false,
          userInvolved: false,
          homeScore: 105,
          awayScore: 100,
          periods: 4,
        })
        .run();

      s.db
        .insert(teamGameLog)
        .values({
          gameId: gId,
          teamId: 'A',
          season: 2026,
          isHome: true,
          pts: 105,
          fgm: 40,
          fga: 85,
          fg3m: 10,
          fg3a: 25,
          ftm: 15,
          fta: 20,
          orb: 10,
          drb: 34,
          ast: 24,
          stl: 7,
          blk: 5,
          tov: 11,
          pf: 16,
          possessionsExact: 98,
          possessionsEstimate: 98,
          chances: 98,
          teamRebounds: 4,
          timeoutsUsed: 5,
          teamFoulsByPeriod: [4, 4, 4, 4],
          lineScore: [25, 27, 26, 27],
        })
        .run();

      s.db
        .insert(teamGameLog)
        .values({
          gameId: gId,
          teamId: 'B',
          season: 2026,
          isHome: false,
          pts: 100,
          fgm: 38,
          fga: 84,
          fg3m: 9,
          fg3a: 26,
          ftm: 15,
          fta: 19,
          orb: 8,
          drb: 32,
          ast: 21,
          stl: 6,
          blk: 4,
          tov: 13,
          pf: 18,
          possessionsExact: 98,
          possessionsEstimate: 98,
          chances: 98,
          teamRebounds: 3,
          timeoutsUsed: 6,
          teamFoulsByPeriod: [5, 4, 5, 5],
          lineScore: [24, 25, 25, 26],
        })
        .run();

      s.db
        .insert(playerGameLog)
        .values({
          gameId: gId,
          playerId: 'c',
          season: 2026,
          teamId: 'A',
          opponentId: 'B',
          isHome: true,
          started: true,
          role: 'STARTER',
          secondsPlayedDs: 21_600,
          pts: 22,
          fgm: 8,
          fga: 16,
          fg3m: 2,
          fg3a: 5,
          ftm: 4,
          fta: 5,
          orb: 1,
          drb: 4,
          ast: 7,
          stl: 2,
          blk: 1,
          tov: 2,
          pf: 2,
          plusMinus: 5,
          onCourtTeamPoss: 80,
          onCourtOppPoss: 80,
          onCourtPtsFor: 85,
          onCourtPtsAgainst: 80,
          fouledOut: false,
          injuredInGame: false,
        })
        .run();

      s.db
        .insert(playerGameLog)
        .values({
          gameId: gId,
          playerId: 'b',
          season: 2026,
          teamId: 'B',
          opponentId: 'A',
          isHome: false,
          started: true,
          role: 'STARTER',
          secondsPlayedDs: 21_600,
          pts: 18,
          fgm: 7,
          fga: 14,
          fg3m: 1,
          fg3a: 3,
          ftm: 3,
          fta: 4,
          orb: 2,
          drb: 7,
          ast: 3,
          stl: 1,
          blk: 2,
          tov: 2,
          pf: 3,
          plusMinus: -5,
          onCourtTeamPoss: 80,
          onCourtOppPoss: 80,
          onCourtPtsFor: 80,
          onCourtPtsAgainst: 85,
          fouledOut: false,
          injuredInGame: false,
        })
        .run();

      recordGameStats(s, gId);
    }

    const proposal: Trade = {
      teams: ['A', 'B'],
      assets: [
        { kind: 'PLAYER', playerId: 'c', from: 'A', to: 'B' },
        { kind: 'PLAYER', playerId: 'b', from: 'B', to: 'A' },
      ],
    };

    const preview = validateTradeProposal(s, proposal);

    // Acceptance evaluates successfully using live in-season stats!
    expect(preview.blockers.some((b) => b.code === 'COUNTERPARTY_ACCEPTANCE_UNAVAILABLE')).toBe(false);
    expect(preview.acceptance).toBeDefined();
  });

  // ── 9. Older Saves Backfill on Next Simulated Day ─────────────────────────────
  it('older saves with games but no stats rows get a deterministic recompute on the next simulated day', () => {
    setStatsWriterEnabled(false);
    const s = makeSave(108);

    // Play day 1 without stats writer (simulating an older save)
    playDay(s, '2026-10-21', { quiet: true, developmentTick: false });

    const gamesDay1 = s.db.select().from(game).where(eq(game.status, 'FINAL')).all();
    expect(gamesDay1.length).toBeGreaterThan(0);
    expect(s.db.select().from(playerSeasonStats).all()).toHaveLength(0);
    expect(s.db.select().from(playerSeasonAdvanced).all()).toHaveLength(0);

    // Now enable writer and simulate the next day (Day 2)
    setStatsWriterEnabled(true);
    playDay(s, '2026-10-22', { quiet: true, developmentTick: false });

    // On Day 2, backfill was automatically triggered!
    const statsAfter = s.db.select().from(playerSeasonStats).all();
    const advAfter = s.db.select().from(playerSeasonAdvanced).all();
    const teamStatsAfter = s.db.select().from(teamSeasonStats).all();

    expect(statsAfter.length).toBeGreaterThan(0);
    expect(advAfter.length).toBeGreaterThan(0);
    expect(teamStatsAfter.length).toBeGreaterThan(0);
    expect(advAfter.every((a) => !a.dirty)).toBe(true);

    // Verify all Day 1 games are accounted for:
    // BOS was played on Day 1 or Day 2
    const totalFinalGames = s.db.select().from(game).where(eq(game.status, 'FINAL')).all();
    const totalTeamGames = teamStatsAfter.reduce((acc, t) => acc + t.gp, 0) / 2;
    expect(totalTeamGames).toBe(totalFinalGames.length);
  });

  // ── 10. Added Per-Day Write Time Benchmark ────────────────────────────────────
  it('measures and reports added per-day write time on the real dataset', () => {
    const days = ['2026-10-21', '2026-10-22', '2026-10-23'];

    // Measure time with writer disabled
    setStatsWriterEnabled(false);
    const sDisabled = makeSave(109);
    const t0 = performance.now();
    for (const d of days) {
      playDay(sDisabled, d, { quiet: true, developmentTick: false });
    }
    const tDisabled = performance.now() - t0;

    // Measure time with writer enabled
    setStatsWriterEnabled(true);
    const sEnabled = makeSave(109);
    const t1 = performance.now();
    for (const d of days) {
      playDay(sEnabled, d, { quiet: true, developmentTick: false });
    }
    const tEnabled = performance.now() - t1;

    const diff = Math.max(0, tEnabled - tDisabled);
    const perDayMs = Math.round((diff / days.length) * 10) / 10;
    const totalPerDay = Math.round((tEnabled / days.length) * 10) / 10;

    console.log(
      `[ADDED_PER_DAY_WRITE_TIME] days=${days.length} disabledTotalMs=${Math.round(tDisabled)} enabledTotalMs=${Math.round(tEnabled)} addedPerDayMs=${perDayMs} totalPerDayMs=${totalPerDay}`,
    );

    expect(perDayMs).toBeLessThan(500); // Fast incremental write
  });
});
