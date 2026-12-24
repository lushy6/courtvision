import { buildLeagueCalendar, playInOpeningDate } from '@nba/cba';
import { awardSeriesMvp } from '../awards/seriesMvp.js';
import { conferenceMvpResult } from '../awards/conferenceMvp.js';
import { addDays, type IsoDate } from '@nba/core';
import { game, inboxMessage, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, asc, eq, notLike, sql } from 'drizzle-orm';
import type { PlayoffsDto, PlayoffSeriesDto, PlayoffTeamDto } from '../api/types.js';
import { standings } from './views.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Play-In tournament and playoffs. The bracket is a fixed set of slots; `progressPostseason` is
 * idempotent and runs before every postseason day: it updates series from final games, opens series
 * whose feeders are decided, and schedules each open series' next game. Series are created lazily so
 * seeds always come from real results.
 *
 *   PLAY_IN_7_8, PLAY_IN_9_10 (one game each) → PLAY_IN_FINAL (loser 7/8 vs winner 9/10)
 *   R1 slots: 1 = 1v8, 2 = 4v5, 3 = 3v6, 4 = 2v7  →  R2: 1 = R1(1,2), 2 = R1(3,4)  →  CONF_FINALS  →  FINALS
 */

export const CONFS = ['EAST', 'WEST'] as const;
export type Conf = (typeof CONFS)[number];
export type PlayoffRound = 'PLAY_IN_7_8' | 'PLAY_IN_9_10' | 'PLAY_IN_FINAL' | 'R1' | 'R2' | 'CONF_FINALS' | 'FINALS';
export type SeriesRow = typeof playoffSeries.$inferSelect;

export const ROUND_LABEL: Record<PlayoffRound, string> = {
  PLAY_IN_7_8: 'Play-In: 7 vs 8',
  PLAY_IN_9_10: 'Play-In: 9 vs 10',
  PLAY_IN_FINAL: 'Play-In: for the 8 seed',
  R1: 'First Round',
  R2: 'Conference Semifinals',
  CONF_FINALS: 'Conference Finals',
  FINALS: 'League Finals',
};

/** Every slot of the bracket, in display order, with the slots that feed it. */
export interface BracketSlot {
  round: PlayoffRound;
  conference: Conf | null;
  slot: number;
  feeders?: [string, string];
}

export const seriesId = (s: number, round: PlayoffRound, conf: Conf | null, slot = 1) => (conf ? `${s}-${round}-${conf[0]}${slot}` : `${s}-${round}`);

export function bracketSlots(s: number): (BracketSlot & { id: string })[] {
  const out: (BracketSlot & { id: string })[] = [];
  const add = (b: BracketSlot) => out.push({ ...b, id: seriesId(s, b.round, b.conference, b.slot) });
  for (const c of CONFS) {
    add({ round: 'PLAY_IN_7_8', conference: c, slot: 1 });
    add({ round: 'PLAY_IN_9_10', conference: c, slot: 1 });
    add({ round: 'PLAY_IN_FINAL', conference: c, slot: 1 });
    for (let k = 1; k <= 4; k++) add({ round: 'R1', conference: c, slot: k });
    for (let k = 1; k <= 2; k++) add({ round: 'R2', conference: c, slot: k, feeders: [seriesId(s, 'R1', c, 2 * k - 1), seriesId(s, 'R1', c, 2 * k)] });
    add({ round: 'CONF_FINALS', conference: c, slot: 1, feeders: [seriesId(s, 'R2', c, 1), seriesId(s, 'R2', c, 2)] });
  }
  add({ round: 'FINALS', conference: null, slot: 1, feeders: [seriesId(s, 'CONF_FINALS', 'EAST'), seriesId(s, 'CONF_FINALS', 'WEST')] });
  return out;
}

/** R1 pairings by seed, in slot order. */
export const R1_PAIRS: readonly [number, number][] = [[1, 8], [4, 5], [3, 6], [2, 7]];

