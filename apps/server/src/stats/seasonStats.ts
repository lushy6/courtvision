import { savedMetaColumnsIfAny } from '../save/settingsMemo.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { IsoDate } from '@nba/core';
import {
  game,
  playerGameLog,
  playerSeasonAdvanced,
  playerSeasonStats,
  saveMeta,
  teamGameLog,
  teamSeasonStats,
  type SaveHandle,
} from '@nba/schema';
import type { PlayType, SeasonType, ShotZone } from '@nba/schema/enums';
import { computeTeamBpm, type BpmPlayerInput, type BpmTeamContext } from './bpm.js';
import {
  computeOliverRatings,
  computeRatePercentages,
  computeWinShares,
} from './advancedMetrics.js';

export interface AggregateStatsResult {
  gameId: string;
  season: number;
  seasonType: SeasonType;
  playersUpdated: number;
}

export interface AggregateTeamStatsResult {
  gameId: string;
  season: number;
  seasonType: SeasonType;
  teamsUpdated: number;
}

export interface RecomputeAdvancedResult {
  season: number;
  seasonType: SeasonType;
  computedCount: number;
  computedAt: IsoDate;
}

let statsWriterEnabled = true;

/** The slice of a better-sqlite3 statement this module uses (bound params are positional or one named object). */
interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
const statementCache = new WeakMap<object, Map<string, Statement>>();

/** Prepared statements are cached per connection: the writer runs on every simulated game. */
function prepared(save: SaveHandle, text: string): Statement {
  let byText = statementCache.get(save.sqlite);
  if (!byText) statementCache.set(save.sqlite, (byText = new Map()));
  let stmt = byText.get(text);
  if (!stmt) byText.set(text, (stmt = save.sqlite.prepare(text) as unknown as Statement));
  return stmt;
}

export function setStatsWriterEnabled(enabled: boolean): void {
  statsWriterEnabled = enabled;
}

export function isStatsWriterEnabled(): boolean {
  return statsWriterEnabled;
}

/**
 * Merge two split maps (e.g. zoneSplits or playTypeSplits) by summing numeric fields.
 */
function mergeSplits<T extends Record<string, any>>(
  target: T | null | undefined,
  source: T | null | undefined,
): T | null {
  if (!target && !source) return null;
  if (!target) return source ? { ...source } : null;
  if (!source) return { ...target };

  const result: any = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (typeof val === 'number') {
      result[key] = (result[key] ?? 0) + val;
    } else if (typeof val === 'object' && val !== null) {
      result[key] = mergeSplits(result[key], val);
    }
  }
  return result;
}

/**
 * Merge two numeric dictionaries by summing corresponding values.
 */
function mergeRecordNumbers(
  target: Record<string, number> | null | undefined,
  source: Record<string, number> | null | undefined,
): Record<string, number> | null {
  if (!target && !source) return null;
  if (!target) return source ? { ...source } : null;
  if (!source) return { ...target };

  const result = { ...target };
  for (const [key, val] of Object.entries(source)) {
    if (typeof val === 'number') {
      result[key] = (result[key] ?? 0) + val;
    }
  }
  return result;
}

type PlayerLogRow = typeof playerGameLog.$inferSelect;
type PlayerSeasonRow = typeof playerSeasonStats.$inferSelect;
type TeamLogRow = typeof teamGameLog.$inferSelect;
type TeamSeasonRow = typeof teamSeasonStats.$inferSelect;

/** Running counting totals for one (player x season x team x seasonType) row. */
interface PlayerTotals {
  gp: number; gs: number; secondsDs: number;
  pts: number; fgm: number; fga: number; fg3m: number; fg3a: number; ftm: number; fta: number;
  orb: number; drb: number; ast: number; stl: number; blk: number; tov: number; pf: number;
  plusMinus: number; onPoss: number; onPtsFor: number; onPtsAgainst: number;
  zoneSplits: any; playTypeSplits: any; clutchGarbage: any; extras: any;
  xPtsGenerated: number | null; xPtsAllowed: number | null;
}

function emptyPlayerTotals(): PlayerTotals {
  return {
    gp: 0, gs: 0, secondsDs: 0, pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
    orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0, plusMinus: 0, onPoss: 0, onPtsFor: 0, onPtsAgainst: 0,
    zoneSplits: null, playTypeSplits: null, clutchGarbage: null, extras: null, xPtsGenerated: null, xPtsAllowed: null,
  };
}

function playerTotalsFromRow(r: PlayerSeasonRow): PlayerTotals {
  const onOff = (typeof r.onOff === 'string' ? JSON.parse(r.onOff) : r.onOff) as
    { onPoss?: number; onPtsFor?: number; onPtsAgainst?: number } | null;
  return {
    gp: r.gp, gs: r.gs, secondsDs: r.secondsDs, pts: r.pts, fgm: r.fgm, fga: r.fga, fg3m: r.fg3m, fg3a: r.fg3a,
    ftm: r.ftm, fta: r.fta, orb: r.orb, drb: r.drb, ast: r.ast, stl: r.stl, blk: r.blk, tov: r.tov, pf: r.pf,
    plusMinus: r.plusMinus, onPoss: onOff?.onPoss ?? 0, onPtsFor: onOff?.onPtsFor ?? 0, onPtsAgainst: onOff?.onPtsAgainst ?? 0,
    zoneSplits: r.zoneSplits ?? null, playTypeSplits: r.playTypeSplits ?? null,
    clutchGarbage: r.clutchGarbage ?? null, extras: r.extras ?? null,
    xPtsGenerated: r.xPtsGenerated ?? null, xPtsAllowed: r.xPtsAllowed ?? null,
  };
}

