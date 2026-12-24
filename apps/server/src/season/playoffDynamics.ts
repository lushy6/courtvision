import { game, playerGameLog, playoffSeries, saveMeta, teamGameLog, type SaveHandle } from '@nba/schema';
import type { TeamSnapshot } from '@nba/engine';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { loadRotation } from '../save/gamePlan.js';
import { loadDelegation } from '../coaching/delegation.js';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';

/**
 * P11-4a: playoff basketball, applied to the game snapshot (the engine and regular season are untouched).
 *
 * Coaches shorten the bench in the postseason: an 8-man rotation, 7 when a team faces elimination (or in a
 * single-game play-in). The cut players stay dressed with no planned minutes, so the engine still uses them
 * for injuries and foul trouble. Their minutes go to the kept players in proportion to their planned share,
 * capped: starters at 40 (43 in elimination games), bench at 30. Pace drops ~3%. A team whose coach saved a
 * manual rotation keeps it (only the pace change applies). Pure and deterministic: the transformed snapshot
 * is what `writeResult` stores, so seeded replay and save/restore see the same input.
 */
export const PLAYOFF_RULES = {
  rotationSize: 8,
  eliminationRotationSize: 7,
  starterCap: 40,
  eliminationStarterCap: 43,
  benchCap: 30,
  tempoFactor: 0.97,
  minTempo: 0.85,
} as const;

export interface PlayoffContext {
  seriesId?: string;
  gameId?: string;
  round: string;
  gameNumber: number;
  /** Either team is one loss from elimination (includes Game 7 and single-game play-ins). */
  elimination: boolean;
}

export function playoffContext(save: SaveHandle, g: { id: string; isPlayoffs: boolean; seriesId: string | null; seasonType?: string }): PlayoffContext | null {
  // Play-in games are stored with isPlayoffs=false but get the playoff treatment too.
  if ((!g.isPlayoffs && g.seasonType !== 'PLAY_IN') || !g.seriesId) return null;
  const s = save.db.select().from(playoffSeries).where(eq(playoffSeries.id, g.seriesId)).get();
  if (!s || s.round.startsWith('CUP_')) return null;
  const need = Math.ceil(s.bestOf / 2);
  return {
    seriesId: s.id,
    gameId: g.id,
    round: s.round,
    gameNumber: s.highWins + s.lowWins + 1,
    elimination: s.bestOf === 1 || s.highWins === need - 1 || s.lowWins === need - 1,
  };
}

/**
 * P11-4c "playoff unplayable": a bench player who is a severe one-way liability ranks as if he had 40% fewer
 * planned minutes when the rotation is trimmed. Non-shooting perimeter players (catch-and-shoot under 40 and a
 * three-point tendency under 0.20, no PF/C listing) kill spacing; extreme perimeter defensive liabilities
 * (perimeter contest under 35 and lateral quickness under 40) get hunted. Starters are never trimmed.
 */
export const UNPLAYABLE = { catchShoot3: 40, threeTendency: 0.2, perimeterContest: 35, lateralQuickness: 40, penalty: 0.6 } as const;
const attr = (p: TeamSnapshot['players'][number], key: (typeof ATTRIBUTE_KEYS)[number]) => p.attrs[ATTRIBUTE_KEYS.indexOf(key)] ?? 50;
export function playoffLiability(p: TeamSnapshot['players'][number]): 'NON_SHOOTER' | 'DEFENSIVE_LIABILITY' | null {
  const big = p.positions.some((pos) => pos === 'PF' || pos === 'C');
  if (!big && attr(p, 'catchShoot3') < UNPLAYABLE.catchShoot3 && p.threePointTendency < UNPLAYABLE.threeTendency) return 'NON_SHOOTER';
  if (attr(p, 'perimeterContest') < UNPLAYABLE.perimeterContest && attr(p, 'lateralQuickness') < UNPLAYABLE.lateralQuickness) return 'DEFENSIVE_LIABILITY';
  return null;
}

export function playoffRotation(rotation: TeamSnapshot['rotation'], ctx: PlayoffContext, players: TeamSnapshot['players'] = []): TeamSnapshot['rotation'] {
  const liable = new Set(players.filter((p) => playoffLiability(p) !== null).map((p) => p.playerId));
  const rank = (p: TeamSnapshot['rotation']['players'][number]) => p.targetMinutes * (!p.starter && liable.has(p.playerId) ? UNPLAYABLE.penalty : 1);
  const size = ctx.elimination ? PLAYOFF_RULES.eliminationRotationSize : PLAYOFF_RULES.rotationSize;
  const ranked = [...rotation.players].filter((p) => p.targetMinutes > 0)
    .sort((a, b) => Number(b.starter) - Number(a.starter) || rank(b) - rank(a) || a.playerId.localeCompare(b.playerId));
  if (ranked.length <= size) return rotation;
  const kept = new Map(ranked.slice(0, size).map((p) => [p.playerId, p.targetMinutes]));
  let freed = ranked.slice(size).reduce((sum, p) => sum + p.targetMinutes, 0);
  const starterCap = ctx.elimination ? PLAYOFF_RULES.eliminationStarterCap : PLAYOFF_RULES.starterCap;
  const cap = (id: string) => (rotation.players.find((p) => p.playerId === id)!.starter ? starterCap : PLAYOFF_RULES.benchCap);
  // Water-fill: proportional to planned minutes, never above a cap; stop when nothing can take more.
  for (let pass = 0; pass < 10 && freed > 1e-9; pass++) {
    const room = [...kept].filter(([id, m]) => m < cap(id));
    const weight = room.reduce((sum, [, m]) => sum + m, 0);
    if (!room.length || weight <= 0) break;
    let given = 0;
    for (const [id, m] of room) {
      const add = Math.min(cap(id) - m, (freed * m) / weight);
      kept.set(id, m + add);
      given += add;
    }
    freed -= given;
  }
  return {
    players: rotation.players.map((p) => ({ ...p, targetMinutes: kept.get(p.playerId) ?? 0 })),
  };
}