/** 2-2-1-1-1: the higher seed hosts games 1, 2, 5 and 7. Single games are at the higher seed. */
export const highSeedHosts = (gameNumber: number, bestOf: number) => bestOf === 1 || [1, 2, 5, 7].includes(gameNumber);
export const winsNeeded = (bestOf: number) => Math.floor(bestOf / 2) + 1;
/** Days between games of a series (game 1 is on the series' start date). */
const GAP = 2;

export const isPlayIn = (round: string) => round.startsWith('PLAY_IN');
export const winnerSeed = (s: SeriesRow) => (s.winnerTeamId === s.highSeedTeamId ? s.highSeed : s.lowSeed);
export const loserOf = (s: SeriesRow) => (s.winnerTeamId === s.highSeedTeamId ? { teamId: s.lowSeedTeamId, seed: s.lowSeed } : { teamId: s.highSeedTeamId, seed: s.highSeed });

function currentSeason(save: SaveHandle): number {
  return save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!.season;
}

export function seasonSeries(save: SaveHandle, s = currentSeason(save)): Map<string, SeriesRow> {
  // League Cup knockout rows (CUP_*) share the table but are not part of the League postseason (P11-3).
  return new Map(save.db.select().from(playoffSeries).where(and(eq(playoffSeries.season, s), notLike(playoffSeries.round, 'CUP_%'))).all().map((r) => [r.id, r]));
}

export function championId(save: SaveHandle, s = currentSeason(save)): string | null {
  return save.db.select().from(playoffSeries).where(eq(playoffSeries.id, seriesId(s, 'FINALS', null))).get()?.winnerTeamId ?? null;
}

export function regularSeasonComplete(save: SaveHandle, s = currentSeason(save)): boolean {
  return save.db.select({ n: sql<number>`count(*)` }).from(game)
    .where(and(eq(game.season, s), eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'SCHEDULED'))).get()!.n === 0;
}

/** "BOS lead 3–1", "Series tied 2–2", "BOS win 4–2" from the series' final games (current, not cached). */
export function seriesState(save: SaveHandle, id: string): { high: number; low: number; series: SeriesRow } | null {
  const s = save.db.select().from(playoffSeries).where(eq(playoffSeries.id, id)).get();
  if (!s) return null;
  const finals = save.db.select().from(game).where(and(eq(game.seriesId, id), eq(game.status, 'FINAL'))).all();
  let high = 0;
  let low = 0;
  for (const g of finals) {
    const homeWon = g.homeScore! > g.awayScore!;
    if ((g.homeTeamId === s.highSeedTeamId) === homeWon) high++;
    else low++;
  }
  return { high, low, series: s };
}

/** One-line series status from a team's point of view, for recaps. */
export function seriesLine(save: SaveHandle, id: string, teamName: (id: string) => string): string | null {
  const st = seriesState(save, id);
  if (!st || st.series.bestOf === 1) return null;
  const need = winsNeeded(st.series.bestOf);
  const lead = st.high >= st.low ? st.series.highSeedTeamId : st.series.lowSeedTeamId;
  const a = Math.max(st.high, st.low);
  const b = Math.min(st.high, st.low);
  if (a >= need) return `${teamName(lead)} win the series ${a}–${b}.`;
  if (a === b) return `The series is tied ${a}–${b}.`;
  return `${teamName(lead)} lead the series ${a}–${b}.`;
}

/**
 * Bring the postseason up to date for `date` (the next day to be played): record series results,
 * open new series and schedule next games on or after `date`. No-op until the regular season is done.
 */
export function progressPostseason(save: SaveHandle, date: IsoDate): void {
  const s = currentSeason(save);
  if (!regularSeasonComplete(save, s)) return;
  const meta = save.db.select().from(saveMeta).get()!;
  const ctx = new Ctx(save, s, date, meta.userTeamId);
  save.sqlite.transaction(() => {
    // Opening a series can make another one openable (e.g. 7v8 + 9v10 → final), so loop to a fixed point.
    for (let i = 0; i < 8; i++) {
      ctx.recordResults();
      if (!ctx.openSeries()) break;
    }
    ctx.scheduleNextGames();
  })();
}

class Ctx {
  private teams: Map<string, { id: string; city: string; name: string; conference: string }>;
  private cal: ReturnType<typeof buildLeagueCalendar>;
  private standingsCache: ReturnType<typeof standings> | null = null;