/** Fold one game log into running totals. The single source of truth for both the delta and full paths. */
function addPlayerLog(acc: PlayerTotals, l: PlayerLogRow): void {
  if (l.secondsPlayedDs > 0) acc.gp++;
  if (l.started) acc.gs++;
  acc.secondsDs += l.secondsPlayedDs;
  acc.pts += l.pts; acc.fgm += l.fgm; acc.fga += l.fga; acc.fg3m += l.fg3m; acc.fg3a += l.fg3a;
  acc.ftm += l.ftm; acc.fta += l.fta; acc.orb += l.orb; acc.drb += l.drb; acc.ast += l.ast;
  acc.stl += l.stl; acc.blk += l.blk; acc.tov += l.tov; acc.pf += l.pf; acc.plusMinus += l.plusMinus;
  acc.onPoss += l.onCourtTeamPoss; acc.onPtsFor += l.onCourtPtsFor; acc.onPtsAgainst += l.onCourtPtsAgainst;
  if (l.zoneSplits) acc.zoneSplits = mergeSplits(acc.zoneSplits, l.zoneSplits);
  if (l.playTypeSplits) acc.playTypeSplits = mergeSplits(acc.playTypeSplits, l.playTypeSplits);
  if (l.clutchGarbage) acc.clutchGarbage = mergeRecordNumbers(acc.clutchGarbage, l.clutchGarbage);
  if (l.extras) acc.extras = mergeRecordNumbers(acc.extras, l.extras);
  if (l.xPtsGenerated !== null && l.xPtsGenerated !== undefined) acc.xPtsGenerated = (acc.xPtsGenerated ?? 0) + l.xPtsGenerated;
  if (l.xPtsAllowed !== null && l.xPtsAllowed !== undefined) acc.xPtsAllowed = (acc.xPtsAllowed ?? 0) + l.xPtsAllowed;
}

function playerWriters(save: SaveHandle) {
  const upsert = prepared(save, `
    INSERT INTO player_season_stats (
      player_id, season, team_id, season_type, gp, gs, seconds_ds,
      pts, fgm, fga, fg3m, fg3a, ftm, fta, orb, drb, ast, stl, blk, tov, pf,
      plus_minus, zone_splits, play_type_splits, on_off, clutch_garbage,
      x_pts_generated, x_pts_allowed, extras
    ) VALUES (
      @playerId, @season, @teamId, @seasonType, @gp, @gs, @secondsDs,
      @pts, @fgm, @fga, @fg3m, @fg3a, @ftm, @fta, @orb, @drb, @ast, @stl, @blk, @tov, @pf,
      @plusMinus, @zoneSplits, @playTypeSplits, @onOff, @clutchGarbage,
      @xPtsGenerated, @xPtsAllowed, @extras
    )
    ON CONFLICT (player_id, season, team_id, season_type) DO UPDATE SET
      gp = excluded.gp, gs = excluded.gs, seconds_ds = excluded.seconds_ds,
      pts = excluded.pts, fgm = excluded.fgm, fga = excluded.fga, fg3m = excluded.fg3m, fg3a = excluded.fg3a,
      ftm = excluded.ftm, fta = excluded.fta, orb = excluded.orb, drb = excluded.drb, ast = excluded.ast,
      stl = excluded.stl, blk = excluded.blk, tov = excluded.tov, pf = excluded.pf,
      plus_minus = excluded.plus_minus, zone_splits = excluded.zone_splits,
      play_type_splits = excluded.play_type_splits, on_off = excluded.on_off,
      clutch_garbage = excluded.clutch_garbage, x_pts_generated = excluded.x_pts_generated,
      x_pts_allowed = excluded.x_pts_allowed, extras = excluded.extras
  `);
  const markDirty = prepared(save, `
    INSERT INTO player_season_advanced (
      player_id, season, team_id, season_type, dirty, computed_at,
      ts_pct, efg_pct, usg_pct, ortg, drtg, obpm, dbpm, bpm, vorp, ws, ws48, metrics, percentiles
    ) VALUES (
      @playerId, @season, @teamId, @seasonType, 1, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, @metrics, NULL
    )
    ON CONFLICT (player_id, season, team_id, season_type) DO UPDATE SET
      dirty = 1
  `);
  return (playerId: string, teamId: string, season: number, seasonType: SeasonType, t: PlayerTotals) => {
    upsert.run({
      playerId, season, teamId, seasonType,
      gp: t.gp, gs: t.gs, secondsDs: t.secondsDs, pts: t.pts, fgm: t.fgm, fga: t.fga, fg3m: t.fg3m, fg3a: t.fg3a,
      ftm: t.ftm, fta: t.fta, orb: t.orb, drb: t.drb, ast: t.ast, stl: t.stl, blk: t.blk, tov: t.tov, pf: t.pf,
      plusMinus: t.plusMinus,
      zoneSplits: t.zoneSplits ? JSON.stringify(t.zoneSplits) : null,
      playTypeSplits: t.playTypeSplits ? JSON.stringify(t.playTypeSplits) : null,
      onOff: JSON.stringify({ onPoss: t.onPoss, onPtsFor: t.onPtsFor, onPtsAgainst: t.onPtsAgainst, offPoss: 0, offPtsFor: 0, offPtsAgainst: 0 }),
      clutchGarbage: t.clutchGarbage ? JSON.stringify(t.clutchGarbage) : null,
      xPtsGenerated: t.xPtsGenerated, xPtsAllowed: t.xPtsAllowed,
      extras: t.extras ? JSON.stringify(t.extras) : null,
    });
    markDirty.run({ playerId, season, teamId, seasonType, metrics: JSON.stringify({ dirtyReason: 'NEW_GAME_AGGREGATED' }) });
  };
}

function finalGame(save: SaveHandle, gameId: string) {
  const g = save.db.select().from(game).where(eq(game.id, gameId)).get();
  if (!g) throw new Error(`Game ${gameId} not found`);
  if (g.status !== 'FINAL') throw new Error(`Cannot aggregate game ${gameId}: status is ${g.status}, expected FINAL`);
  return g;
}

