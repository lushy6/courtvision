import { buildLeagueCalendar } from '@nba/cba';
import { diffDays } from '@nba/core';
import { describe, expect, it } from 'vitest';
import { blackoutDays, cupGroupStage, cupNights, generateSchedule, seasonMatchups, type ScheduleTeam } from './schedule.js';

const DIVS: Record<string, [string, string[]]> = {
  Atlantic: ['East', ['BOS', 'BKN', 'NYK', 'PHI', 'TOR']],
  Central: ['East', ['CHI', 'CLE', 'DET', 'IND', 'MIL']],
  Southeast: ['East', ['ATL', 'CHA', 'MIA', 'ORL', 'WAS']],
  Northwest: ['West', ['DEN', 'MIN', 'OKC', 'POR', 'UTA']],
  Pacific: ['West', ['GSW', 'LAC', 'LAL', 'PHX', 'SAC']],
  Southwest: ['West', ['DAL', 'HOU', 'MEM', 'NOP', 'SAS']],
};
const TEAMS: ScheduleTeam[] = Object.entries(DIVS).flatMap(([division, [conference, ids]]) => ids.map((id) => ({ id, conference, division })));
const cal = buildLeagueCalendar(2026);
const opts = { season: 2026, start: cal.keyDates.regularSeasonStart, end: cal.keyDates.regularSeasonEnd, allStarGame: cal.keyDates.allStarGame, seed: 42 };

describe('seasonMatchups', () => {
  const games = seasonMatchups(TEAMS, 2026);
  it('1,230 games; every team 82 with 41 at home', () => {
    expect(games).toHaveLength(1230);
    for (const t of TEAMS) {
      expect(games.filter((g) => g.home === t.id || g.away === t.id), t.id).toHaveLength(82);
      expect(games.filter((g) => g.home === t.id), t.id).toHaveLength(41);
    }
  });

  it('4 vs division rivals, 3–4 vs conference, 2 vs the other conference', () => {
    const vs = (a: string, b: string) => games.filter((g) => (g.home === a && g.away === b) || (g.home === b && g.away === a)).length;
    expect(vs('BOS', 'NYK')).toBe(4);
    expect(vs('BOS', 'LAL')).toBe(2);
    const confCounts = TEAMS.filter((t) => t.conference === 'East' && t.division !== 'Atlantic').map((t) => vs('BOS', t.id));
    expect(confCounts.filter((n) => n === 3)).toHaveLength(4);
    expect(confCounts.filter((n) => n === 4)).toHaveLength(6);
  });
});

describe('generateSchedule', () => {
  const s = generateSchedule(TEAMS, opts);
  const blackout = blackoutDays(2026, opts.allStarGame);

  it('places every game inside the season, outside blackout days', () => {
    expect(s).toHaveLength(1230);
    expect(new Set(s.map((g) => g.id)).size).toBe(1230);
    for (const g of s) {
      expect(diffDays(opts.start, g.date)).toBeGreaterThanOrEqual(0);
      expect(diffDays(g.date, opts.end)).toBeGreaterThanOrEqual(0);
      expect(blackout.has(g.date), g.date).toBe(false);
    }
  });

  it.each([42, 1, 7, 99, 1234, 0xdeadbeef])('seed %i: no team plays twice a day or three nights in a row; back-to-backs are limited', (seed) => {
    const s = generateSchedule(TEAMS, { ...opts, seed });
    expect(s).toHaveLength(1230);
    for (const t of TEAMS) {
      const dates = s.filter((g) => g.homeTeamId === t.id || g.awayTeamId === t.id).map((g) => g.date).sort();
      expect(new Set(dates).size, t.id).toBe(82);
      let b2b = 0;
      for (let i = 1; i < dates.length; i++) {
        if (diffDays(dates[i - 1]!, dates[i]!) === 1) b2b++;
        if (i >= 2) expect(diffDays(dates[i - 2]!, dates[i]!), `${t.id} 3-in-3`).toBeGreaterThan(2);
      }
      expect(b2b, t.id).toBeLessThanOrEqual(20);
    }
  });

  it('is deterministic for a seed and varies with it', () => {
    expect(generateSchedule(TEAMS, opts)).toEqual(s);
    expect(generateSchedule(TEAMS, { ...opts, seed: 43 })).not.toEqual(s);
  });

  it('spreads games evenly (no team more than ~6 games ahead of another by mid-season)', () => {
    const mid = s[615]!.date;
    const played = TEAMS.map((t) => s.filter((g) => g.date <= mid && (g.homeTeamId === t.id || g.awayTeamId === t.id)).length);
    expect(Math.max(...played) - Math.min(...played)).toBeLessThanOrEqual(6);
  });
});

describe('generateSchedule with the League Cup (P11-3b)', () => {
  const k = cal.keyDates;
  const cup = { groupStart: k.cupGroupStart, groupEnd: k.cupGroupEnd, knockoutStart: k.cupKnockoutStart, final: k.cupFinal };
  const s = generateSchedule(TEAMS, { ...opts, cup });
  const nights = new Set(cupNights(cup, blackoutDays(2026, opts.allStarGame)));

  it('leaves 1,200 games (80 per team) with 60 group games, 4 per team (2 at home), on Cup nights', () => {
    expect(s).toHaveLength(1200);
    const group = s.filter((g) => g.cup);
    expect(group).toHaveLength(60);
    for (const t of TEAMS) {
      expect(s.filter((g) => g.homeTeamId === t.id || g.awayTeamId === t.id), t.id).toHaveLength(80);
      const mine = group.filter((g) => g.homeTeamId === t.id || g.awayTeamId === t.id);
      expect(mine, t.id).toHaveLength(4);
      expect(mine.filter((g) => g.homeTeamId === t.id), t.id).toHaveLength(2);
      for (const g of mine) expect(TEAMS.find((x) => x.id === (g.homeTeamId === t.id ? g.awayTeamId : g.homeTeamId))!.conference).toBe(t.conference);
    }
    expect(group.every((g) => nights.has(g.date))).toBe(true);
  });

  it('keeps the knockout window empty and the rest rules intact', () => {
    expect(s.filter((g) => g.date >= cup.knockoutStart && g.date <= cup.final)).toHaveLength(0);
    for (const t of TEAMS) {
      const dates = s.filter((g) => g.homeTeamId === t.id || g.awayTeamId === t.id).map((g) => g.date).sort();
      expect(new Set(dates).size, t.id).toBe(dates.length);
      for (let i = 2; i < dates.length; i++) expect(diffDays(dates[i - 2]!, dates[i]!), t.id).toBeGreaterThan(2);
    }
  });

  it('draws 3 groups of 5 per conference whose components cupGroups recognises, deterministically', () => {
    expect(generateSchedule(TEAMS, { ...opts, cup })).toEqual(s);
    const stage = cupGroupStage(TEAMS, 42, [...nights]);
    const parent = new Map<string, string>();
    const find = (x: string): string => { const p = parent.get(x) ?? x; return p === x ? x : find(p); };
    for (const g of stage.games) parent.set(find(g.home), find(g.away));
    const sizes = new Map<string, number>();
    for (const t of TEAMS) sizes.set(find(t.id), (sizes.get(find(t.id)) ?? 0) + 1);
    expect([...sizes.values()].sort()).toEqual([5, 5, 5, 5, 5, 5]);
    expect(stage.removed).toHaveLength(30);
  });
});