  constructor(private save: SaveHandle, private s: number, private date: IsoDate, private userTeamId: string | null) {
    this.teams = new Map(save.db.select().from(team).all().map((t) => [t.id, t]));
    this.cal = buildLeagueCalendar(s);
  }

  private get standings() {
    return (this.standingsCache ??= standings(this.save));
  }
  private full = (id: string) => {
    const t = this.teams.get(id)!;
    return `${t.city} ${t.name}`;
  };
  private short = (id: string) => this.teams.get(id)!.name;

  private post(id: string, category: 'LEAGUE' | 'MEDIA', from: string, subject: string, body: string) {
    if (this.save.db.select({ id: inboxMessage.id }).from(inboxMessage).where(eq(inboxMessage.id, id)).get()) return;
    this.save.db.insert(inboxMessage).values({ id, date: this.date, category, from, subject, body, actions: [], read: false, resolved: false }).run();
  }

  private lastGameDate(...ids: string[]): IsoDate {
    let last = this.cal.keyDates.regularSeasonEnd as IsoDate;
    for (const id of ids) {
      const g = this.save.db.select({ d: game.date }).from(game).where(eq(game.seriesId, id)).orderBy(sql`${game.date} desc`).get();
      if (g && g.d > last) last = g.d as IsoDate;
    }
    return last;
  }

  /** Update win counts and winners from final games. Returns nothing; posts result messages. */
  recordResults() {
    for (const ser of seasonSeries(this.save, this.s).values()) {
      if (ser.winnerTeamId) continue;
      const st = seriesState(this.save, ser.id)!;
      const need = winsNeeded(ser.bestOf);
      const winner = st.high >= need ? ser.highSeedTeamId : st.low >= need ? ser.lowSeedTeamId : null;
      this.save.db.update(playoffSeries).set({ highWins: st.high, lowWins: st.low, winnerTeamId: winner }).where(eq(playoffSeries.id, ser.id)).run();
      if (winner) this.announce({ ...ser, highWins: st.high, lowWins: st.low, winnerTeamId: winner });
    }
  }

  private announce(ser: SeriesRow) {
    const round = ser.round as PlayoffRound;
    awardSeriesMvp(this.save, this.s, ser);
    const w = ser.winnerTeamId!;
    const l = loserOf(ser).teamId;
    const score = `${Math.max(ser.highWins, ser.lowWins)}–${Math.min(ser.highWins, ser.lowWins)}`;
    if (round === 'FINALS') {
      const year = this.s + 1;
      this.post(`champion-${this.s}`, 'LEAGUE', 'League office', `The ${this.full(w)} are the ${year} League champions`,
        `The ${this.full(w)} beat the ${this.full(l)} ${score} in the League Finals.${w === this.userTeamId ? '\nA championship for your front office and your coaching staff. Enjoy the parade.' : ''}`);
      return;
    }
    if (!this.userTeamId || (w !== this.userTeamId && l !== this.userTeamId)) return;
    const won = w === this.userTeamId;
    const opp = won ? l : w;
    const playIn = isPlayIn(round);
    const next =
      round === 'PLAY_IN_7_8' ? (won ? 'The team is in the playoffs as the 7 seed.' : 'One more chance: the team hosts the final play-in game for the 8 seed.')
      : round === 'PLAY_IN_9_10' ? (won ? 'The team stays alive and plays once more for the 8 seed.' : 'The season is over.')
      : round === 'PLAY_IN_FINAL' ? (won ? 'The team is in the playoffs as the 8 seed.' : 'The season is over.')
      : won ? `On to the ${ROUND_LABEL[round === 'R1' ? 'R2' : round === 'R2' ? 'CONF_FINALS' : 'FINALS']}.` : 'The season is over.';
    this.post(`series-${ser.id}`, 'MEDIA', 'Postseason desk',
      playIn ? `${won ? 'Win' : 'Loss'} in the play-in vs the ${this.short(opp)}` : `${won ? 'Series win' : 'Eliminated'}: ${won ? 'beat' : 'lost to'} the ${this.short(opp)} ${score}`,
      `${ROUND_LABEL[round]}: the ${this.full(w)} ${playIn ? 'beat' : 'won the series against'} the ${this.full(l)}${playIn ? '' : `, ${score}`}.\n${next}`);
  }