/**
 * Aggregate a single FINAL game into player_season_stats and mark player_season_advanced dirty.
 *
 * Requirements satisfied:
 * 1. Callable inside an existing transaction (does not begin an un-nestable transaction).
 * 2. One row per (playerId x season x teamId x seasonType), so traded players retain separate team rows.
 * 3. Idempotent per game: re-derives the affected rows from every canonical player_game_log row of FINAL games.
 *    Replaying the same game never double-counts.
 * 4. Marks corresponding player_season_advanced rows dirty=true so stale BPM is never presented as current.
 */
export function aggregateGameStats(save: SaveHandle, gameId: string): AggregateStatsResult {
  const g = finalGame(save, gameId);
  const { season, seasonType } = g;

  const logsInGame = save.db
    .select({ playerId: playerGameLog.playerId, teamId: playerGameLog.teamId })
    .from(playerGameLog)
    .where(eq(playerGameLog.gameId, gameId))
    .all();
  if (logsInGame.length === 0) return { gameId, season, seasonType, playersUpdated: 0 };

  const playerTeams = new Map<string, { playerId: string; teamId: string }>();
  for (const log of logsInGame) playerTeams.set(`${log.playerId}:${log.teamId}`, log);
  const playerIds = [...new Set(logsInGame.map((l) => l.playerId))];

  // All FINAL logs for these players in this season type, in commit order (game date, then game rowid).
  const allLogs = save.db
    .select({ log: playerGameLog })
    .from(playerGameLog)
    .innerJoin(game, eq(playerGameLog.gameId, game.id))
    .where(
      and(
        inArray(playerGameLog.playerId, playerIds),
        eq(playerGameLog.season, season),
        eq(game.seasonType, seasonType),
        eq(game.status, 'FINAL'),
      ),
    )
    .orderBy(game.date, sql`${game}.rowid`)
    .all();

  const totals = new Map<string, PlayerTotals>();
  for (const { log } of allLogs) {
    const key = `${log.playerId}:${log.teamId}`;
    if (!playerTeams.has(key)) continue;
    const acc = totals.get(key) ?? emptyPlayerTotals();
    addPlayerLog(acc, log);
    totals.set(key, acc);
  }

  const write = playerWriters(save);
  for (const [key, { playerId, teamId }] of playerTeams) {
    write(playerId, teamId, season, seasonType, totals.get(key) ?? emptyPlayerTotals());
  }
  return { gameId, season, seasonType, playersUpdated: playerTeams.size };
}

/** Running totals for one team row: own box, opponent mirror box, record and possessions. */
interface TeamTotals {
  gp: number; w: number; l: number;
  own: Record<BoxKey, number>; opp: Record<BoxKey, number>;
  possessionsExact: number; possessionsEstimate: number; oppPoss: number;
}
const BOX_KEYS = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'stl', 'blk', 'tov', 'pf'] as const;
type BoxKey = (typeof BOX_KEYS)[number];

function zeroBox(): Record<BoxKey, number> {
  return Object.fromEntries(BOX_KEYS.map((k) => [k, 0])) as Record<BoxKey, number>;
}

function emptyTeamTotals(): TeamTotals {
  return { gp: 0, w: 0, l: 0, own: zeroBox(), opp: zeroBox(), possessionsExact: 0, possessionsEstimate: 0, oppPoss: 0 };
}

function teamTotalsFromRow(r: TeamSeasonRow): TeamTotals {
  const opp = (typeof r.opp === 'string' ? JSON.parse(r.opp) : r.opp) as Record<string, number> | null;
  const own = zeroBox();
  const oppBox = zeroBox();
  for (const k of BOX_KEYS) {
    own[k] = r[k];
    oppBox[k] = opp?.[k] ?? 0;
  }
  return { gp: r.gp, w: r.w, l: r.l, own, opp: oppBox, possessionsExact: r.possessionsExact,
    possessionsEstimate: r.possessionsEstimate, oppPoss: opp?.possessions ?? 0 };
}

function addTeamLog(acc: TeamTotals, own: TeamLogRow, opp: TeamLogRow | undefined): void {
  acc.gp++;
  for (const k of BOX_KEYS) acc.own[k] += own[k];
  acc.possessionsExact += own.possessionsExact;
  acc.possessionsEstimate += own.possessionsEstimate;
  if (opp) {
    if (own.pts > opp.pts) acc.w++;
    else if (own.pts < opp.pts) acc.l++;
    for (const k of BOX_KEYS) acc.opp[k] += opp[k];
    acc.oppPoss += opp.possessionsExact;
  }
}

