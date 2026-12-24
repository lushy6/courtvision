import { addDays, dayOfWeek, deriveSeed, diffDays, isoDate, nthWeekdayOfMonth, Rng, type IsoDate } from '@nba/core';

/**
 * League regular-season schedule (82 games per team, 1,230 total), generated deterministically.
 *
 * Matchups follow the league formula:
 *   division rivals (4)          × 4 games (2 home)            = 16
 *   other-division conference (10): 6 × 4 games + 4 × 3 games  = 36
 *   other conference (15)        × 2 games (1 home)            = 30
 * The four 3-game opponents rotate by season; each team hosts two of those series twice and two once,
 * so every team plays 41 home games.
 *
 * Dates: a day-by-day greedy fill over opening night → regular-season end, skipping the All-Star
 * break, Thanksgiving and Christmas Eve, never two games for one team on a day, no three games in three
 * nights, and back-to-backs limited. Teams with the most games left relative to days left go first.
 */

export interface ScheduleTeam {
  id: string;
  conference: string;
  division: string;
}

export interface ScheduledGame {
  id: string;
  date: IsoDate;
  homeTeamId: string;
  awayTeamId: string;
  /** League Cup group-stage night (official schedule only). */
  cup?: boolean;
}

export interface ScheduleOptions {
  season: number;
  start: IsoDate;
  end: IsoDate;
  allStarGame: IsoDate;
  seed: number;
  /**
   * P11-3b: generate a League Cup season in the official schedule's shape: 60 seeded group games on Tuesday/Friday
   * Cup nights, 80 games per team (1,200 total), and an empty knockout window, so `progressCup` adds the
   * knockout and games #81/#82 exactly as it does for the published schedule.
   */
  cup?: { groupStart: IsoDate; groupEnd: IsoDate; knockoutStart: IsoDate; final: IsoDate };
}

interface Matchup {
  home: string;
  away: string;
}

/** Every game of the season as home/away pairs (no dates). */
export function seasonMatchups(teams: readonly ScheduleTeam[], season: number): Matchup[] {
  const out: Matchup[] = [];
  const add = (a: string, b: string, aHome: number, bHome: number) => {
    for (let i = 0; i < aHome; i++) out.push({ home: a, away: b });
    for (let i = 0; i < bHome; i++) out.push({ home: b, away: a });
  };
  const conferences = [...new Set(teams.map((t) => t.conference))].sort();
  for (const conf of conferences) {
    const divisions = [...new Set(teams.filter((t) => t.conference === conf).map((t) => t.division))].sort();
    const members = divisions.map((d) => teams.filter((t) => t.division === d).map((t) => t.id).sort());
    // Division rivals: 4 games, 2 at each arena.
    for (const div of members) for (let i = 0; i < div.length; i++) for (let j = i + 1; j < div.length; j++) add(div[i]!, div[j]!, 2, 2);
    // Other divisions in the conference: two 3-game opponents per division, rotating with the season.
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        const d1 = members[a]!;
        const d2 = members[b]!;
        const n = d2.length;
        const k = (season + a * 2 + b) % n;
        for (let i = 0; i < d1.length; i++) {
          for (let j = 0; j < n; j++) {
            if (j === (i + k) % n) add(d1[i]!, d2[j]!, 2, 1);
            else if (j === (i + k + 1) % n) add(d1[i]!, d2[j]!, 1, 2);
            else add(d1[i]!, d2[j]!, 2, 2);
          }
        }
      }
    }
  }
  // Other conference: home and away once.
  for (const a of teams) for (const b of teams) if (a.conference < b.conference) add(a.id, b.id, 1, 1);
  return out;
}

/** Days with no games: All-Star break (Thu–Tue around the game), Thanksgiving, Christmas Eve. */
export function blackoutDays(season: number, allStarGame: IsoDate): Set<IsoDate> {
  const out = new Set<IsoDate>();
  for (let d = -3; d <= 2; d++) out.add(addDays(allStarGame, d));
  out.add(nthWeekdayOfMonth(season, 11, 4, 4)); // Thanksgiving: 4th Thursday of November
  out.add(isoDate(season, 12, 24));
  return out;
}

const MAX_BACK_TO_BACKS = 16;

/**
 * The greedy fill occasionally strands a game in the last days; retry with a derived seed (still fully
 * deterministic for the save seed) rather than relaxing the rest constraints.
 */
