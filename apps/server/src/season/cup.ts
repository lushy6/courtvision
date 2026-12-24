import { addDays, deriveSeed, Rng, type IsoDate } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { game, inboxMessage, playerGameLog, playoffSeries, saveMeta, team, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { and, between, eq, inArray, isNull, like, ne, notLike } from 'drizzle-orm';
import { savedSettingsIfAny } from '../save/settingsMemo.js';

/**
 * P11-3 Emirates League Cup on the official schedule.
 *
 * The published schedule carries the 60 group-stage games (6 intraconference groups of 5, 4 games each) and
 * 80 games per team. Once every group game is final, this module ranks the groups (tiebreakers exclude
 * overtime), sends 6 group winners + 1 wild card per conference to single-game quarterfinals, and schedules
 * games #81/#82 for everyone else: the 22 eliminated teams play two conference opponents, quarterfinal losers
 * play each other, semifinalists play the semifinal. Quarterfinals and semifinals count in the standings; the
 * Championship Game (season type CUP_FINAL, neutral site) does not. Saves whose schedule was already filled to
 * 82 (P11-5 interim) or that have no Cup group games skip the knockout.
 */

export const CUP_PRIZE_PER_PLAYER = 514_971;
type Conf = 'EAST' | 'WEST';

export interface CupGroupRow {
  teamId: string;
  wins: number;
  losses: number;
  /**
   * Regulation-only (overtime excluded) point differential and points scored in group games. Null when a
   * group game lacks the evidence (an imported score-only final): a final with periods === 4 counts its final
   * score; an overtime final counts as a regulation tie (differential 0) but its regulation points are unknown.
   */
  pointDiff: number | null;
  points: number | null;
  rank: number;
}
export interface CupGroup { id: string; conference: Conf; rows: CupGroupRow[] }

const isGroupGame = (g: Pick<typeof game.$inferSelect, 'isCupGame' | 'seasonType' | 'seriesId'>) => g.isCupGame && g.seasonType === 'REGULAR_SEASON' && g.seriesId === null;
type G = typeof game.$inferSelect;
/** Regulation points per side, or null where the saved game does not record them. */
function regulation(g: G): { h: number | null; a: number | null; diff: number | null } {
  const ls = g.lineScore;
  if (ls && ls.home.length >= 4 && ls.away.length >= 4) {
    const h = ls.home.slice(0, 4).reduce((x, y) => x + y, 0); const a = ls.away.slice(0, 4).reduce((x, y) => x + y, 0);
    return { h, a, diff: h - a };
  }
  if (g.periods === 4 && g.homeScore !== null && g.awayScore !== null) return { h: g.homeScore, a: g.awayScore, diff: g.homeScore - g.awayScore };
  if (g.periods !== null && g.periods > 4) return { h: null, a: null, diff: 0 };
  return { h: null, a: null, diff: null };
}
const add = (x: number | null, y: number | null) => (x === null || y === null ? null : x + y);
/** Compare on a scoring criterion only when every row in the comparison has it recorded. */
const byScore = (key: 'pointDiff' | 'points', rows: readonly CupGroupRow[]) => {
  const ok = rows.every((r) => r[key] !== null);
  return (a: CupGroupRow, b: CupGroupRow) => (ok ? b[key]! - a[key]! : 0);
};

/** Groups are the connected components of the group-stage games. */
export function cupGroups(save: SaveHandle, season: number): CupGroup[] {
  const games = save.db.select().from(game).where(and(eq(game.season, season), eq(game.isCupGame, true))).all().filter(isGroupGame);
  if (!games.length) return [];
  const parent = new Map<string, string>();
  const find = (x: string): string => { const p = parent.get(x) ?? x; if (p === x) return x; const r = find(p); parent.set(x, r); return r; };
  for (const g of games) { parent.set(find(g.homeTeamId), find(g.awayTeamId)); }
  const conf = new Map(save.db.select({ id: team.id, c: team.conference }).from(team).all().map((t) => [t.id, t.c as Conf]));
  const members = new Map<string, string[]>();
  for (const id of new Set(games.flatMap((g) => [g.homeTeamId, g.awayTeamId]))) members.set(find(id), [...(members.get(find(id)) ?? []), id]);
  const seed = save.db.select({ s: saveMeta.saveSeed }).from(saveMeta).get()?.s ?? 0;
  const prior = new Map(save.db.select().from(teamSeasonStats).where(and(eq(teamSeasonStats.season, season - 1), eq(teamSeasonStats.seasonType, 'REGULAR_SEASON'))).all()
    .map((r) => [r.teamId, r.gp ? r.w / r.gp : null]));
  const groups = [...members.values()].map((ids) => ids.sort())
    .sort((a, b) => (conf.get(a[0]!) ?? '').localeCompare(conf.get(b[0]!) ?? '') || a[0]!.localeCompare(b[0]!));
  const letters: Record<string, number> = {};
  return groups.map((ids) => {
    const c = conf.get(ids[0]!) ?? 'EAST';
    letters[c] = (letters[c] ?? 0) + 1;
    const mine = games.filter((g) => ids.includes(g.homeTeamId) && g.status === 'FINAL');
    const rows = new Map(ids.map((id): [string, CupGroupRow] => [id, { teamId: id, wins: 0, losses: 0, pointDiff: 0, points: 0, rank: 0 }]));
    for (const g of mine) {
      const reg = regulation(g);
      const home = rows.get(g.homeTeamId)!; const away = rows.get(g.awayTeamId)!;
      const homeWon = (g.homeScore ?? 0) > (g.awayScore ?? 0);
      (homeWon ? home : away).wins++; (homeWon ? away : home).losses++;
      home.pointDiff = add(home.pointDiff, reg.diff); away.pointDiff = add(away.pointDiff, reg.diff === null ? null : -reg.diff);
      home.points = add(home.points, reg.h); away.points = add(away.points, reg.a);
    }
    const ranked = rankGroup([...rows.values()], mine, prior, deriveSeed(seed, 'cup-draw', season));
    ranked.forEach((r, i) => { r.rank = i + 1; });
    return { id: `${c[0]}${String.fromCharCode(64 + letters[c]!)}`, conference: c, rows: ranked };
  });
}

/** League Cup tiebreakers: record, head-to-head among the tied, regulation point differential, regulation points, prior-season record, seeded draw. */
export function rankGroup(rows: CupGroupRow[], games: (typeof game.$inferSelect)[], prior: Map<string, number | null>, drawSeed: number): CupGroupRow[] {
  const draw = new Map<string, number>();
  const rng = new Rng(drawSeed);
  for (const r of [...rows].sort((a, b) => a.teamId.localeCompare(b.teamId))) draw.set(r.teamId, rng.nextFloat());
  const h2h = (tied: CupGroupRow[]) => {
    const ids = new Set(tied.map((t) => t.teamId));
    const w = new Map<string, number>();
    for (const g of games) if (ids.has(g.homeTeamId) && ids.has(g.awayTeamId)) {
      const winner = (g.homeScore ?? 0) > (g.awayScore ?? 0) ? g.homeTeamId : g.awayTeamId;
      w.set(winner, (w.get(winner) ?? 0) + 1);
    }
    return w;
  };
  const byRecord = [...rows].sort((a, b) => b.wins - a.wins);
  const out: CupGroupRow[] = [];
  for (let i = 0; i < byRecord.length;) {
    let j = i; while (j < byRecord.length && byRecord[j]!.wins === byRecord[i]!.wins) j++;
    const tied = byRecord.slice(i, j);
    const w = h2h(tied);
    const diff = byScore('pointDiff', tied); const pts = byScore('points', tied);
    tied.sort((a, b) => (w.get(b.teamId) ?? 0) - (w.get(a.teamId) ?? 0) || diff(a, b) || pts(a, b)
      || (prior.get(b.teamId) ?? -1) - (prior.get(a.teamId) ?? -1) || draw.get(a.teamId)! - draw.get(b.teamId)!);
    out.push(...tied);
    i = j;
  }
  return out;
}

const cupId = (s: number, round: 'CUP_QF' | 'CUP_SF' | 'CUP_FINAL', conf: Conf | null, slot = 1) => (conf ? `${s}-${round}-${conf[0]}${slot}` : `${s}-${round}`);

class Cup {
  private readonly cal;
  constructor(private readonly save: SaveHandle, private readonly s: number, private readonly date: IsoDate) { this.cal = buildLeagueCalendar(s).keyDates; }

  private busy(teamId: string, d: IsoDate) {
    return this.save.db.select({ id: game.id }).from(game).where(and(eq(game.date, d), inArray(game.homeTeamId, [teamId]))).get()
      ?? this.save.db.select({ id: game.id }).from(game).where(and(eq(game.date, d), inArray(game.awayTeamId, [teamId]))).get();
  }
  /** Earliest date on/after `target` (and today) when neither team plays. */
  private free(teams: string[], target: IsoDate): IsoDate {
    let d = target < this.date ? this.date : target;
    for (let i = 0; i < 60; i++, d = addDays(d, 1)) if (teams.every((t) => !this.busy(t, d))) return d;
    throw new Error(`No free date for ${teams.join('/')} from ${target}`);
  }
  /** True when league games are already scheduled between the semifinals and the calendar final (published schedule). */
  private leagueGamesBeforeFinal(): boolean {
    const start = this.cal.cupKnockoutStart as IsoDate;
    return !!this.save.db.select({ id: game.id }).from(game).where(and(eq(game.season, this.s), eq(game.isCupGame, false),
      between(game.date, addDays(start, 4), this.cal.cupFinal as IsoDate), notLike(game.id, `${this.s}-CUP-X-%`))).get();
  }
  private n = 0;
  private addGame(id: string, home: string, away: string, target: IsoDate, extra: Partial<typeof game.$inferInsert> = {}) {
    if (this.save.db.select({ id: game.id }).from(game).where(eq(game.id, id)).get()) return;
    this.save.db.insert(game).values({ id, season: this.s, seasonType: 'REGULAR_SEASON', date: this.free([home, away], target), homeTeamId: home, awayTeamId: away,
      neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: false, ...extra }).run();
  }
  private series(round: 'CUP_QF' | 'CUP_SF' | 'CUP_FINAL', conf: Conf | null, slot: number, hi: { id: string; seed: number | null }, lo: { id: string; seed: number | null }, target: IsoDate) {
    const id = cupId(this.s, round, conf, slot);
    if (this.save.db.select({ id: playoffSeries.id }).from(playoffSeries).where(eq(playoffSeries.id, id)).get()) return;
    const gid = `${id}-G1`;
    this.save.db.insert(playoffSeries).values({ id, season: this.s, round, conference: conf, highSeedTeamId: hi.id, lowSeedTeamId: lo.id, highSeed: hi.seed, lowSeed: lo.seed,
      bestOf: 1, format: 'SINGLE', gameIds: [gid], highWins: 0, lowWins: 0, winnerTeamId: null }).run();
    this.addGame(gid, hi.id, lo.id, target, { isCupGame: true, seriesId: id, gameNumberInSeries: 1,
      ...(round === 'CUP_QF' ? {} : { neutralSite: true }), ...(round === 'CUP_FINAL' ? { seasonType: 'CUP_FINAL' as const } : {}) });
  }
  private post(id: string, subject: string, body: string) {
    if (this.save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, id)).get()) return;
    this.save.db.insert(inboxMessage).values({ id, date: this.date, category: 'LEAGUE', from: 'League Cup', subject, body, actions: [], read: false, resolved: false }).run();
  }
  private settle() {
    for (const ser of this.save.db.select().from(playoffSeries).where(and(eq(playoffSeries.season, this.s), like(playoffSeries.round, 'CUP_%'))).all()) {
      if (ser.winnerTeamId) continue;
      const g = this.save.db.select().from(game).where(eq(game.id, ser.gameIds[0]!)).get();
      if (g?.status !== 'FINAL') continue;
      const winner = (g.homeScore ?? 0) > (g.awayScore ?? 0) ? g.homeTeamId : g.awayTeamId;
      const hiWon = winner === ser.highSeedTeamId;
      this.save.db.update(playoffSeries).set({ winnerTeamId: winner, highWins: hiWon ? 1 : 0, lowWins: hiWon ? 0 : 1 }).where(eq(playoffSeries.id, ser.id)).run();
    }
    return new Map(this.save.db.select().from(playoffSeries).where(and(eq(playoffSeries.season, this.s), like(playoffSeries.round, 'CUP_%'))).all().map((r) => [r.id, r]));
  }

  progress(): void {
    // Cheap gate for the per-day hook: only saves created with the official schedule's pending knockout.
    const settings = (savedSettingsIfAny(this.save) ?? {}) as { scheduleSource?: { season?: number; cupKnockout?: string } };
    if (settings.scheduleSource?.cupKnockout !== 'PENDING' || settings.scheduleSource.season !== this.s) return;
    // Group stage still being played: one cheap row probe instead of loading the season (GATE-8 hook budget).
    if (this.save.db.select({ id: game.id }).from(game).where(and(eq(game.season, this.s), eq(game.isCupGame, true), isNull(game.seriesId), ne(game.status, 'FINAL'))).get()) return;
    // Per-day hook: read only the columns the gates need, never the large box/sim JSON.
    // GATE-8: the gates need four counts, not the season's rows (one aggregate instead of ~1,230 materialized rows a day).
    const gate = this.save.sqlite.prepare(`SELECT
        COALESCE(SUM(is_cup_game=1 AND season_type='REGULAR_SEASON' AND series_id IS NULL),0) AS grp,
        COALESCE(SUM(is_cup_game=1 AND season_type='REGULAR_SEASON' AND series_id IS NULL AND status<>'FINAL'),0) AS open,
        COALESCE(SUM(season_type='REGULAR_SEASON'),0) AS regular,
        COALESCE(SUM(substr(series_id,1,?)=?),0) AS started
      FROM game WHERE season=?`).get(`${this.s}-CUP_`.length, `${this.s}-CUP_`, this.s) as { grp: number; open: number; regular: number; started: number };
    if (gate.grp !== 60) return;
    const started = gate.started > 0;
    if (!started && gate.regular !== 1200) return; // filled (P11-5 interim) or non-standard schedule: no knockout
    if (gate.open > 0) return;
    // Season rows only for the final's seeding (records), read once and only when needed.
    let rows: { seasonType: string; status: string; homeTeamId: string; awayTeamId: string; homeScore: number | null; awayScore: number | null }[] | undefined;
    const allRows = () => (rows ??= this.save.db.select({ seasonType: game.seasonType, status: game.status, homeTeamId: game.homeTeamId, awayTeamId: game.awayTeamId,
      homeScore: game.homeScore, awayScore: game.awayScore }).from(game).where(eq(game.season, this.s)).all());
    const groups = cupGroups(this.save, this.s);
    if (groups.length !== 6) return;
    const ser = this.settle();
    const qfStart = this.cal.cupKnockoutStart as IsoDate;
    // A generated schedule reserves the whole window: quarterfinals on its first two nights, semifinals (and the
    // quarterfinal losers' game) on the fourth, the final two nights later. The published schedule resumes league
    // games after four nights, so there all quarterfinals open the window, semifinals are the third night and the
    // final the fourth; waiting for a later night both finalists are free can push it past Christmas.
    const tight = this.leagueGamesBeforeFinal();
    const sfDate = addDays(qfStart, tight ? 2 : 3);
    if (!started) {
      for (const c of ['EAST', 'WEST'] as const) {
        const gs = groups.filter((g) => g.conference === c);
        const firsts = gs.map((g) => g.rows[0]!); const seconds = gs.map((g) => g.rows[1]!);
        const winners = firsts.sort((a, b) => b.wins - a.wins || byScore('pointDiff', firsts)(a, b) || byScore('points', firsts)(a, b) || a.teamId.localeCompare(b.teamId));
        const wild = seconds.sort((a, b) => b.wins - a.wins || byScore('pointDiff', seconds)(a, b) || byScore('points', seconds)(a, b) || a.teamId.localeCompare(b.teamId))[0]!;
        const seeds = [...winners, wild];
        const day = c === 'EAST' || tight ? qfStart : addDays(qfStart, 1);
        this.series('CUP_QF', c, 1, { id: seeds[0]!.teamId, seed: 1 }, { id: seeds[3]!.teamId, seed: 4 }, day);
        this.series('CUP_QF', c, 2, { id: seeds[1]!.teamId, seed: 2 }, { id: seeds[2]!.teamId, seed: 3 }, day);
        // Eliminated teams: a seeded cycle, each hosts one and visits one (games #81 and #82).
        const out = gs.flatMap((g) => g.rows.map((r) => r.teamId)).filter((t) => !seeds.some((x) => x.teamId === t)).sort();
        const rng = new Rng(deriveSeed(this.save.db.select({ s: saveMeta.saveSeed }).from(saveMeta).get()!.s, 'cup-backfill', this.s, c));
        for (let i = out.length - 1; i > 0; i--) { const j = rng.nextInt(0, i); [out[i], out[j]] = [out[j]!, out[i]!]; }
        out.forEach((t, i) => this.addGame(`${this.s}-CUP-X-${c[0]}${i + 1}`, t, out[(i + 1) % out.length]!, i % 2 === 0 ? qfStart : addDays(qfStart, 2)));
        this.post(`${this.s}-cup-qf-${c}`, `League Cup knockout: ${c === 'EAST' ? 'East' : 'West'} quarterfinals set`,
          `Group winners ${winners.map((w) => w.teamId).join(', ')} and wild card ${wild.teamId} advance. Tiebreakers exclude overtime.`);
      }
      return;
    }
    // Semifinals + quarterfinal-loser games once both quarterfinals of a conference are final.
    for (const c of ['EAST', 'WEST'] as const) {
      const q1 = ser.get(cupId(this.s, 'CUP_QF', c, 1)); const q2 = ser.get(cupId(this.s, 'CUP_QF', c, 2));
      if (!q1?.winnerTeamId || !q2?.winnerTeamId) continue;
      const w1 = q1.winnerTeamId; const w2 = q2.winnerTeamId;
      const l1 = w1 === q1.highSeedTeamId ? q1.lowSeedTeamId : q1.highSeedTeamId;
      const l2 = w2 === q2.highSeedTeamId ? q2.lowSeedTeamId : q2.highSeedTeamId;
      const seedOf = (id: string) => (id === q1.highSeedTeamId ? 1 : id === q2.highSeedTeamId ? 2 : id === q2.lowSeedTeamId ? 3 : 4);
      const [hi, lo] = seedOf(w1) < seedOf(w2) ? [w1, w2] : [w2, w1];
      this.series('CUP_SF', c, 1, { id: hi, seed: seedOf(hi) }, { id: lo, seed: seedOf(lo) }, sfDate);
      // The loser who visited in the quarterfinal hosts, so home games stay as even as possible.
      const host = l1 === q1.lowSeedTeamId ? l1 : l2;
      this.addGame(`${this.s}-CUP-X-${c[0]}L`, host, host === l1 ? l2 : l1, sfDate);
    }
    const e = ser.get(cupId(this.s, 'CUP_SF', 'EAST', 1)); const w = ser.get(cupId(this.s, 'CUP_SF', 'WEST', 1));
    if (e?.winnerTeamId && w?.winnerTeamId) {
      const rec = (id: string) => allRows().filter((g) => g.status === 'FINAL' && g.seasonType === 'REGULAR_SEASON' && (g.homeTeamId === id || g.awayTeamId === id)
        && ((g.homeTeamId === id) === ((g.homeScore ?? 0) > (g.awayScore ?? 0)))).length;
      const [hi, lo] = rec(e.winnerTeamId) >= rec(w.winnerTeamId) ? [e.winnerTeamId, w.winnerTeamId] : [w.winnerTeamId, e.winnerTeamId];
      this.series('CUP_FINAL', null, 1, { id: hi, seed: null }, { id: lo, seed: null }, addDays(sfDate, tight ? 1 : 2));
    }
    const fin = ser.get(cupId(this.s, 'CUP_FINAL', null));
    if (fin?.winnerTeamId) {
      const loser = fin.winnerTeamId === fin.highSeedTeamId ? fin.lowSeedTeamId : fin.highSeedTeamId;
      const mvp = this.save.db.select().from(playerGameLog).where(and(eq(playerGameLog.gameId, fin.gameIds[0]!), eq(playerGameLog.teamId, fin.winnerTeamId))).all()
        .filter(p => p.secondsPlayedDs > 0 && p.gameScore !== null).sort((a, b) => (b.gameScore ?? 0) - (a.gameScore ?? 0) || b.pts - a.pts || a.playerId.localeCompare(b.playerId))[0];
      const meta = this.save.db.select().from(saveMeta).get()!;
      const st = (meta.settings ?? {}) as Record<string, unknown>;
      const championPlayerIds = this.save.db.select({ id: playerGameLog.playerId }).from(playerGameLog).where(and(eq(playerGameLog.gameId, fin.gameIds[0]!), eq(playerGameLog.teamId, fin.winnerTeamId))).all().map(p => p.id).sort();
      const history = { ...((st.cupHistory as Record<string, unknown>) ?? {}), [this.s]: { winnerTeamId: fin.winnerTeamId, runnerUpTeamId: loser, mvpPlayerId: mvp?.playerId ?? null, championPlayerIds, prizePerPlayer: CUP_PRIZE_PER_PLAYER } };
      if (!(st.cupHistory as Record<string, unknown> | undefined)?.[this.s]) {
        const source = { ...((st.scheduleSource as Record<string, unknown>) ?? {}), cupKnockout: 'DONE' };
        this.save.db.update(saveMeta).set({ settings: { ...st, cupHistory: history, scheduleSource: source } }).run();
        this.post(`${this.s}-cup-champion`, `${fin.winnerTeamId} win the League Cup`,
          `The ${fin.winnerTeamId} beat the ${loser} in the Championship Game. Cup MVP: ${mvp?.playerId ?? 'unavailable'}. Each winning player receives a cap-exempt $${CUP_PRIZE_PER_PLAYER.toLocaleString('en-US')} prize. The final does not count in the standings.`);
      }
    }
  }
}

const FINAL_SLACK_DAYS = 70;

/** Idempotent; call at the start of each simulated day. */
export function progressCup(save: SaveHandle, season: number, date: IsoDate): void {
  // GATE-8: the knockout only seeds after the group stage and settles by the final; outside that window
  // there is nothing to do, so skip the settings/game probes. The slack covers a final pushed late: free() may
  // move it up to 60 days when both finalists keep playing.
  const k = buildLeagueCalendar(season).keyDates;
  if (date < k.cupGroupEnd || date > addDays(k.cupFinal, FINAL_SLACK_DAYS)) return;
  new Cup(save, season, date).progress();
}