function teamWriter(save: SaveHandle) {
  const upsert = prepared(save, `
    INSERT INTO team_season_stats (
      team_id, season, season_type, gp, w, l,
      pts, fgm, fga, fg3m, fg3a, ftm, fta, orb, drb, ast, stl, blk, tov, pf,
      possessions_exact, possessions_estimate, opp,
      pace, ortg, drtg, net_rtg, four_factors, zone_splits, play_type_splits, splits
    ) VALUES (
      @teamId, @season, @seasonType, @gp, @w, @l,
      @pts, @fgm, @fga, @fg3m, @fg3a, @ftm, @fta, @orb, @drb, @ast, @stl, @blk, @tov, @pf,
      @possessionsExact, @possessionsEstimate, @opp,
      @pace, @ortg, @drtg, @netRtg, @fourFactors, NULL, NULL, NULL
    )
    ON CONFLICT (team_id, season, season_type) DO UPDATE SET
      gp = excluded.gp, w = excluded.w, l = excluded.l,
      pts = excluded.pts, fgm = excluded.fgm, fga = excluded.fga, fg3m = excluded.fg3m, fg3a = excluded.fg3a,
      ftm = excluded.ftm, fta = excluded.fta, orb = excluded.orb, drb = excluded.drb, ast = excluded.ast,
      stl = excluded.stl, blk = excluded.blk, tov = excluded.tov, pf = excluded.pf,
      possessions_exact = excluded.possessions_exact, possessions_estimate = excluded.possessions_estimate,
      opp = excluded.opp, pace = excluded.pace, ortg = excluded.ortg, drtg = excluded.drtg,
      net_rtg = excluded.net_rtg, four_factors = excluded.four_factors,
      zone_splits = excluded.zone_splits, play_type_splits = excluded.play_type_splits, splits = excluded.splits
  `);
  return (teamId: string, season: number, seasonType: SeasonType, t: TeamTotals) => {
    const { gp, possessionsExact } = t;
    const o = t.own;
    const p = t.opp;
    const pace = gp > 0 ? Number((possessionsExact / gp).toFixed(2)) : null;
    const ortg = possessionsExact > 0 ? Number(((100 * o.pts) / possessionsExact).toFixed(2)) : null;
    const drtg = possessionsExact > 0 ? Number(((100 * p.pts) / possessionsExact).toFixed(2)) : null;
    const netRtg = ortg !== null && drtg !== null ? Number((ortg - drtg).toFixed(2)) : null;
    const fourFactors = {
      efg: o.fga > 0 ? Number(((o.fgm + 0.5 * o.fg3m) / o.fga).toFixed(4)) : 0,
      tovPct: o.fga + 0.44 * o.fta + o.tov > 0 ? Number((o.tov / (o.fga + 0.44 * o.fta + o.tov)).toFixed(4)) : 0,
      orbPct: o.orb + p.drb > 0 ? Number((o.orb / (o.orb + p.drb)).toFixed(4)) : 0,
      ftr: o.fga > 0 ? Number((o.fta / o.fga).toFixed(4)) : 0,
      oppEfg: p.fga > 0 ? Number(((p.fgm + 0.5 * p.fg3m) / p.fga).toFixed(4)) : 0,
      oppTovPct: p.fga + 0.44 * p.fta + p.tov > 0 ? Number((p.tov / (p.fga + 0.44 * p.fta + p.tov)).toFixed(4)) : 0,
      oppOrbPct: p.orb + o.drb > 0 ? Number((p.orb / (p.orb + o.drb)).toFixed(4)) : 0,
      oppFtr: p.fga > 0 ? Number((p.fta / p.fga).toFixed(4)) : 0,
    };
    upsert.run({
      teamId, season, seasonType, gp, w: t.w, l: t.l, ...o,
      possessionsExact, possessionsEstimate: t.possessionsEstimate,
      opp: JSON.stringify({ ...p, possessions: t.oppPoss }),
      pace, ortg, drtg, netRtg, fourFactors: JSON.stringify(fourFactors),
    });
  };
}

/**
 * Aggregate a single FINAL game into team_season_stats.
 * Re-derives the two teams' rows from canonical team_game_log rows of FINAL games. Idempotent per game.
 */
export function aggregateTeamStats(save: SaveHandle, gameId: string): AggregateTeamStatsResult {
  const g = finalGame(save, gameId);
  const { season, seasonType } = g;
  const teamIds = [g.homeTeamId, g.awayTeamId];

  const ownLogs = save.db
    .select({ log: teamGameLog })
    .from(teamGameLog)
    .innerJoin(game, eq(teamGameLog.gameId, game.id))
    .where(
      and(
        inArray(teamGameLog.teamId, teamIds),
        eq(teamGameLog.season, season),
        eq(game.seasonType, seasonType),
        eq(game.status, 'FINAL'),
      ),
    )
    .orderBy(game.date, sql`${game}.rowid`)
    .all();
  const gameIds = [...new Set(ownLogs.map((r) => r.log.gameId))];
  if (gameIds.length === 0) return { gameId, season, seasonType, teamsUpdated: 0 };

  const logsByGame = new Map<string, TeamLogRow[]>();
  for (const log of save.db.select().from(teamGameLog).where(inArray(teamGameLog.gameId, gameIds)).all()) {
    const list = logsByGame.get(log.gameId) ?? [];
    list.push(log);
    logsByGame.set(log.gameId, list);
  }

  const totals = new Map<string, TeamTotals>();
  for (const { log } of ownLogs) {
    const acc = totals.get(log.teamId) ?? emptyTeamTotals();
    addTeamLog(acc, log, logsByGame.get(log.gameId)?.find((o) => o.teamId !== log.teamId));
    totals.set(log.teamId, acc);
  }

  const write = teamWriter(save);
  for (const [teamId, t] of totals) write(teamId, season, seasonType, t);
  return { gameId, season, seasonType, teamsUpdated: teamIds.length };
}

/**
 * Delta fold of one newly committed FINAL game: existing season rows + this game's logs.
 * O(players in the game), independent of how many games the season already has. The caller
 * guarantees the game has not been folded yet (see recordGameStats' consistency guard).
 */
function foldGameIntoSeasonTotals(save: SaveHandle, g: typeof game.$inferSelect): void {
  const { season, seasonType } = g;

  const playerLogs = save.db.select().from(playerGameLog).where(eq(playerGameLog.gameId, g.id)).all();
  // One batched read of the existing season rows for everyone in this game.
  const existingPlayers = new Map<string, PlayerSeasonRow>();
  if (playerLogs.length > 0) {
    for (const row of save.db.select().from(playerSeasonStats).where(and(
      inArray(playerSeasonStats.playerId, [...new Set(playerLogs.map((l) => l.playerId))]),
      eq(playerSeasonStats.season, season), eq(playerSeasonStats.seasonType, seasonType))).all()) {
      existingPlayers.set(`${row.playerId}:${row.teamId}`, row);
    }
  }
  const writePlayer = playerWriters(save);
  for (const log of playerLogs) {
    const row = existingPlayers.get(`${log.playerId}:${log.teamId}`);
    const acc = row ? playerTotalsFromRow(row) : emptyPlayerTotals();
    addPlayerLog(acc, log);
    writePlayer(log.playerId, log.teamId, season, seasonType, acc);
  }

  const writeTeam = teamWriter(save);
  const teamLogs = save.db.select().from(teamGameLog).where(eq(teamGameLog.gameId, g.id)).all();
  const existingTeams = new Map(save.db.select().from(teamSeasonStats).where(and(
    inArray(teamSeasonStats.teamId, [g.homeTeamId, g.awayTeamId]),
    eq(teamSeasonStats.season, season), eq(teamSeasonStats.seasonType, seasonType))).all().map((r) => [r.teamId, r]));
  for (const own of teamLogs) {
    const row = existingTeams.get(own.teamId);
    const acc = row ? teamTotalsFromRow(row) : emptyTeamTotals();
    addTeamLog(acc, own, teamLogs.find((o) => o.teamId !== own.teamId));
    writeTeam(own.teamId, season, seasonType, acc);
  }
}