  /** Create every series whose participants are now known. Returns true if any was created. */
  openSeries(): boolean {
    const all = seasonSeries(this.save, this.s);
    const done = (id: string) => all.get(id)?.winnerTeamId != null;
    let created = false;
    const create = (round: PlayoffRound, conf: Conf | null, slot: number, a: { teamId: string; seed: number | null }, b: { teamId: string; seed: number | null }, start: IsoDate) => {
      const id = seriesId(this.s, round, conf, slot);
      if (all.has(id)) return;
      // Higher seed = lower seed number; in the Finals, the better regular-season record.
      const aFirst = round === 'FINALS' ? this.recordKey(a.teamId) <= this.recordKey(b.teamId) : (a.seed ?? 99) <= (b.seed ?? 99);
      const [hi, lo] = aFirst ? [a, b] : [b, a];
      const bestOf = isPlayIn(round) ? 1 : 7;
      const row: SeriesRow = {
        id, season: this.s, round, conference: conf, highSeedTeamId: hi.teamId, lowSeedTeamId: lo.teamId, highSeed: hi.seed, lowSeed: lo.seed,
        bestOf, format: bestOf === 1 ? 'SINGLE' : '2-2-1-1-1', gameIds: [], highWins: 0, lowWins: 0, winnerTeamId: null,
      };
      this.save.db.insert(playoffSeries).values(row).run();
      this.addGame(row, 1, start < this.date ? this.date : start);
      all.set(id, row);
      created = true;
    };
    const after = (...ids: string[]) => addDays(this.lastGameDate(...ids), GAP);
    // Play-In: seeds 7–10 from the final standings.
    if (!all.size) {
      const opening = playInOpeningDate(this.cal.keyDates.regularSeasonEnd);
      for (const c of this.standings.conferences) {
        const conf = c.name as Conf;
        const at = (seed: number) => ({ teamId: c.rows[seed - 1]!.teamId, seed });
        create('PLAY_IN_7_8', conf, 1, at(7), at(8), opening);
        create('PLAY_IN_9_10', conf, 1, at(9), at(10), opening);
      }
      this.postBracketSet();
    }
    for (const conf of CONFS) {
      const id = (r: PlayoffRound, k = 1) => seriesId(this.s, r, conf, k);
      const a = all.get(id('PLAY_IN_7_8'));
      const b = all.get(id('PLAY_IN_9_10'));
      if (a?.winnerTeamId && b?.winnerTeamId) create('PLAY_IN_FINAL', conf, 1, loserOf(a), { teamId: b.winnerTeamId, seed: winnerSeed(b) }, after(a.id, b.id));
      const f = all.get(id('PLAY_IN_FINAL'));
      if (a?.winnerTeamId && f?.winnerTeamId) {
        const rows = this.standings.conferences.find((c) => c.name === conf)!.rows;
        const bySeed = (n: number) => (n === 7 ? { teamId: a.winnerTeamId!, seed: 7 } : n === 8 ? { teamId: f.winnerTeamId!, seed: 8 } : { teamId: rows[n - 1]!.teamId, seed: n });
        const start = [this.cal.keyDates.playoffsStart as IsoDate, after(f.id)].sort().at(-1)!;
        R1_PAIRS.forEach(([x, y], i) => create('R1', conf, i + 1, bySeed(x), bySeed(y), start));
      }
    }
    for (const slot of bracketSlots(this.s)) {
      if (!slot.feeders || all.has(slot.id) || !slot.feeders.every(done)) continue;
      const [p, q] = slot.feeders.map((fid) => all.get(fid)!) as [SeriesRow, SeriesRow];
      create(slot.round, slot.conference, slot.slot, { teamId: p.winnerTeamId!, seed: winnerSeed(p) }, { teamId: q.winnerTeamId!, seed: winnerSeed(q) }, after(p.id, q.id));
    }
    return created;
  }

