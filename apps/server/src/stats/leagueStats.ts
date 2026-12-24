import { person, player, playerSeasonAdvanced, playerSeasonStats, rosterSlot, season as seasonTable, type SaveHandle } from '@nba/schema';
import type { Position } from '@nba/schema/enums';
import { and, desc, eq } from 'drizzle-orm';

/**
 * P10-7 league-wide player stats (read only). Totals come from `player_season_stats` and advanced
 * metrics from `player_season_advanced`, both kept current by the season stats writer.
 *
 * A player who changed teams gets one combined row: totals summed; rate metrics (TS%, eFG%, USG%,
 * ORtg, DRtg, OBPM, DBPM, BPM, WS/48) minutes-weighted; WS and VORP summed. Per-game and per-36
 * views are derived in the client from totals. Qualified = games ≥ 70% of the most games any team
 * has played (GAME convention, League leaderboards use a similar share).
 */
export const LEAGUE_STATS_SEASON_TYPES = ['REGULAR_SEASON', 'PLAYOFFS'] as const;
export type LeagueStatsSeasonType = (typeof LEAGUE_STATS_SEASON_TYPES)[number];
export const QUALIFIED_SHARE = 0.7;

const COUNTING = ['pts', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'orb', 'drb', 'ast', 'stl', 'blk', 'tov', 'pf'] as const;
type Counting = (typeof COUNTING)[number];
const RATES = ['tsPct', 'efgPct', 'usgPct', 'ortg', 'drtg', 'obpm', 'dbpm', 'bpm', 'ws48'] as const;
type Rate = (typeof RATES)[number];

export interface LeagueStatsRowDto extends Record<Exclude<Counting, 'orb' | 'drb' | 'pf'>, number>, Record<Rate, number | null> {
  playerId: string; name: string; position: Position | null;
  /** Current roster team when he played for it this season, else the team he logged most minutes for. */
  teamId: string; teams: string[];
  gp: number; gs: number | null; minutes: number; plusMinus: number | null;
  orb: number | null; drb: number | null; pf: number | null; rebounds?: number;
  profileAvailable?: boolean;
  /** Official League media identity, independent of a linked save player. */
  photoId?: string;
  ws: number | null; vorp: number | null;
  /** On/off net rating per 100 possessions (on − off); null without both samples. */
  onOff: number | null;
  qualified: boolean;
}
export interface LeagueStatsDto { season: number; seasonType: LeagueStatsSeasonType; qualifiedMinGames: number; rows: LeagueStatsRowDto[];
  advancedEstimated?: boolean;
  importedSource?: { provider: string; url: string; license: string; retrievedOn: string; licenseLabel?: string;
    estimates?: { provider: string; url: string; license: string } };
}

const net = (pf: number, pa: number, poss: number) => (poss > 0 ? ((pf - pa) / poss) * 100 : null);

export function leagueStatsView(save: SaveHandle, seasonType: LeagueStatsSeasonType = 'REGULAR_SEASON', requestedSeason?: number): LeagueStatsDto {
  const latestSeason = save.db.select().from(seasonTable).orderBy(desc(seasonTable.season)).get()?.season ?? 0;
  const s = requestedSeason ?? latestSeason;
  const totals = save.db.select().from(playerSeasonStats)
    .where(and(eq(playerSeasonStats.season, s), eq(playerSeasonStats.seasonType, seasonType))).all();
  const adv = new Map(save.db.select().from(playerSeasonAdvanced)
    .where(and(eq(playerSeasonAdvanced.season, s), eq(playerSeasonAdvanced.seasonType, seasonType))).all()
    .map((a) => [`${a.playerId}:${a.teamId}`, a]));
  const people = new Map(save.db.select({ id: person.id, f: person.firstName, l: person.lastName, pos: player.positions })
    .from(person).innerJoin(player, eq(player.personId, person.id)).all().map((p) => [p.id, p]));

  const current = new Map(save.db.select({ id: rosterSlot.playerId, t: rosterSlot.teamId }).from(rosterSlot).all().map((r) => [r.id, r.t]));
  const byPlayer = new Map<string, typeof totals>();
  for (const t of totals) (byPlayer.get(t.playerId) ?? byPlayer.set(t.playerId, []).get(t.playerId)!).push(t);

  const rows: LeagueStatsRowDto[] = [];
  for (const [pid, parts] of byPlayer) {
    parts.sort((a, b) => b.secondsDs - a.secondsDs || a.teamId.localeCompare(b.teamId));
    const sum = (f: (r: (typeof parts)[number]) => number) => parts.reduce((t, r) => t + f(r), 0);
    const secs = sum((r) => r.secondsDs);
    const counting = Object.fromEntries(COUNTING.map((k) => [k, sum((r) => r[k])])) as Record<Counting, number>;
    const advs = parts.map((r) => ({ w: r.secondsDs, a: adv.get(`${pid}:${r.teamId}`) }));
    const weighted = (k: Rate) => {
      const have = advs.filter((x) => x.a && x.a[k] != null && x.w > 0);
      const w = have.reduce((t, x) => t + x.w, 0);
      return w > 0 ? have.reduce((t, x) => t + (x.a![k] as number) * x.w, 0) / w : null;
    };
    const summed = (k: 'ws' | 'vorp') => (advs.some((x) => x.a?.[k] != null) ? advs.reduce((t, x) => t + (x.a?.[k] ?? 0), 0) : null);
    const o = (k: string) => sum((r) => r.onOff?.[k] ?? 0);
    const on = net(o('onPtsFor'), o('onPtsAgainst'), o('onPoss')), off = net(o('offPtsFor'), o('offPtsAgainst'), o('offPoss'));
    const who = people.get(pid);
    rows.push({
      playerId: pid, name: who ? `${who.f} ${who.l}`.trim() : pid, position: (who?.pos[0] as Position | undefined) ?? null,
      teamId: s === latestSeason && parts.some((r) => r.teamId === current.get(pid)) ? current.get(pid)! : parts[0]!.teamId, teams: parts.map((r) => r.teamId),
      gp: sum((r) => r.gp), gs: sum((r) => r.gs), minutes: secs / 600, plusMinus: sum((r) => r.plusMinus), ...counting,
      ...(Object.fromEntries(RATES.map((k) => [k, weighted(k)])) as Record<Rate, number | null>),
      ws: summed('ws'), vorp: summed('vorp'),
      onOff: on !== null && off !== null ? on - off : null,
      qualified: false,
    });
  }
  // Most games any team has played: a team's games = the max GP among its players' rows.
  const teamGames = new Map<string, number>();
  for (const t of totals) teamGames.set(t.teamId, Math.max(teamGames.get(t.teamId) ?? 0, t.gp));
  const qualifiedMinGames = Math.ceil(Math.max(0, ...teamGames.values()) * QUALIFIED_SHARE);
  for (const r of rows) r.qualified = r.gp > 0 && r.gp >= qualifiedMinGames;
  rows.sort((a, b) => b.pts - a.pts || a.playerId.localeCompare(b.playerId));
  return { season: s, seasonType, qualifiedMinGames, rows };
}
