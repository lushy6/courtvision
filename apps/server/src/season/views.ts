import { game, inboxMessage, person, playerGameLog, playoffSeries, saveMeta, season, team, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { deadlineReminders } from './deadlineReminders.js';
import type {
  BoxPlayerDto,
  GameDto,
  InboxMessageDto,
  PlayerSeasonStatsDto,
  StandingRowDto,
  StandingsDto,
  TeamScheduleDto,
} from '../api/types.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { buildLeagueCalendar, playInOpeningDate } from '@nba/cba';
import { boxScoreAdjustmentNote } from '../coaching/adjustments/notes.js';
import { readRealGameBox } from './realResults.js';

/** Season-loop read models: standings, schedules, box scores, inbox, player season stats. */

function currentSeason(save: SaveHandle): { season: number; date: string } {
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
  return { season: s.season, date: savedMetaColumns(save).currentDate };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function standings(save: SaveHandle): StandingsDto {
  const { season: s, date } = currentSeason(save);
  const teams = save.db.select().from(team).all();
  const byId = new Map(teams.map((t) => [t.id, t]));
  const finals = save.db.select().from(game)
    .where(and(eq(game.season, s), eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON')))
    .orderBy(asc(game.date), asc(game.id)).all();

  type Acc = { w: number; l: number; hw: number; hl: number; aw: number; al: number; cw: number; cl: number; dw: number; dl: number; pf: number; pa: number; results: ('W' | 'L')[] };
  const acc = new Map<string, Acc>(teams.map((t) => [t.id, { w: 0, l: 0, hw: 0, hl: 0, aw: 0, al: 0, cw: 0, cl: 0, dw: 0, dl: 0, pf: 0, pa: 0, results: [] }]));
  for (const g of finals) {
    const h = byId.get(g.homeTeamId)!;
    const a = byId.get(g.awayTeamId)!;
    const homeWon = g.homeScore! > g.awayScore!;
    for (const [t, other, won, isHome, pf, pa] of [
      [h, a, homeWon, true, g.homeScore!, g.awayScore!],
      [a, h, !homeWon, false, g.awayScore!, g.homeScore!],
    ] as const) {
      const x = acc.get(t.id)!;
      x[won ? 'w' : 'l']++;
      if (isHome) x[won ? 'hw' : 'hl']++;
      else x[won ? 'aw' : 'al']++;
      if (t.conference === other.conference) x[won ? 'cw' : 'cl']++;
      if (t.division === other.division) x[won ? 'dw' : 'dl']++;
      x.pf += pf;
      x.pa += pa;
      x.results.push(won ? 'W' : 'L');
    }
  }

  const ratings = new Map(save.db.select().from(teamSeasonStats)
    .where(and(eq(teamSeasonStats.season, s), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'))).all()
    .map((r) => [r.teamId, r]));
  const rating = (v: number | null | undefined) => (v == null ? null : r1(v));

  const conferences = [...new Set(teams.map((t) => t.conference))].sort().map((name) => {
    const rows: StandingRowDto[] = teams.filter((t) => t.conference === name).map((t) => {
      const x = acc.get(t.id)!;
      const gp = x.w + x.l;
      const last = x.results.slice(-10);
      const lastResult = x.results.at(-1);
      let streak = 0;
      for (let i = x.results.length - 1; i >= 0 && x.results[i] === lastResult; i--) streak++;
      return {
        teamId: t.id, city: t.city, name: t.name, conference: t.conference, division: t.division,
        wins: x.w, losses: x.l, pct: gp ? x.w / gp : 0, gb: 0,
        home: `${x.hw}-${x.hl}`, away: `${x.aw}-${x.al}`, conf: `${x.cw}-${x.cl}`, div: `${x.dw}-${x.dl}`,
        last10: `${last.filter((r) => r === 'W').length}-${last.filter((r) => r === 'L').length}`,
        streak: lastResult ? `${lastResult}${streak}` : '',
        ppg: gp ? r1(x.pf / gp) : 0, oppg: gp ? r1(x.pa / gp) : 0, diff: gp ? r1((x.pf - x.pa) / gp) : 0,
        ortg: rating(ratings.get(t.id)?.ortg), drtg: rating(ratings.get(t.id)?.drtg),
        netRtg: rating(ratings.get(t.id)?.netRtg), pace: rating(ratings.get(t.id)?.pace), seed: 0,
      };
    });
    // Win pct, then conference record, then point differential (simplified League tiebreak).
    const confPct = (r: StandingRowDto) => {
      const [w, l] = r.conf.split('-').map(Number) as [number, number];
      return w + l ? w / (w + l) : 0;
    };
    rows.sort((a, b) => b.pct - a.pct || b.wins - a.wins || confPct(b) - confPct(a) || b.diff - a.diff || a.teamId.localeCompare(b.teamId));
    const lead = rows[0]!;
    rows.forEach((r, i) => {
      r.seed = i + 1;
      r.gb = ((lead.wins - r.wins) + (r.losses - lead.losses)) / 2;
    });
    return { name, rows };
  });
  return { season: s, date, conferences };
}

export function teamSchedule(save: SaveHandle, teamId: string): TeamScheduleDto | undefined {
  if (!save.db.select().from(team).where(eq(team.id, teamId)).get()) return undefined;
  const { season: s } = currentSeason(save);
  const games = save.db.select().from(game)
    .where(and(eq(game.season, s), or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId))))
    .orderBy(asc(game.date)).all();
  let w = 0;
  let l = 0;
  for (const g of games) {
    if (g.status !== 'FINAL' || g.seasonType !== 'REGULAR_SEASON') continue;
    const won = (g.homeTeamId === teamId) === g.homeScore! > g.awayScore!;
    if (won) w++;
    else l++;
  }
  const { regularSeasonEnd, playoffsStart, finalsEnd } = buildLeagueCalendar(s).keyDates;
  const finals = save.db.select({ gameIds: playoffSeries.gameIds }).from(playoffSeries)
    .where(and(eq(playoffSeries.season, s), eq(playoffSeries.round, 'FINALS'))).get();
  const finalsGames = finals?.gameIds.length
    ? save.db.select({ id: game.id, date: game.date, number: game.gameNumberInSeries }).from(game)
      .where(inArray(game.id, finals.gameIds)).orderBy(asc(game.gameNumberInSeries)).all()
      .flatMap((g) => g.number === null ? [] : [{ ...g, number: g.number }])
    : [];
  const finalsStart = finalsGames.find((g) => g.number === 1)?.date;
  return {
    teamId,
    record: `${w}-${l}`,
    playInStart: playInOpeningDate(regularSeasonEnd),
    playoffsStart,
    postseasonEnd: finalsEnd,
    finalsGames,
    ...(finalsStart ? { finalsStart } : {}),
    games: games.map((g) => ({ id: g.id, date: g.date, homeTeamId: g.homeTeamId, awayTeamId: g.awayTeamId, status: g.status, isCupGame: g.isCupGame,
      postseason: g.seasonType === 'PLAY_IN' || g.seasonType === 'PLAYOFFS' ? g.seasonType : null,
      homeScore: g.homeScore, awayScore: g.awayScore, periods: g.periods })),
  };
}

/** Upcoming and recent games across the league around the current date. */
export function leagueDay(save: SaveHandle, date: string) {
  return save.db.select().from(game).where(eq(game.date, date)).orderBy(asc(game.id)).all();
}

export function gameBox(save: SaveHandle, id: string): GameDto | undefined {
  const g = save.db.select().from(game).where(eq(game.id, id)).get();
  if (!g) return undefined;
  const published = g.engineVersion === 'REAL_RESULTS_V1' ? readRealGameBox(save, id) : undefined;
  const teams = new Map(save.db.select().from(team).where(inArray(team.id, [g.homeTeamId, g.awayTeamId])).all().map((t) => [t.id, t]));
  const logs = save.db.select({ l: playerGameLog, p: person }).from(playerGameLog)
    .innerJoin(person, eq(person.id, playerGameLog.playerId))
    .where(eq(playerGameLog.gameId, id)).all();
  const side = (teamId: string, score: number | null, line: number[], officialPlayers?: readonly BoxPlayerDto[]) => {
    const t = teams.get(teamId)!;
    const players: BoxPlayerDto[] = officialPlayers ? officialPlayers.map(player => ({ ...player, profileAvailable: false })) : logs.filter((x) => x.l.teamId === teamId).map(({ l, p }) => ({
      playerId: l.playerId, name: `${p.firstName} ${p.lastName}`.trim(), started: l.started, minutes: l.secondsPlayedDs / 600,
      pts: l.pts, fgm: l.fgm, fga: l.fga, fg3m: l.fg3m, fg3a: l.fg3a, ftm: l.ftm, fta: l.fta, orb: l.orb, drb: l.drb,
      ast: l.ast, stl: l.stl, blk: l.blk, tov: l.tov, pf: l.pf, plusMinus: l.plusMinus, dnp: l.dnpReason,
    })).sort((a, b) => Number(b.started) - Number(a.started) || b.minutes - a.minutes);
    // COACH-ADAPT: the in-season adjustments this team's plan carried that day (regular season and postseason).
    const coachNote = g.status === 'FINAL' ? boxScoreAdjustmentNote(save, g.season, teamId, g.date) : null;
    return { teamId, city: t.city, name: t.name, score, lineScore: line, players, ...(coachNote ? { coachNote } : {}) };
  };
  return {
    id: g.id, date: g.date, status: g.status, periods: g.periods, ...(g.isCupGame && !g.neutralSite ? { cupHomeCourt: true } : {}),
    ...(published ? { sourceUrl: published.url, sourceNote: published.boxScore ? 'Official League final score, line score and player box score.' : 'Official League final score and line score.' }
      : g.engineVersion === 'REAL_RESULTS_V1' ? { sourceNote: 'Real League final score imported from Basketball-Reference.' } : {}),
    home: side(g.homeTeamId, g.homeScore, g.lineScore?.home ?? [], published?.boxScore?.home),
    away: side(g.awayTeamId, g.awayScore, g.lineScore?.away ?? [], published?.boxScore?.away),
  };
}

export function inbox(save: SaveHandle, limit = 100): InboxMessageDto[] {
  const rows = save.db.select().from(inboxMessage).orderBy(sql`CASE WHEN ${inboxMessage.resolved} = 0 AND ${inboxMessage.id} LIKE 'deadline:%' THEN 0 ELSE 1 END`, desc(inboxMessage.date), desc(inboxMessage.id)).limit(limit).all();
  const currentDate = savedMetaColumns(save).currentDate;
  const dueIds = rows.some(m => !m.resolved && m.actions.some(a => a.kind === 'DEADLINE_REMINDER'))
    ? new Set(deadlineReminders(save, currentDate).map(d => d.id)) : new Set<string>();
  return rows.map((m) => {
    const reminder = m.actions.find(a => a.kind === 'DEADLINE_REMINDER')?.payload as { playerId?: string; deadline?: string; kind?: string; dismissed?: boolean } | undefined;
    return {
    id: m.id, date: m.date, category: m.category, from: m.from,
    subject: m.id.startsWith('rookie-scale-projection-') ? m.subject.replace('projected GAME rookie scale', 'projected rookie scale') : m.subject,
    body: m.body.replace(/\bFictional-future GAME projection\b/g, 'In-game projection')
      .replace(/\bFictional-future GAME scale\b/g, 'In-game rookie scale')
      .replace('Fictional history chosen by user:', 'Simulation outcome chosen by user:'),
    read: m.read,
    gameId: (m.actions.find((a) => a.kind === 'OPEN_GAME')?.payload as { gameId?: string } | undefined)?.gameId ?? null,
    ...(m.actions.some(a => a.kind === 'OPEN_COACHING') ? { coachingHref: '/coaching' as const } : {}),
    ...((h => typeof h === 'string' && /^\/teams\/[A-Z]{2,4}#hardship$/.test(h) ? { rosterHref: h } : {})((m.actions.find(a => a.kind === 'OPEN_ROSTER')?.payload as { href?: unknown } | undefined)?.href)),
    ...(reminder?.playerId && reminder.deadline ? { deadlineReminder: { href: `/players/${encodeURIComponent(reminder.playerId)}#contract`, deadline: reminder.deadline, kind: reminder.kind ?? 'CONTRACT', resolved: m.resolved || !dueIds.has(m.id), dismissed: reminder.dismissed === true, expired: !m.resolved && reminder.deadline < currentDate } } : {}),
  }; });
}

export function markRead(save: SaveHandle, id: string): boolean {
  return save.db.update(inboxMessage).set({ read: true }).where(eq(inboxMessage.id, id)).run().changes > 0;
}
/** Bulk inbox read: every unread message dated on or before the save date, one statement. Returns rows changed. */
export function markAllRead(save: SaveHandle): number {
  return save.sqlite.prepare("UPDATE inbox_message SET read=1 WHERE read=0 AND date <= (SELECT m.current_date FROM save_meta m LIMIT 1)").run().changes;
}

/** Season averages for many players at once (one grouped query). */
export function seasonStats(save: SaveHandle, playerIds?: readonly string[]): Map<string, PlayerSeasonStatsDto> {
  const { season: s } = currentSeason(save);
  const L = playerGameLog;
  const rows = save.db.select({
    id: L.playerId,
    gp: sql<number>`sum(case when ${L.secondsPlayedDs} > 0 then 1 else 0 end)`,
    gs: sql<number>`sum(case when ${L.started} then 1 else 0 end)`,
    sec: sql<number>`sum(${L.secondsPlayedDs})`,
    pts: sql<number>`sum(${L.pts})`, reb: sql<number>`sum(${L.orb} + ${L.drb})`, ast: sql<number>`sum(${L.ast})`,
    stl: sql<number>`sum(${L.stl})`, blk: sql<number>`sum(${L.blk})`, tov: sql<number>`sum(${L.tov})`,
    fgm: sql<number>`sum(${L.fgm})`, fga: sql<number>`sum(${L.fga})`, fg3m: sql<number>`sum(${L.fg3m})`, fg3a: sql<number>`sum(${L.fg3a})`,
    ftm: sql<number>`sum(${L.ftm})`, fta: sql<number>`sum(${L.fta})`,
  }).from(L).innerJoin(game, eq(game.id, L.gameId))
    .where(and(eq(L.season, s), eq(game.seasonType, 'REGULAR_SEASON'), playerIds ? inArray(L.playerId, [...playerIds]) : undefined))
    .groupBy(L.playerId).all();
  const out = new Map<string, PlayerSeasonStatsDto>();
  for (const r of rows) {
    if (!r.gp) continue;
    const pct = (m: number, a: number) => (a ? m / a : null);
    const tsa = r.fga + 0.44 * r.fta;
    out.set(r.id, {
      season: s, gp: r.gp, gs: r.gs, mpg: r1(r.sec / 600 / r.gp), ppg: r1(r.pts / r.gp), rpg: r1(r.reb / r.gp), apg: r1(r.ast / r.gp),
      spg: r1(r.stl / r.gp), bpg: r1(r.blk / r.gp), topg: r1(r.tov / r.gp),
      fgPct: pct(r.fgm, r.fga), fg3Pct: pct(r.fg3m, r.fg3a), ftPct: pct(r.ftm, r.fta), tsPct: tsa ? r.pts / (2 * tsa) : null,
    });
  }
  return out;
}

export function recentGames(save: SaveHandle, playerId: string, limit = 10) {
  const rows = save.db.select({ l: playerGameLog, g: game }).from(playerGameLog)
    .innerJoin(game, eq(game.id, playerGameLog.gameId))
    .where(and(eq(playerGameLog.playerId, playerId), sql`${playerGameLog.secondsPlayedDs} > 0`))
    .orderBy(desc(game.date)).limit(limit).all();
  return rows.map(({ l, g }) => {
    const us = l.isHome ? g.homeScore! : g.awayScore!;
    const them = l.isHome ? g.awayScore! : g.homeScore!;
    return { gameId: g.id, date: g.date, opponentId: l.opponentId, isHome: l.isHome, result: `${us > them ? 'W' : 'L'} ${us}–${them}`, minutes: r1(l.secondsPlayedDs / 600), pts: l.pts, reb: l.orb + l.drb, ast: l.ast };
  });
}