/**
 * P11-4b series memory: what the opponent did in this series' completed games (box scores only, read-only).
 */
export interface SeriesMemory {
  games: number;
  /** Opponent 3PA / FGA across the series. */
  oppThreeRate: number;
  oppTopScorerId: string | null;
  oppTopScorerPpg: number;
}

export const SERIES_RULES = { threeRateSwitch: 0.42, starPpgBlitz: 30 } as const;

export function seriesMemory(save: SaveHandle, seriesId: string, teamId: string, beforeGameId: string): SeriesMemory {
  const s = save.db.select().from(playoffSeries).where(eq(playoffSeries.id, seriesId)).get();
  const prior = (s?.gameIds ?? []).slice(0, Math.max(0, (s?.gameIds ?? []).indexOf(beforeGameId)));
  const done = prior.length
    ? save.db.select({ id: game.id }).from(game).where(and(inArray(game.id, prior), eq(game.status, 'FINAL'))).all().map((r) => r.id)
    : [];
  if (!done.length) return { games: 0, oppThreeRate: 0, oppTopScorerId: null, oppTopScorerPpg: 0 };
  const teamRows = save.db.select().from(teamGameLog).where(and(inArray(teamGameLog.gameId, done), ne(teamGameLog.teamId, teamId))).all();
  const fga = teamRows.reduce((n, r) => n + r.fga, 0);
  const fg3a = teamRows.reduce((n, r) => n + r.fg3a, 0);
  const pts = new Map<string, number>();
  for (const r of save.db.select({ id: playerGameLog.playerId, pts: playerGameLog.pts }).from(playerGameLog)
    .where(and(inArray(playerGameLog.gameId, done), ne(playerGameLog.teamId, teamId))).all()) pts.set(r.id, (pts.get(r.id) ?? 0) + r.pts);
  const [topId, topPts] = [...pts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [null, 0];
  return { games: done.length, oppThreeRate: fga ? fg3a / fga : 0, oppTopScorerId: topId, oppTopScorerPpg: topPts / done.length };
}

/**
 * CPU staff adjustments: hunt the weakest perimeter defender when no hunt is set; after Game 1, blitz a star
 * who is averaging 30+ in the series, otherwise switch out of drop when the opponent lives behind the arc.
 * Against that three-point volume the help also stays home, unless the staff already runs its own help rule.
 */
export function seriesAdjustedTactics(tactics: TeamSnapshot['tactics'], memory: SeriesMemory): TeamSnapshot['tactics'] {
  const out = { ...tactics };
  if (!out.pnrHuntPolicy || out.pnrHuntPolicy === 'NONE') out.pnrHuntPolicy = 'WEAKEST_PERIMETER_DEFENDER';
  if (memory.games > 0) {
    if (memory.oppTopScorerPpg >= SERIES_RULES.starPpgBlitz) out.pnrCoverageScheme = 'BLITZ_AND_RECOVER';
    else if (memory.oppThreeRate >= SERIES_RULES.threeRateSwitch && (out.pnrCoverageScheme ?? 'DROP') === 'DROP') out.pnrCoverageScheme = 'SWITCH_ALL';
    if (memory.oppThreeRate >= SERIES_RULES.threeRateSwitch && (out.helpPolicy ?? 'STANDARD') === 'STANDARD') out.helpPolicy = 'STAY_HOME';
  }
  return out;
}

export function applyPlayoffDynamics(save: SaveHandle, snapshot: TeamSnapshot, ctx: PlayoffContext | null): TeamSnapshot {
  if (!ctx) return snapshot;
  const control = loadDelegation(save, snapshot.id);
  const guarded = control.mode === 'SEMI_COLLABORATIVE' && (control.startingFive.length > 0 || Object.keys(control.minimumMinutes).length > 0);
  const manual = guarded || (control.mode === 'NO_COACH_CONTROL' && loadRotation(save, snapshot.id) !== null);
  let tactics = { ...snapshot.tactics, tempo: Math.max(PLAYOFF_RULES.minTempo, snapshot.tactics.tempo * PLAYOFF_RULES.tempoFactor) };
  // Series adjustments require explicit delegation for the managed franchise.
  const userTeamId = save.db.select({ u: saveMeta.userTeamId }).from(saveMeta).get()?.u ?? null;
  if ((snapshot.id !== userTeamId || control.mode !== 'NO_COACH_CONTROL') && ctx.seriesId && ctx.gameId) tactics = seriesAdjustedTactics(tactics, seriesMemory(save, ctx.seriesId, snapshot.id, ctx.gameId));
  if (control.mode === 'SEMI_COLLABORATIVE') {
    for (const key of control.tacticLocks) {
      // The chosen scheme is already resolved into snapshot modifiers; it is not an engine slider.
      if (key === 'offensiveScheme') continue;
      const engineKey = key === 'shotProfile' ? 'threePointBias' : key;
      Object.assign(tactics, { [engineKey]: snapshot.tactics[engineKey] });
    }
  }
  return { ...snapshot, rotation: manual ? snapshot.rotation : playoffRotation(snapshot.rotation, ctx, snapshot.players), tactics };
}