export function generateSchedule(teams: readonly ScheduleTeam[], opts: ScheduleOptions): ScheduledGame[] {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return attemptSchedule(teams, opts, attempt === 0 ? opts.seed : deriveSeed(opts.seed, "schedule-retry", attempt));
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

/**
 * Seeded Cup draw: per conference, 3 groups of 5. Each group is a round robin where every team hosts the next
 * two in the drawn order (2 home, 2 away), played over 5 rounds (one bye each) on consecutive Cup nights.
 * The 30 games left for the knockout are removed as one cross-group cycle per conference (each team loses one
 * home and one away game), never touching a group pair.
 */
export function cupGroupStage(teams: readonly ScheduleTeam[], seed: number, nights: readonly IsoDate[]) {
  if (nights.length < 5) throw new Error('League Cup needs at least five group nights.');
  const rng = new Rng(deriveSeed(seed, 'cup-group-draw'));
  const games: (Matchup & { date: IsoDate })[] = [];
  const removed: Matchup[] = [];
  const conferences = [...new Set(teams.map((t) => t.conference))].sort();
  let g = 0;
  for (const conf of conferences) {
    const ids = teams.filter((t) => t.conference === conf).map((t) => t.id).sort();
    if (ids.length !== 15) throw new Error(`League Cup needs 15 teams per conference (${conf}: ${ids.length}).`);
    for (let i = ids.length - 1; i > 0; i--) { const j = rng.nextInt(0, i); [ids[i], ids[j]] = [ids[j]!, ids[i]!]; }
    const groups = [ids.slice(0, 5), ids.slice(5, 10), ids.slice(10, 15)];
    for (const grp of groups) {
      const offset = g++ % (nights.length - 4);
      for (let r = 0; r < 5; r++) {
        for (const [x, y] of [[r + 1, r + 4], [r + 2, r + 3]] as const) {
          const a = x % 5, b = y % 5;
          const aHosts = (b - a + 5) % 5 <= 2;
          games.push({ home: grp[aHosts ? a : b]!, away: grp[aHosts ? b : a]!, date: nights[r + offset]! });
        }
      }
    }
    const cycle = [0, 1, 2, 3, 4].flatMap((k) => groups.map((grp) => grp[k]!));
    cycle.forEach((t, k) => removed.push({ home: t, away: cycle[(k + 1) % cycle.length]! }));
  }
  return { games, removed };
}

/** Tuesday and Friday Cup nights from group start to group end that are not blackout days. */
export function cupNights(cup: NonNullable<ScheduleOptions['cup']>, blackout: Set<IsoDate>): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = cup.groupStart; diffDays(d, cup.groupEnd) >= 0; d = addDays(d, 1)) if ((dayOfWeek(d) === 2 || dayOfWeek(d) === 5) && !blackout.has(d)) out.push(d);
  return out;
}

