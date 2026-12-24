import { GAME_ENGINE_VERSION, simulateGame, type GameResult, type GameSimInput, type PlayerSimView, type PlayEvent } from '@nba/engine';
import { game, gameSimInput, playerGameLog, teamGameLog, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';

export type PlayByPlayErrorCode =
  | 'PLAY_BY_PLAY_UNAVAILABLE'
  | 'REPLAY_MISMATCH'
  | 'UNKNOWN_ENGINE_VERSION'
  | 'UNKNOWN_CODEC'
  | 'GAME_NOT_FOUND';

export class PlayByPlayError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409 | 422 | 500,
    public readonly code: PlayByPlayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PlayByPlayError';
  }
}

/**
 * Deterministic recursive JSON serializer. Sorts object keys alphabetically, handles
 * typed arrays (Int16Array) as number arrays, and excludes undefined fields.
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return '[' + v.map(canonicalJson).join(',') + ']';
  }
  if (ArrayBuffer.isView(v)) {
    return '[' + Array.from(v as unknown as ArrayLike<number>).map((n) => JSON.stringify(n)).join(',') + ']';
  }
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort().filter((k) => obj[k] !== undefined);
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

export function serializeGameSimInput(input: GameSimInput): Buffer {
  return Buffer.from(canonicalJson(input), 'utf-8');
}

export function deserializeGameSimInput(raw: Buffer | Uint8Array, codec: string): GameSimInput {
  if (codec !== 'none') {
    throw new PlayByPlayError(400, 'UNKNOWN_CODEC', `Unsupported snapshot codec: ${codec}`);
  }
  let parsed: GameSimInput;
  try {
    const jsonStr = Buffer.from(raw).toString('utf-8');
    parsed = JSON.parse(jsonStr) as GameSimInput;
  } catch {
    throw new PlayByPlayError(409, 'REPLAY_MISMATCH', 'Corrupted snapshot payload: invalid JSON');
  }

  if (!parsed || !parsed.home?.players || !parsed.away?.players) {
    throw new PlayByPlayError(409, 'REPLAY_MISMATCH', 'Corrupted snapshot payload: missing team snapshots');
  }

  const restorePlayer = (p: any): PlayerSimView => {
    if (!p || !Array.isArray(p.attrs)) {
      throw new PlayByPlayError(409, 'REPLAY_MISMATCH', `Corrupted player attributes for player ${p?.playerId ?? 'unknown'}`);
    }
    return {
      ...p,
      attrs: new Int16Array(p.attrs),
    };
  };

  return {
    ...parsed,
    home: {
      ...parsed.home,
      players: parsed.home.players.map(restorePlayer),
    },
    away: {
      ...parsed.away,
      players: parsed.away.players.map(restorePlayer),
    },
  };
}

/**
 * Persist GameSimInput row into game_sim_input table at game commit time.
 * Executed in the same transaction as writeResult.
 */
export function saveSimInput(save: SaveHandle, input: GameSimInput): void {
  const snapshot = serializeGameSimInput(input);
  const commandLog = input.commandLog ?? [];
  save.db
    .insert(gameSimInput)
    .values({
      gameId: input.gameId,
      engineVersion: input.engineVersion,
      gameSeed: input.gameSeed,
      snapshot,
      snapshotCodec: 'none',
      environmentId: null,
      commandLog,
    })
    .onConflictDoUpdate({
      target: gameSimInput.gameId,
      set: {
        engineVersion: input.engineVersion,
        gameSeed: input.gameSeed,
        snapshot,
        snapshotCodec: 'none',
        environmentId: null,
        commandLog,
      },
    })
    .run();
}

export interface ReplayResult {
  gameId: string;
  periods: number;
  homeTeamId: string;
  awayTeamId: string;
  events: PlayEvent[];
}

/**
 * Verified replay: loads the saved game_sim_input row, verifies version and codec,
 * deterministically resimulates with sink: 'full', checks final scores, team box logs,
 * and player box logs against saved database records.
 * Throws PlayByPlayError if anything differs. GET writes nothing.
 */
