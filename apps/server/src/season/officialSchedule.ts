import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { addDays, Rng, type IsoDate } from '@nba/core';
import type { ScheduledGame, ScheduleTeam } from './schedule.js';

/**
 * P11-5: the League's published regular season, imported by `npm run schedule -w @nba/league-import`.
 *
 * The published file carries 80 games per team (40 home). The last two per team depend on the League Cup
 * knockout round and are set by the league in December; until P11-3 models the knockout, they are filled
 * here deterministically: one extra home and one extra away game per team, on the first two league-wide
 * empty nights inside the Cup knockout window. The result must validate to 82 games / 41 home per team,
 * one game per team per day, all inside the regular season, or the caller falls back to the generated
 * schedule. The fill is labelled in `settings.scheduleSource.filled`.
 */

export interface OfficialScheduleGame { date: string; homeTeamId: string; awayTeamId: string; cup: boolean; arena: string }
export interface OfficialScheduleFile {
  version: 1;
  season: number;
  source: { provider: string; urls: string[]; retrievedAt: string };
  gamesSha256: string;
  games: OfficialScheduleGame[];
}

export interface ScheduleSourceSetting {
  kind: 'OFFICIAL';
  season: number;
  gamesSha256: string;
  provider: string;
  retrievedAt: string;
  /** Games added by the interim Cup-window fill (not in the published file). */
  filled?: number;
}

export interface OfficialSeasonOptions {
  season: number;
  start: IsoDate;
  end: IsoDate;
  cupKnockoutStart: IsoDate;
  cupFinal: IsoDate;
  seed: number;
  /** P11-3: leave the two knockout-dependent games per team unscheduled; the Cup schedules them in December. */
  cupKnockout?: boolean;
}

export const sha256Games = (games: readonly OfficialScheduleGame[]) => createHash('sha256').update(JSON.stringify(games)).digest('hex');

/** Reads and checksums a schedule file; undefined when absent, malformed or tampered. */
export function readOfficialSchedule(path: string): OfficialScheduleFile | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const f = JSON.parse(readFileSync(path, 'utf8')) as OfficialScheduleFile;
    if (f?.version !== 1 || !Array.isArray(f.games) || sha256Games(f.games) !== f.gamesSha256) return undefined;
    return f;
  } catch {
    return undefined;
  }
}

export function scheduleSourceOf(f: OfficialScheduleFile): ScheduleSourceSetting {
  return { kind: 'OFFICIAL', season: f.season, gamesSha256: f.gamesSha256, provider: f.source.provider, retrievedAt: f.source.retrievedAt };
}

const PER_TEAM = 82;
const HOME = 41;

/** Published games + interim fill → the full 1,230-game season, or throws with the first violation. */
export function buildOfficialSeason(file: OfficialScheduleFile, teams: readonly ScheduleTeam[], opts: OfficialSeasonOptions): { games: ScheduledGame[]; filled: number; cupKnockout?: boolean } {
  if (file.season !== opts.season) throw new Error(`Schedule is for ${file.season}, save season is ${opts.season}`);
  const ids = new Set(teams.map((t) => t.id));
  const busy = new Map<string, Set<string>>(); // date -> teams playing
  const total = new Map<string, number>();
  const home = new Map<string, number>();
  const rows: { date: string; homeTeamId: string; awayTeamId: string; cup: boolean }[] = [];
  const place = (date: string, h: string, a: string, cup: boolean) => {
    if (!ids.has(h) || !ids.has(a) || h === a) throw new Error(`Invalid teams ${a} @ ${h} on ${date}`);
    if (date < opts.start || date > opts.end) throw new Error(`${a} @ ${h} on ${date} is outside the regular season`);
    const day = busy.get(date) ?? new Set<string>();
    if (day.has(h) || day.has(a)) throw new Error(`${day.has(h) ? h : a} plays twice on ${date}`);
    day.add(h).add(a);
    busy.set(date, day);
    total.set(h, (total.get(h) ?? 0) + 1);
    total.set(a, (total.get(a) ?? 0) + 1);
    home.set(h, (home.get(h) ?? 0) + 1);
    rows.push({ date, homeTeamId: h, awayTeamId: a, cup });
  };
  for (const g of file.games) place(g.date, g.homeTeamId, g.awayTeamId, g.cup === true);

  // Interim fill: every short team must be missing exactly one home and one away game.
  const short = [...ids].filter((t) => (total.get(t) ?? 0) < PER_TEAM).sort();
  for (const t of short) {
    const needHome = HOME - (home.get(t) ?? 0);
    const needAway = PER_TEAM - HOME - ((total.get(t) ?? 0) - (home.get(t) ?? 0));
    if (needHome !== 1 || needAway !== 1) throw new Error(`${t} needs ${needHome} home / ${needAway} away games; only a 1+1 fill is supported`);
  }
  let filled = 0;
  const cupReady = opts.cupKnockout === true && rows.filter((r) => r.cup).length === 60 && short.length === ids.size;
  if (cupReady) {
    rows.sort((a, b) => a.date.localeCompare(b.date) || a.homeTeamId.localeCompare(b.homeTeamId));
    return { games: rows.map((r, n) => ({ id: `${opts.season}-R-${String(n + 1).padStart(4, '0')}`, date: r.date as IsoDate, homeTeamId: r.homeTeamId, awayTeamId: r.awayTeamId, cup: r.cup })), filled: 0, cupKnockout: true };
  }
  if (short.length) {
    if (short.length < 2) throw new Error('Cannot fill a single short team');
    const empty: string[] = [];
    for (let d = opts.cupKnockoutStart; d < opts.cupFinal; d = addDays(d, 1)) if (!busy.has(d)) empty.push(d);
    const first = empty[0];
    const second = empty.find((d) => first !== undefined && d >= addDays(first as IsoDate, 2));
    if (!first || !second) throw new Error('No two free league nights in the Cup knockout window for the fill');
    // Seeded cycle: order[i] hosts order[i+1]. Even edges on night one, odd edges on night two, so each team
    // plays once per night (needs an even count); one home + one away each.
    const order = [...short];
    const rng = new Rng(opts.seed);
    for (let i = order.length - 1; i > 0; i--) { const j = rng.nextInt(0, i); [order[i], order[j]] = [order[j]!, order[i]!]; }
    if (order.length % 2) throw new Error('An odd number of short teams cannot be filled on two nights');
    for (let i = 0; i < order.length; i++) {
      place(i % 2 === 0 ? first : second, order[i]!, order[(i + 1) % order.length]!, false);
      filled++;
    }
  }
  for (const t of ids) {
    if (total.get(t) !== PER_TEAM || home.get(t) !== HOME) throw new Error(`${t} ends with ${total.get(t) ?? 0} games / ${home.get(t) ?? 0} home`);
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.homeTeamId.localeCompare(b.homeTeamId));
  return {
    games: rows.map((r, n) => ({ id: `${opts.season}-R-${String(n + 1).padStart(4, '0')}`, date: r.date as IsoDate, homeTeamId: r.homeTeamId, awayTeamId: r.awayTeamId, cup: r.cup })),
    filled,
  };
}