  /** Lower is better: by regular-season win %, then wins, then team id. */
  private recordKey(teamId: string): string {
    const r = this.standings.conferences.flatMap((c) => c.rows).find((x) => x.teamId === teamId)!;
    return `${(1 - r.pct).toFixed(4)}-${String(99 - r.wins).padStart(2, '0')}-${teamId}`;
  }

  private postBracketSet() {
    const lines: string[] = [];
    let mine = '';
    for (const c of this.standings.conferences) {
      const conf = c.name === 'EAST' ? 'East' : 'West';
      lines.push(`${conf}: ${c.rows.slice(0, 6).map((r) => `${r.seed}. ${r.name} (${r.wins}-${r.losses})`).join(', ')}.`);
      lines.push(`${conf} play-in: ${c.rows[6]!.name} vs ${c.rows[7]!.name}, ${c.rows[8]!.name} vs ${c.rows[9]!.name}.`);
      const you = c.rows.find((r) => r.teamId === this.userTeamId);
      if (you) {
        mine = you.seed <= 6 ? `Your team finished ${you.wins}-${you.losses}, ${ordinal(you.seed)} in the ${conf}: straight into the playoffs.`
          : you.seed <= 10 ? `Your team finished ${you.wins}-${you.losses}, ${ordinal(you.seed)} in the ${conf}: the play-in decides your season.`
          : `Your team finished ${you.wins}-${you.losses}, ${ordinal(you.seed)} in the ${conf}, and misses the postseason. The lottery awaits.`;
      }
    }
    this.post(`postseason-${this.s}`, 'LEAGUE', 'League office', 'Regular season complete: the postseason field is set', [mine, ...lines].filter(Boolean).join('\n'));
  }

  /** Each open series with no game on the calendar gets its next game, never before `date`. */
  scheduleNextGames() {
    for (const ser of seasonSeries(this.save, this.s).values()) {
      if (ser.winnerTeamId) continue;
      const pending = this.save.db.select({ id: game.id }).from(game).where(and(eq(game.seriesId, ser.id), eq(game.status, 'SCHEDULED'))).get();
      if (pending) continue;
      const n = ser.highWins + ser.lowWins + 1;
      const next = addDays(this.lastGameDate(ser.id), GAP);
      this.addGame(ser, n, next < this.date ? this.date : next);
    }
  }

  private addGame(ser: SeriesRow, n: number, date: IsoDate) {
    const highHome = highSeedHosts(n, ser.bestOf);
    const id = `${ser.id}-G${n}`;
    this.save.db.insert(game).values({
      id, season: this.s, seasonType: isPlayIn(ser.round) ? 'PLAY_IN' : 'PLAYOFFS', date,
      homeTeamId: highHome ? ser.highSeedTeamId : ser.lowSeedTeamId, awayTeamId: highHome ? ser.lowSeedTeamId : ser.highSeedTeamId,
      neutralSite: false, status: 'SCHEDULED', isPlayoffs: !isPlayIn(ser.round), seriesId: ser.id, gameNumberInSeries: n, isCupGame: false, userInvolved: false,
    }).run();
    this.save.db.update(playoffSeries).set({ gameIds: [...ser.gameIds, id] }).where(eq(playoffSeries.id, ser.id)).run();
    ser.gameIds = [...ser.gameIds, id];
  }
}