function attemptSchedule(teams: readonly ScheduleTeam[], opts: ScheduleOptions, seed: number): ScheduledGame[] {
  const rng = new Rng(seed);
  const pool = seasonMatchups(teams, opts.season);
  const blackout = blackoutDays(opts.season, opts.allStarGame);
  // P11-3b: fixed Cup group nights; their matchups and the knockout-reserved games leave the pool.
  const fixed = new Map<IsoDate, Matchup[]>();
  const cupNight = new Map<string, Set<IsoDate>>();
  const cupGames = new Set<Matchup>();
  if (opts.cup) {
    const stage = cupGroupStage(teams, opts.seed, cupNights(opts.cup, blackout));
    for (const m of [...stage.games, ...stage.removed]) {
      const i = pool.findIndex((p) => p.home === m.home && p.away === m.away);
      if (i < 0) throw new Error(`Cup matchup ${m.away} @ ${m.home} is not in the season formula.`);
      pool.splice(i, 1);
    }
    for (const m of stage.games) {
      const pair = { home: m.home, away: m.away };
      cupGames.add(pair);
      fixed.set(m.date, [...(fixed.get(m.date) ?? []), pair]);
      for (const t of [m.home, m.away]) cupNight.set(t, (cupNight.get(t) ?? new Set()).add(m.date));
    }
    for (let d = opts.cup.knockoutStart; diffDays(d, opts.cup.final) >= 0; d = addDays(d, 1)) blackout.add(d);
  }
  // A team's ordinary game never falls on the night before its Cup game (no back-to-back or 3-in-3 into it).
  const beforeCup = (t: string, day: IsoDate) => cupNight.get(t)?.has(addDays(day, 1)) === true;
  // Shuffle so equal-priority games don't follow generation order.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = rng.nextInt(0, i);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  const days: IsoDate[] = [];
  for (let d = opts.start; diffDays(d, opts.end) >= 0; d = addDays(d, 1)) if (!blackout.has(d)) days.push(d);

  const remaining = new Map(teams.map((t) => [t.id, 0]));
  for (const g of [...pool, ...cupGames]) {
    remaining.set(g.home, remaining.get(g.home)! + 1);
    remaining.set(g.away, remaining.get(g.away)! + 1);
  }
  const lastPlayed = new Map<string, IsoDate>();
  const prevPlayed = new Map<string, IsoDate>();
  const b2b = new Map(teams.map((t) => [t.id, 0]));
  const placed: { m: Matchup; date: IsoDate }[] = [];

  const canPlay = (team: string, day: IsoDate, strict: boolean) => {
    const last = lastPlayed.get(team);
    if (last === day) return false;
    if (last && diffDays(last, day) === 1) {
      const prev = prevPlayed.get(team);
      if (prev && diffDays(prev, day) === 2) return false; // three in three nights
      if (strict && (b2b.get(team)! >= MAX_BACK_TO_BACKS || rng.nextFloat() > 0.35)) return false;
    }
    return true;
  };
  const place = (m: Matchup, day: IsoDate) => {
    for (const t of [m.home, m.away]) {
      const last = lastPlayed.get(t);
      if (last && diffDays(last, day) === 1) b2b.set(t, b2b.get(t)! + 1);
      if (last) prevPlayed.set(t, last);
      lastPlayed.set(t, day);
      remaining.set(t, remaining.get(t)! - 1);
    }
    placed.push({ m, date: day });
  };

  for (let di = 0; di < days.length && pool.length; di++) {
    const day = days[di]!;
    const daysLeft = days.length - di;
    const quota = Math.min(15, Math.max(1, Math.round(pool.length / daysLeft + rng.nextNormal(0, 1.8))));
    const urgency = (t: string) => remaining.get(t)! / daysLeft;
    const order = pool.map((m, i) => ({ i, u: urgency(m.home) + urgency(m.away) + rng.nextFloat() * 0.05 })).sort((a, b) => b.u - a.u);
    const busy = new Set<string>();
    for (const m of fixed.get(day) ?? []) { place(m, day); busy.add(m.home); busy.add(m.away); }
    const taken: number[] = [];
    for (const { i } of order) {
      if (taken.length >= quota) break;
      const m = pool[i]!;
      if (busy.has(m.home) || busy.has(m.away) || beforeCup(m.home, day) || beforeCup(m.away, day)) continue;
      if (!canPlay(m.home, day, true) || !canPlay(m.away, day, true)) continue;
      busy.add(m.home);
      busy.add(m.away);
      taken.push(i);
    }
    for (const i of taken.sort((a, b) => b - a)) {
      place(pool[i]!, day);
      pool.splice(i, 1);
    }
  }
  // Anything left (rare): earliest day after the team's last game where both teams are free.
  const dates = new Map<string, Set<IsoDate>>(teams.map((t) => [t.id, new Set()]));
  for (const p of placed) for (const t of [p.m.home, p.m.away]) dates.get(t)!.add(p.date);
  // A day is open for a team if it's free that day and doesn't create three games in three nights.
  const open = (t: string, d: IsoDate) => {
    const s = dates.get(t)!;
    if (s.has(d)) return false;
    const has = (k: number) => s.has(addDays(d, k));
    if (beforeCup(t, d)) return false;
    return !((has(-2) && has(-1)) || (has(-1) && has(1)) || (has(1) && has(2)));
  };
  for (const m of pool.splice(0)) {
    const day = days.find((d) => open(m.home, d) && open(m.away, d));
    if (!day) throw new Error(`Could not place ${m.away} @ ${m.home}`);
    placed.push({ m, date: day });
    dates.get(m.home)!.add(day);
    dates.get(m.away)!.add(day);
  }

  placed.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.m.home.localeCompare(b.m.home)));
  return placed.map((p, n) => ({ id: `${opts.season}-R-${String(n + 1).padStart(4, '0')}`, date: p.date, homeTeamId: p.m.home, awayTeamId: p.m.away,
    ...(cupGames.has(p.m) ? { cup: true } : {}) }));
}
