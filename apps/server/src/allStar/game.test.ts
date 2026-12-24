import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addDays } from '@nba/core';
import { award, game, injury, openSaveDb, playerGameLog, playerSeasonStats, saveMeta, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { updateSettingsNamespace } from '../save/settingsMemo.js';
import { dismissDeadlineReminder, syncDeadlineReminders } from '../season/deadlineReminders.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { ALL_STAR_NAMESPACE, allStarEvent, ensureAllStarEvent } from './event.js';
import { processAllStarGame, simAllStarGame } from './game.js';
import { allStarPage, lockDate, putSeasonAllStar, seasonAllStar } from './selection.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const fresh = (seed: number) => { const d = mkdtempSync(join(tmpdir(), 'nba-asg-')); dirs.push(d); const path = join(d, 's.sqlite');
  const s = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'G', saveSeed: seed, userTeamId: 'PHX' }); ensureSchedule(s); return { s, path }; };
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const simTo = (s: SaveHandle, date: string) => {
  for (let i = 0; i < 20 && today(s) < date; i++) { const r = advance(s, 'date', date as never); if (r.to !== date) for (const m of syncDeadlineReminders(s, r.to)) dismissDeadlineReminder(s, m.id); }
  expect(today(s)).toBe(date);
};
/** Standings, regular stats, award eligibility inputs, fatigue (energyStart), injuries and schedule totals. */
const league = (s: SaveHandle) => {
  const logs = s.db.select().from(playerGameLog).all();
  return {
    games: s.db.select().from(game).all().map((g) => `${g.id}:${g.status}:${g.homeScore}-${g.awayScore}`).sort(),
    logs: logs.length, seconds: logs.reduce((t, l) => t + l.secondsPlayedDs, 0), energy: logs.reduce((t, l) => t + (l.energyStart ?? 0), 0),
    injuries: s.db.select().from(injury).all().map((i) => `${i.id}:${i.playerId}:${i.expectedReturn}:${i.actualReturn}`).sort(),
    awards: s.db.select().from(award).all().filter((a) => !a.type.startsWith('ALL_STAR')).length,
    teamStats: s.db.select().from(teamSeasonStats).all().length, playerStats: s.db.select().from(playerSeasonStats).all().length,
  };
};
const strip = (g: unknown) => { const { via: _v, playedOn: _p, ...rest } = g as Record<string, unknown>; return rest; };

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('All-Star showcase game (event-only state)', { timeout: 900_000 }, () => {
  it('plays one seeded game on the calendar or by Sim, with no league side effects, and survives reopen', () => {
    const A = fresh(21), B = fresh(21);
    const ev = allStarEvent(A.s, 2026)!;
    const stop = addDays(lockDate(ev), 1);
    for (const x of [A, B]) simTo(x.s, stop);
    const ra = seasonAllStar(A.s, 2026)!;
    expect(ra.eventRosters).toMatchObject({ frozenOn: lockDate(ev), home: 'WEST', rulesVersion: 'COURTVISION_ALL_STAR_GAME_V1' });
    for (const c of ['EAST', 'WEST'] as const) { expect(ra.eventRosters!.rosters[c].length).toBeGreaterThanOrEqual(10); expect(ra.eventRosters!.rosters[c].filter((p) => p.starter)).toHaveLength(5); }
    expect(seasonAllStar(B.s, 2026)!.eventRosters).toEqual(ra.eventRosters);
    expect(ra.game ?? null).toBeNull();
    expect(allStarPage(A.s, 2026, today(A.s) as never).showcase).toMatchObject({ canSim: true, game: null });

    // Explicit Sim on B: same league state before and after; a second Sim is refused.
    const beforeSim = league(B.s);
    expect(simAllStarGame(B.s, 2026, today(B.s) as never)).toEqual({ ok: true });
    expect(league(B.s)).toEqual(beforeSim);
    expect(simAllStarGame(B.s, 2026, today(B.s) as never)).toMatchObject({ ok: false });
    const rb = seasonAllStar(B.s, 2026)!;
    expect(rb.game).toMatchObject({ via: 'SIM', playedOn: ev.game });
    expect(rb.selection).toEqual(ra.selection); // honors/selection untouched

    // Unattended calendar on A through game day: the same game, MVP and participation.
    simTo(A.s, addDays(ev.game, 1));
    const rg = seasonAllStar(A.s, 2026)!;
    expect(rg.game).toMatchObject({ via: 'CALENDAR', playedOn: ev.game });
    expect(strip(rg.game)).toEqual(strip(rb.game));
    expect(rg.participation).toEqual(rb.participation);
    expect(rg.game!.mvp!.conference).toBe(rg.game!.winner);
    expect(rg.participation!.players.filter((p) => p.status === 'PLAYED').length).toBeGreaterThanOrEqual(16);

    // Both paths leave the league identical a week later (standings, stats, fatigue, injuries, schedule).
    simTo(B.s, addDays(ev.game, 1));
    const week = addDays(ev.game, 8);
    simTo(A.s, week); simTo(B.s, week);
    expect(league(A.s)).toEqual(league(B.s));

    // Reopen/resume: the saved result is kept and cannot be replayed.
    B.s.close();
    const reopened = openSaveDb(B.path);
    expect(seasonAllStar(reopened, 2026)!.game).toEqual(rb.game);
    expect(simAllStarGame(reopened, 2026, ev.game)).toMatchObject({ ok: false });
    // After rollover (next season's event saved), the 2026 result and MVP stay reachable by season.
    reopened.sqlite.transaction(() => ensureAllStarEvent(reopened, 2027, '2027-10-19' as never))();
    const later = allStarPage(reopened, 2026, '2027-11-01' as never);
    expect(later.showcase).toMatchObject({ canSim: false, game: { winner: rb.game!.winner, mvp: { playerId: rb.game!.mvp!.playerId } } });
    expect(later.history.map((h) => h.season)).toEqual([2027, 2026]);
    expect(later.history[1]!.result).toMatchObject({ winner: rb.game!.winner, mvp: { name: rb.game!.mvp!.name } });
    reopened.close(); A.s.close();
  });

  it('an expired saved lock (3A-only season) never freezes rosters from a later date', () => {
    const { s } = fresh(23);
    const ev = allStarEvent(s, 2026)!;
    // A 3A-era record: selection and lock saved, no event rosters, and the window is over.
    s.sqlite.transaction(() => putSeasonAllStar(s, { season: 2026, rulesVersion: 'COURTVISION_ALL_STAR_SELECTION_V1', selection: { status: 'SELECTED', date: '2027-01-31', snapshot: [], selected: [] },
      availability: { date: lockDate(ev), players: [] }, replacements: [], participation: null } as never))();
    for (const d of [addDays(ev.game, 1), '2027-04-01', '2027-11-01']) s.sqlite.transaction(() => processAllStarGame(s, d as never))();
    expect(seasonAllStar(s, 2026)!.eventRosters ?? null).toBeNull();
    expect(seasonAllStar(s, 2026)!.game ?? null).toBeNull();
    expect(simAllStarGame(s, 2026, addDays(ev.game, 1) as never)).toMatchObject({ ok: false });
    s.close();
  });

  it('a save without selection evidence never plays the showcase', () => {
    const { s } = fresh(22);
    const ev = allStarEvent(s, 2026)!;
    s.sqlite.transaction(() => updateSettingsNamespace(s, ALL_STAR_NAMESPACE, () => ({ events: { 2026: { ...ev, createdOn: '2027-03-01' } } })))();
    s.sqlite.transaction(() => { processAllStarGame(s, lockDate(ev)); processAllStarGame(s, ev.game); })();
    expect(seasonAllStar(s, 2026)).toBeNull();
    expect(simAllStarGame(s, 2026, ev.game)).toMatchObject({ ok: false });
    expect(allStarPage(s, 2026, ev.game).showcase).toBeNull();
    s.close();
  });
});