/** The whole bracket for the UI: real series where they exist, otherwise known feeders or a projection. */
export function playoffsView(save: SaveHandle): PlayoffsDto {
  const s = currentSeason(save);
  const userTeamId = savedMetaColumns(save).userTeamId;
  const teams = new Map(save.db.select().from(team).all().map((t) => [t.id, t]));
  const all = seasonSeries(save, s);
  const done = regularSeasonComplete(save, s);
  const champ = championId(save, s);
  const table = standings(save);
  const confRows = (conf: Conf) => table.conferences.find((c) => c.name === conf)?.rows ?? [];
  const side = (teamId: string, seed: number | null, wins: number): PlayoffTeamDto => {
    const t = teams.get(teamId)!;
    return { teamId, city: t.city, name: t.name, seed, wins };
  };
  const proj = (conf: Conf, seed: number) => {
    const r = confRows(conf)[seed - 1];
    return r ? side(r.teamId, seed, 0) : null;
  };
  const winnerOf = (id: string) => {
    const x = all.get(id);
    return x?.winnerTeamId ? side(x.winnerTeamId, winnerSeed(x), 0) : null;
  };

  const series: PlayoffSeriesDto[] = bracketSlots(s).map((b) => {
    const base = { id: b.id, round: b.round, roundLabel: ROUND_LABEL[b.round], conference: b.conference, slot: b.slot, bestOf: isPlayIn(b.round) ? 1 : 7 };
    const real = all.get(b.id);
    if (real) {
      const games = save.db.select().from(game).where(eq(game.seriesId, b.id)).orderBy(asc(game.gameNumberInSeries)).all();
      const hi = teams.get(real.highSeedTeamId)!.name;
      const lo = teams.get(real.lowSeedTeamId)!.name;
      const next = games.find((g) => g.status === 'SCHEDULED');
      const a = Math.max(real.highWins, real.lowWins);
      const z = Math.min(real.highWins, real.lowWins);
      const leader = real.highWins >= real.lowWins ? hi : lo;
      const mvp = real.round === 'CONF_FINALS' && real.winnerTeamId ? conferenceMvpResult(save,real.id) : undefined;
      const summary = real.winnerTeamId
        ? real.bestOf === 1 ? `${teams.get(real.winnerTeamId)!.name} win` : `${teams.get(real.winnerTeamId)!.name} win ${a}–${z}`
        : a === 0 ? `${real.bestOf === 1 ? 'Tip-off' : 'Game 1'} · ${next?.date ?? ''}` : a === z ? `Tied ${a}–${z} · Game ${a + z + 1} ${next?.date ?? ''}` : `${leader} lead ${a}–${z}`;
      return {
        ...base, bestOf: real.bestOf, started: true,
        high: side(real.highSeedTeamId, real.highSeed, real.highWins), low: side(real.lowSeedTeamId, real.lowSeed, real.lowWins),
        winnerTeamId: real.winnerTeamId, summary: summary.trim(),
        ...(mvp ? {mvp} : real.round === 'CONF_FINALS' && real.winnerTeamId ? {mvpUnavailable:'Conference MVP unavailable: complete recorded series selection evidence is missing.'} : {}),
        games: games.map((g) => ({ id: g.id, number: g.gameNumberInSeries ?? 0, date: g.date, status: g.status, homeTeamId: g.homeTeamId, awayTeamId: g.awayTeamId, homeScore: g.homeScore, awayScore: g.awayScore })),
      };
    }
    // Placeholder: projection from standings for the play-in and R1, feeder winners after that.
    let high: PlayoffTeamDto | null = null;
    let low: PlayoffTeamDto | null = null;
    const c = b.conference;
    if (c && b.round === 'PLAY_IN_7_8') [high, low] = [proj(c, 7), proj(c, 8)];
    else if (c && b.round === 'PLAY_IN_9_10') [high, low] = [proj(c, 9), proj(c, 10)];
    else if (c && b.round === 'R1') {
      const [x, y] = R1_PAIRS[b.slot - 1]!;
      const playInWinner = (round: PlayoffRound, seed: number) => {
        const w = winnerOf(seriesId(s, round, c));
        return w && { ...w, seed };
      };
      const bySeed = (seed: number) => (seed === 7 ? playInWinner('PLAY_IN_7_8', 7) : seed === 8 ? playInWinner('PLAY_IN_FINAL', 8) : proj(c, seed));
      [high, low] = [bySeed(x), bySeed(y)];
    } else if (b.feeders) [high, low] = [winnerOf(b.feeders[0]), winnerOf(b.feeders[1])];
    return { ...base, started: false, high, low, winnerTeamId: null, summary: high && low ? 'Not started' : 'To be decided', games: [] };
  });

  const stage: PlayoffsDto['stage'] = champ ? 'COMPLETE' : !done ? 'REGULAR_SEASON'
    : [...all.values()].some((x) => !isPlayIn(x.round)) ? 'PLAYOFFS' : 'PLAY_IN';
  return { season: s, stage, projected: !done, championId: champ, userTeamId, series };
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;