/**
 * Batch recompute of player_season_advanced for a season and seasonType.
 *
 * Sets dirty = false and computedAt to save's currentDate or overrideDate.
 * Computes TS%, eFG%, USG%, Oliver ORtg/DRtg, and BPM (OBPM/DBPM), VORP, Win Shares.
 */
export function recomputeSeasonAdvanced(
  save: SaveHandle,
  season: number,
  seasonType: SeasonType,
  overrideDate?: IsoDate,
): RecomputeAdvancedResult {
  const meta = savedMetaColumnsIfAny(save);
  const computedAt = overrideDate ?? meta?.currentDate ?? (`${season}-10-25` as IsoDate);

  // 1. Load player_season_stats for this season & seasonType. Only the columns BPM needs (no split JSON),
  // in a fixed (team, player) order so float sums never depend on row insertion order.
  const pss = playerSeasonStats;
  const allSeasonStats = save.db
    .select({
      playerId: pss.playerId, teamId: pss.teamId, secondsDs: pss.secondsDs,
      pts: pss.pts, fgm: pss.fgm, fga: pss.fga, fg3m: pss.fg3m, fg3a: pss.fg3a, ftm: pss.ftm, fta: pss.fta,
      orb: pss.orb, drb: pss.drb, ast: pss.ast, stl: pss.stl, blk: pss.blk, tov: pss.tov, pf: pss.pf,
      onOff: pss.onOff,
    })
    .from(pss)
    .where(and(eq(pss.season, season), eq(pss.seasonType, seasonType)))
    .orderBy(pss.teamId, pss.playerId)
    .all();

  if (allSeasonStats.length === 0) {
    return { season, seasonType, computedCount: 0, computedAt };
  }

  interface TeamAccumulator {
    teamId: string;
    games: number;
    minutes: number;
    possessions: number;
    pts: number;
    fgm: number;
    fga: number;
    fg3m: number;
    fg3a: number;
    ftm: number;
    fta: number;
    orb: number;
    drb: number;
    trb: number;
    ast: number;
    stl: number;
    blk: number;
    tov: number;
    pf: number;
    oppPts: number;
    oppFgm: number;
    oppFga: number;
    oppFg3m: number;
    oppFg3a: number;
    oppFtm: number;
    oppFta: number;
    oppOrb: number;
    oppDrb: number;
    oppTrb: number;
    oppAst: number;
    oppStl: number;
    oppBlk: number;
    oppTov: number;
    oppPf: number;
    oppPoss: number;
  }

  const teamTotals = new Map<string, TeamAccumulator>();

  // Try fast-path: load saved totals from team_season_stats
  const teamRows = save.db
    .select()
    .from(teamSeasonStats)
    .where(
      and(
        eq(teamSeasonStats.season, season),
        eq(teamSeasonStats.seasonType, seasonType),
      ),
    )
    .orderBy(teamSeasonStats.teamId)
    .all();

  if (teamRows.length > 0) {
    for (const t of teamRows) {
      const opp = (typeof t.opp === 'string' ? JSON.parse(t.opp) : t.opp) as Record<string, number>;
      teamTotals.set(t.teamId, {
        teamId: t.teamId,
        games: t.gp,
        minutes: 0, // will be populated from player_season_stats below
        possessions: t.possessionsExact || t.possessionsEstimate,
        pts: t.pts,
        fgm: t.fgm,
        fga: t.fga,
        fg3m: t.fg3m,
        fg3a: t.fg3a,
        ftm: t.ftm,
        fta: t.fta,
        orb: t.orb,
        drb: t.drb,
        trb: t.orb + t.drb,
        ast: t.ast,
        stl: t.stl,
        blk: t.blk,
        tov: t.tov,
        pf: t.pf,
        oppPts: opp?.pts ?? 0,
        oppFgm: opp?.fgm ?? 0,
        oppFga: opp?.fga ?? 0,
        oppFg3m: opp?.fg3m ?? 0,
        oppFg3a: opp?.fg3a ?? 0,
        oppFtm: opp?.ftm ?? 0,
        oppFta: opp?.fta ?? 0,
        oppOrb: opp?.orb ?? 0,
        oppDrb: opp?.drb ?? 0,
        oppTrb: (opp?.orb ?? 0) + (opp?.drb ?? 0),
        oppAst: opp?.ast ?? 0,
        oppStl: opp?.stl ?? 0,
        oppBlk: opp?.blk ?? 0,
        oppTov: opp?.tov ?? 0,
        oppPf: opp?.pf ?? 0,
        oppPoss: opp?.possessions ?? t.possessionsExact,
      });
    }
  } else {
    // Fallback: load all FINAL team_game_log rows for this season & seasonType
    const teamLogs = save.db
      .select({
        log: teamGameLog,
        awayTeamId: game.awayTeamId,
        homeTeamId: game.homeTeamId,
      })
      .from(teamGameLog)
      .innerJoin(game, eq(teamGameLog.gameId, game.id))
      .where(
        and(
          eq(teamGameLog.season, season),
          eq(game.seasonType, seasonType),
          eq(game.status, 'FINAL'),
        ),
      )
      .all();

    const teamLogsByGame = new Map<string, typeof teamLogs>();
    for (const entry of teamLogs) {
      const list = teamLogsByGame.get(entry.log.gameId) ?? [];
      list.push(entry);
      teamLogsByGame.set(entry.log.gameId, list);
    }

    for (const gameLogs of teamLogsByGame.values()) {
      if (gameLogs.length < 2) continue;
      const t1 = gameLogs[0]!;
      const t2 = gameLogs[1]!;

      for (const [own, opp] of [
        [t1.log, t2.log],
        [t2.log, t1.log],
      ] as const) {
        const acc = teamTotals.get(own.teamId) ?? {
          teamId: own.teamId,
          games: 0,
          minutes: 0,
          possessions: 0,
          pts: 0,
          fgm: 0,
          fga: 0,
          fg3m: 0,
          fg3a: 0,
          ftm: 0,
          fta: 0,
          orb: 0,
          drb: 0,
          trb: 0,
          ast: 0,
          stl: 0,
          blk: 0,
          tov: 0,
          pf: 0,
          oppPts: 0,
          oppFgm: 0,
          oppFga: 0,
          oppFg3m: 0,
          oppFg3a: 0,
          oppFtm: 0,
          oppFta: 0,
          oppOrb: 0,
          oppDrb: 0,
          oppTrb: 0,
          oppAst: 0,
          oppStl: 0,
          oppBlk: 0,
          oppTov: 0,
          oppPf: 0,
          oppPoss: 0,
        };

        acc.games++;
        acc.possessions += own.possessionsExact || own.possessionsEstimate;
        acc.pts += own.pts;
        acc.fgm += own.fgm;
        acc.fga += own.fga;
        acc.fg3m += own.fg3m;
        acc.fg3a += own.fg3a;
        acc.ftm += own.ftm;
        acc.fta += own.fta;
        acc.orb += own.orb;
        acc.drb += own.drb;
        acc.trb += own.orb + own.drb;
        acc.ast += own.ast;
        acc.stl += own.stl;
        acc.blk += own.blk;
        acc.tov += own.tov;
        acc.pf += own.pf;

        acc.oppPts += opp.pts;
        acc.oppFgm += opp.fgm;
        acc.oppFga += opp.fga;
        acc.oppFg3m += opp.fg3m;
        acc.oppFg3a += opp.fg3a;
        acc.oppFtm += opp.ftm;
        acc.oppFta += opp.fta;
        acc.oppOrb += opp.orb;
        acc.oppDrb += opp.drb;
        acc.oppTrb += opp.orb + opp.drb;
        acc.oppAst += opp.ast;
        acc.oppStl += opp.stl;
        acc.oppBlk += opp.blk;
        acc.oppTov += opp.tov;
        acc.oppPf += opp.pf;
        acc.oppPoss += opp.possessionsExact || opp.possessionsEstimate;

        teamTotals.set(own.teamId, acc);
      }
    }
  }

  // Populate team player total minutes from player_season_stats (integer deciseconds, then one division)
  const teamSecondsDs = new Map<string, number>();
  for (const s of allSeasonStats) teamSecondsDs.set(s.teamId, (teamSecondsDs.get(s.teamId) ?? 0) + s.secondsDs);
  for (const [teamId, ds] of teamSecondsDs) {
    const acc = teamTotals.get(teamId);
    if (acc) acc.minutes = ds / 600;
  }

  // Group player season stats by teamId
  const playerStatsByTeam = new Map<string, typeof allSeasonStats>();
  for (const s of allSeasonStats) {
    const list = playerStatsByTeam.get(s.teamId) ?? [];
    list.push(s);
    playerStatsByTeam.set(s.teamId, list);
  }

  // Calculate league baseline context
  let lgPts = 0;
  let lgPoss = 0;
  let lgFga = 0;
  let lgFta = 0;
  let lgGames = 0;
  for (const t of teamTotals.values()) {
    lgPts += t.pts;
    lgPoss += t.possessions;
    lgFga += t.fga;
    lgFta += t.fta;
    lgGames += t.games;
  }
  const lgPpg = lgGames > 0 ? (2 * lgPts) / lgGames : 114.5;
  const lgPace = lgGames > 0 ? (2 * lgPoss) / (lgGames * 2) : 98.8;

  let computedCount = 0;

  const advStmt = prepared(save, `
    INSERT INTO player_season_advanced (
      player_id, season, team_id, season_type, dirty, computed_at,
      ts_pct, efg_pct, usg_pct, ortg, drtg, obpm, dbpm, bpm, vorp, ws, ws48, metrics, percentiles
    ) VALUES (
      @playerId, @season, @teamId, @seasonType, 0, @computedAt,
      @tsPct, @efgPct, @usgPct, @ortg, @drtg, @obpm, @dbpm, @bpm, @vorp, @ws, @ws48, @metrics, NULL
    )
    ON CONFLICT (player_id, season, team_id, season_type) DO UPDATE SET
      dirty = 0,
      computed_at = excluded.computed_at,
      ts_pct = excluded.ts_pct,
      efg_pct = excluded.efg_pct,
      usg_pct = excluded.usg_pct,
      ortg = excluded.ortg,
      drtg = excluded.drtg,
      obpm = excluded.obpm,
      dbpm = excluded.dbpm,
      bpm = excluded.bpm,
      vorp = excluded.vorp,
      ws = excluded.ws,
      ws48 = excluded.ws48,
      metrics = excluded.metrics
  `);

  // Process team by team
  for (const [teamId, pStatsList] of playerStatsByTeam.entries()) {
    const tm = teamTotals.get(teamId);
    const tmGames = tm?.games ?? 0;
    const tmMinutes = tm?.minutes ?? (teamSecondsDs.get(teamId) ?? 0) / 600;
    const tmPoss = tm?.possessions ?? 0;

    const teamCtx: BpmTeamContext = {
      teamId,
      games: tmGames,
      minutes: tmMinutes,
      possessions: tmPoss,
      pts: tm?.pts ?? 0,
      fga: tm?.fga ?? 0,
      fta: tm?.fta ?? 0,
      fg3m: tm?.fg3m ?? 0,
      orb: tm?.orb ?? 0,
      drb: tm?.drb ?? 0,
      trb: tm?.trb ?? 0,
      ast: tm?.ast ?? 0,
      stl: tm?.stl ?? 0,
      blk: tm?.blk ?? 0,
      tov: tm?.tov ?? 0,
      pf: tm?.pf ?? 0,
      oppPts: tm?.oppPts ?? 0,
      oppPoss: tm?.oppPoss ?? 0,
    };

    const teamBox = {
      pts: tm?.pts ?? 0,
      fgm: tm?.fgm ?? 0,
      fga: tm?.fga ?? 0,
      fg3m: tm?.fg3m ?? 0,
      fg3a: tm?.fg3a ?? 0,
      ftm: tm?.ftm ?? 0,
      fta: tm?.fta ?? 0,
      orb: tm?.orb ?? 0,
      drb: tm?.drb ?? 0,
      ast: tm?.ast ?? 0,
      stl: tm?.stl ?? 0,
      blk: tm?.blk ?? 0,
      tov: tm?.tov ?? 0,
      pf: tm?.pf ?? 0,
    };

    const oppBox = {
      pts: tm?.oppPts ?? 0,
      fgm: tm?.oppFgm ?? 0,
      fga: tm?.oppFga ?? 0,
      fg3m: tm?.oppFg3m ?? 0,
      fg3a: tm?.oppFg3a ?? 0,
      ftm: tm?.oppFtm ?? 0,
      fta: tm?.oppFta ?? 0,
      orb: tm?.oppOrb ?? 0,
      drb: tm?.oppDrb ?? 0,
      ast: tm?.oppAst ?? 0,
      stl: tm?.oppStl ?? 0,
      blk: tm?.oppBlk ?? 0,
      tov: tm?.oppTov ?? 0,
      pf: tm?.oppPf ?? 0,
    };

    // Prepare inputs for BPM calculation
    const bpmInputs: BpmPlayerInput[] = pStatsList.map((p) => ({
      playerId: p.playerId,
      minutes: p.secondsDs / 600,
      pts: p.pts,
      fgm: p.fgm,
      fga: p.fga,
      fg3m: p.fg3m,
      fg3a: p.fg3a,
      ftm: p.ftm,
      fta: p.fta,
      orb: p.orb,
      drb: p.drb,
      ast: p.ast,
      stl: p.stl,
      blk: p.blk,
      tov: p.tov,
      pf: p.pf,
    }));

    const bpmResults = computeTeamBpm(bpmInputs, teamCtx, {
      pts: lgPts,
      poss: lgPoss,
      fga: lgFga,
      fta: lgFta,
    });
    const bpmByPlayer = new Map(bpmResults.map((r) => [r.playerId, r]));

    for (const p of pStatsList) {
      const playerMinutes = p.secondsDs / 600;
      const bpmResult = bpmByPlayer.get(p.playerId);

      const playerBox = {
        pts: p.pts,
        fgm: p.fgm,
        fga: p.fga,
        fg3m: p.fg3m,
        fg3a: p.fg3a,
        ftm: p.ftm,
        fta: p.fta,
        orb: p.orb,
        drb: p.drb,
        ast: p.ast,
        stl: p.stl,
        blk: p.blk,
        tov: p.tov,
        pf: p.pf,
      };

      const rateStats = computeRatePercentages(
        playerBox,
        teamBox,
        oppBox,
        playerMinutes,
        tmMinutes,
        tmPoss,
        tm?.oppPoss ?? tmPoss,
      );

      const oliver = computeOliverRatings(
        playerBox,
        teamBox,
        oppBox,
        playerMinutes,
        tmMinutes,
        tmPoss,
        tm?.oppPoss ?? tmPoss,
      );

      const tmPace = tmGames > 0 && tmPoss > 0 ? tmPoss / tmGames : lgPace;
      const ws = computeWinShares(
        oliver.pointsProduced,
        oliver.individualPossessions,
        oliver.drtg,
        playerMinutes,
        tmMinutes,
        tmPoss,
        lgPpg,
        lgPace,
        tmPace,
      );

      // On-court ratings from onOff JSON
      const onOff = (typeof p.onOff === 'string' ? JSON.parse(p.onOff) : p.onOff) as {
        onPoss?: number;
        onPtsFor?: number;
        onPtsAgainst?: number;
      } | null;
      const onCourtORtg =
        onOff && onOff.onPoss && onOff.onPoss > 0 && onOff.onPtsFor !== undefined
          ? Number(((100 * onOff.onPtsFor) / onOff.onPoss).toFixed(1))
          : null;
      const onCourtDRtg =
        onOff && onOff.onPoss && onOff.onPoss > 0 && onOff.onPtsAgainst !== undefined
          ? Number(((100 * onOff.onPtsAgainst) / onOff.onPoss).toFixed(1))
          : null;

      const combinedMetrics: Record<string, number | string> = {
        ...(bpmResult?.metrics ?? {}),
        astPct: rateStats.astPct !== null ? Number(rateStats.astPct.toFixed(1)) : 0,
        orbPct: rateStats.orbPct !== null ? Number(rateStats.orbPct.toFixed(1)) : 0,
        drbPct: rateStats.drbPct !== null ? Number(rateStats.drbPct.toFixed(1)) : 0,
        trbPct: rateStats.trbPct !== null ? Number(rateStats.trbPct.toFixed(1)) : 0,
        stlPct: rateStats.stlPct !== null ? Number(rateStats.stlPct.toFixed(1)) : 0,
        blkPct: rateStats.blkPct !== null ? Number(rateStats.blkPct.toFixed(1)) : 0,
        tovPct: rateStats.tovPct !== null ? Number(rateStats.tovPct.toFixed(1)) : 0,
        pointsProduced: oliver.pointsProduced ?? 0,
        individualPossessions: oliver.individualPossessions ?? 0,
        stopPct: oliver.stopPct ?? 0,
        onCourtORtg: onCourtORtg ?? 0,
        onCourtDRtg: onCourtDRtg ?? 0,
      };

      const advancedPayload = {
        playerId: p.playerId,
        season,
        teamId,
        seasonType,
        dirty: false,
        computedAt,
        tsPct: rateStats.tsPct !== null ? Number(rateStats.tsPct.toFixed(4)) : null,
        efgPct: rateStats.efgPct !== null ? Number(rateStats.efgPct.toFixed(4)) : null,
        usgPct: rateStats.usgPct !== null ? Number(rateStats.usgPct.toFixed(2)) : null,
        ortg: oliver.ortg,
        drtg: oliver.drtg,
        obpm: bpmResult ? bpmResult.obpm : null,
        dbpm: bpmResult ? bpmResult.dbpm : null,
        bpm: bpmResult ? bpmResult.bpm : null,
        vorp: bpmResult ? bpmResult.vorp : null,
        ws: ws.ws,
        ws48: ws.ws48,
      };

      advStmt.run({
        playerId: p.playerId,
        season,
        teamId,
        seasonType,
        computedAt,
        tsPct: advancedPayload.tsPct,
        efgPct: advancedPayload.efgPct,
        usgPct: advancedPayload.usgPct,
        ortg: advancedPayload.ortg,
        drtg: advancedPayload.drtg,
        obpm: advancedPayload.obpm,
        dbpm: advancedPayload.dbpm,
        bpm: advancedPayload.bpm,
        vorp: advancedPayload.vorp,
        ws: advancedPayload.ws,
        ws48: advancedPayload.ws48,
        metrics: JSON.stringify(combinedMetrics),
      });

      computedCount++;
    }
  }

  return {
    season,
    seasonType,
    computedCount,
    computedAt,
  };
}