export function verifyAndReplayGame(save: SaveHandle, gameId: string): ReplayResult {
  const g = save.db.select().from(game).where(eq(game.id, gameId)).get();
  if (!g) {
    throw new PlayByPlayError(404, 'GAME_NOT_FOUND', `Game ${gameId} not found`);
  }
  if (g.status !== 'FINAL') {
    throw new PlayByPlayError(404, 'PLAY_BY_PLAY_UNAVAILABLE', `Game ${gameId} has not been played yet`);
  }

  const row = save.db.select().from(gameSimInput).where(eq(gameSimInput.gameId, gameId)).get();
  if (!row) {
    throw new PlayByPlayError(404, 'PLAY_BY_PLAY_UNAVAILABLE', `Play-by-play is unavailable for game ${gameId}`);
  }

  if (row.engineVersion !== GAME_ENGINE_VERSION) {
    throw new PlayByPlayError(400, 'UNKNOWN_ENGINE_VERSION', `Unknown engine version: ${row.engineVersion} (expected ${GAME_ENGINE_VERSION})`);
  }

  if (row.snapshotCodec !== 'none') {
    throw new PlayByPlayError(400, 'UNKNOWN_CODEC', `Unknown snapshot codec: ${row.snapshotCodec} (expected 'none')`);
  }

  const input = deserializeGameSimInput(row.snapshot, row.snapshotCodec);
  if (row.commandLog && Array.isArray(row.commandLog) && row.commandLog.length > 0) {
    input.commandLog = row.commandLog;
  }
  let replayed: ReturnType<typeof simulateGame>;
  try {
    replayed = simulateGame(input, { sink: 'full', seed: row.gameSeed });
  } catch (err) {
    throw new PlayByPlayError(
      409,
      'REPLAY_MISMATCH',
      `Replay simulation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 1. Verify final scores and periods
  if (
    replayed.box.homeScore !== g.homeScore ||
    replayed.box.awayScore !== g.awayScore ||
    replayed.periods !== g.periods
  ) {
    throw new PlayByPlayError(
      409,
      'REPLAY_MISMATCH',
      `Replay score mismatch: regenerated ${replayed.box.homeScore}-${replayed.box.awayScore} (${replayed.periods}p) vs saved ${g.homeScore}-${g.awayScore} (${g.periods}p)`,
    );
  }

  // 2. Verify team game logs
  const savedTeamLogs = save.db.select().from(teamGameLog).where(eq(teamGameLog.gameId, gameId)).all();
  if (savedTeamLogs.length !== replayed.teamLogs.length) {
    throw new PlayByPlayError(
      409,
      'REPLAY_MISMATCH',
      `Replay team log count mismatch: regenerated ${replayed.teamLogs.length} vs saved ${savedTeamLogs.length}`,
    );
  }
  const savedTeamMap = new Map(savedTeamLogs.map((t) => [t.teamId, t]));
  for (const rt of replayed.teamLogs) {
    const st = savedTeamMap.get(rt.teamId);
    if (!st) {
      throw new PlayByPlayError(409, 'REPLAY_MISMATCH', `Missing saved team log for team ${rt.teamId}`);
    }
    if (
      rt.pts !== st.pts ||
      rt.fgm !== st.fgm ||
      rt.fga !== st.fga ||
      rt.fg3m !== st.fg3m ||
      rt.fg3a !== st.fg3a ||
      rt.ftm !== st.ftm ||
      rt.fta !== st.fta ||
      rt.orb !== st.orb ||
      rt.drb !== st.drb ||
      rt.ast !== st.ast ||
      rt.stl !== st.stl ||
      rt.blk !== st.blk ||
      rt.tov !== st.tov ||
      rt.pf !== st.pf ||
      rt.teamRebounds !== st.teamRebounds ||
      rt.possessions !== st.possessionsExact
    ) {
      throw new PlayByPlayError(409, 'REPLAY_MISMATCH', `Team box score mismatch for team ${rt.teamId}`);
    }
  }

  // 3. Verify player game logs
  const savedPlayerLogs = save.db.select().from(playerGameLog).where(eq(playerGameLog.gameId, gameId)).all();
  if (savedPlayerLogs.length !== replayed.playerLogs.length) {
    throw new PlayByPlayError(
      409,
      'REPLAY_MISMATCH',
      `Replay player log count mismatch: regenerated ${replayed.playerLogs.length} vs saved ${savedPlayerLogs.length}`,
    );
  }
  const savedPlayerMap = new Map(savedPlayerLogs.map((p) => [p.playerId, p]));
  for (const rp of replayed.playerLogs) {
    const sp = savedPlayerMap.get(rp.playerId);
    if (!sp) {
      throw new PlayByPlayError(409, 'REPLAY_MISMATCH', `Missing saved player log for player ${rp.playerId}`);
    }
    if (
      rp.pts !== sp.pts ||
      rp.fgm !== sp.fgm ||
      rp.fga !== sp.fga ||
      rp.fg3m !== sp.fg3m ||
      rp.fg3a !== sp.fg3a ||
      rp.ftm !== sp.ftm ||
      rp.fta !== sp.fta ||
      rp.orb !== sp.orb ||
      rp.drb !== sp.drb ||
      rp.ast !== sp.ast ||
      rp.stl !== sp.stl ||
      rp.blk !== sp.blk ||
      rp.tov !== sp.tov ||
      rp.pf !== sp.pf ||
      rp.plusMinus !== sp.plusMinus ||
      rp.courtTimeDs !== sp.secondsPlayedDs ||
      rp.started !== sp.started ||
      rp.fouledOut !== sp.fouledOut
    ) {
      throw new PlayByPlayError(409, 'REPLAY_MISMATCH', `Player box score mismatch for player ${rp.playerId}`);
    }
  }

  return {
    gameId,
    periods: replayed.periods,
    homeTeamId: g.homeTeamId,
    awayTeamId: g.awayTeamId,
    events: replayed.events ?? [],
  };
}