/**
 * Rebuild player_season_stats and team_season_stats for a season/seasonType from scratch: every FINAL game is
 * folded in commit order (game date, then game rowid) with the same fold the simulated-day path uses, so a full
 * recompute is row-for-row identical to incremental writing. Advanced rows are cleared and come back dirty;
 * follow with recomputeSeasonAdvanced.
 */
export function recomputeSeasonStats(
  save: SaveHandle,
  season: number,
  seasonType: SeasonType,
): { aggregatedPlayers: number; aggregatedTeams: number } {
  for (const table of ['player_season_advanced', 'player_season_stats', 'team_season_stats']) {
    prepared(save, `DELETE FROM ${table} WHERE season = ? AND season_type = ?`).run(season, seasonType);
  }
  const finalGames = save.db
    .select()
    .from(game)
    .where(and(eq(game.season, season), eq(game.seasonType, seasonType), eq(game.status, 'FINAL')))
    .orderBy(game.date, sql`${game}.rowid`)
    .all();
  for (const g of finalGames) foldGameIntoSeasonTotals(save, g);
  return { aggregatedPlayers: finalGames.length, aggregatedTeams: finalGames.length };
}

/**
 * Single entry point called by the season loop's writeResult, after the game's logs and F1's saveSimInput,
 * inside the transaction that commits the simulated day. Reads committed rows only; draws no RNG.
 *
 * 1. Counting totals: delta-fold this game into player/team season rows. A consistency guard compares the
 *    team-game rows already folded with the FINAL team logs in the save. Any mismatch (an older save with games
 *    but no stats rows, a repeated call, a hand-edited save) triggers a deterministic full rebuild instead, so
 *    totals can never double-count or drift.
 * 2. Advanced metrics: league context (lgORtg, lgPPG, pace) moves with every game, so every player's
 *    OBPM/DBPM/WS changes. They are recomputed for the whole season type once, after the day's last game.
 *    Rows are dirty only between games inside the uncommitted day transaction.
 */
export function recordGameStats(save: SaveHandle, gameId: string): void {
  if (!statsWriterEnabled) return;

  const g = save.db.select().from(game).where(eq(game.id, gameId)).get();
  if (!g || g.status !== 'FINAL') return;
  const { season, seasonType } = g;

  const folded = (prepared(save, 'SELECT coalesce(sum(gp), 0) AS n FROM team_season_stats WHERE season = ? AND season_type = ?')
    .get(season, seasonType) as { n: number }).n;
  const expected = (prepared(save, `SELECT count(*) AS n FROM team_game_log t JOIN game g ON g.id = t.game_id
              WHERE g.season = ? AND g.season_type = ? AND g.status = 'FINAL' AND g.id != ?`)
    .get(season, seasonType, gameId) as { n: number }).n;

  if (folded === expected) foldGameIntoSeasonTotals(save, g);
  else recomputeSeasonStats(save, season, seasonType);

  const pending = (prepared(save, `SELECT count(*) AS n FROM game WHERE date = ? AND status = 'SCHEDULED'`)
    .get(g.date) as { n: number }).n;
  if (pending > 0) return;

  const playedToday = prepared(save, `SELECT DISTINCT season, season_type AS seasonType FROM game WHERE date = ? AND status = 'FINAL'
              ORDER BY season, season_type`)
    .all(g.date) as { season: number; seasonType: SeasonType }[];
  for (const t of playedToday) recomputeSeasonAdvanced(save, t.season, t.seasonType, g.date as IsoDate);
}
