import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import type { LeagueFile } from '@nba/league-import';
import { game, inboxMessage, openSaveDb, playoffSeries, saveMeta, season } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { AdvanceResultDto, DraftLotteryDto, PlayoffsDto, TeamRosterDto, TeamScheduleDto } from '../api/types.js';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { highSeedHosts, R1_PAIRS, winsNeeded } from './postseason.js';
import { standings } from './views.js';
import { dismissDeadlineReminder, syncDeadlineReminders } from './deadlineReminders.js';

describe('bracket rules', () => {
  it('2-2-1-1-1 home court and wins needed', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => highSeedHosts(n, 7))).toEqual([true, true, false, false, true, false, true]);
    expect(highSeedHosts(1, 1)).toBe(true);
    expect(winsNeeded(7)).toBe(4);
    expect(winsNeeded(1)).toBe(1);
  });
});

const hasLeague = existsSync(DEFAULT_LEAGUE);

// Simulates a full play-in, four rounds and the Finals on the real league.
describe.skipIf(!hasLeague)('postseason: play-in through the Finals', { timeout: 30_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const dir = hasLeague ? mkdtempSync(join(tmpdir(), 'cv-postseason-')) : '';
  const path = join(dir, 'playoffs.sqlite');
  let save = hasLeague ? createSaveFromLeague(path, league, { name: 'playoffs-test', saveSeed: 21, userTeamId: 'BOS' }) : (undefined as never);
  let app = hasLeague ? buildApp(save) : (undefined as never);
  afterAll(async () => {
    await app?.close();
    save?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const reload = async () => {
    await app.close();
    save.close();
    save = openSaveDb(path);
    app = buildApp(save);
  };
  const s = hasLeague ? save.db.select().from(season).all().at(-1)!.season : 0;
  const cal = hasLeague ? buildLeagueCalendar(s) : (undefined as never);
  const end = hasLeague ? (cal.keyDates.regularSeasonEnd as IsoDate) : ('' as IsoDate);
  const getPlayoffs = async () => (await app.inject({ method: 'GET', url: '/api/playoffs' })).json() as PlayoffsDto;
  const getSchedule = async (teamId: string) => (await app.inject(`/api/teams/${teamId}/schedule`)).json() as TeamScheduleDto;
  const advance = async (mode: string) => (await app.inject({ method: 'POST', url: '/api/advance', payload: { mode } })).json() as AdvanceResultDto;
  const postseasonRecords = () => ({
    series: save.db.select().from(playoffSeries).where(eq(playoffSeries.season, s)).orderBy(asc(playoffSeries.id)).all(),
    games: save.db.select().from(game).where(eq(game.season, s)).orderBy(asc(game.id)).all()
      .filter(g => g.seasonType === 'PLAY_IN' || g.seasonType === 'PLAYOFFS'),
    notices: save.db.select().from(inboxMessage).orderBy(asc(inboxMessage.id)).all()
      .filter(m => m.id === `postseason-${s}` || m.id === `champion-${s}`),
  });

  it('during the season the bracket is a projection from the standings', async () => {
    const p = await getPlayoffs();
    expect(p.stage).toBe('REGULAR_SEASON');
    expect(p.projected).toBe(true);
    expect(p.series).toHaveLength(21);
    const r1 = p.series.find((x) => x.round === 'R1' && x.conference === 'EAST' && x.slot === 1)!;
    expect(r1.high?.seed).toBe(1);
    expect(r1.low).toBeNull(); // the 8 seed comes out of the play-in
    expect((await getSchedule('BOS')).finalsStart).toBeUndefined();
    expect((await getSchedule('BOS')).postseasonEnd).toBe(cal.keyDates.finalsEnd);
  });

  it('pauses once at the end of the regular season and sets the field', async () => {
    // Fast-forward: synthetic results for every remaining regular-season game except the last day.
    const rest = save.db.select().from(game).where(and(eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'SCHEDULED'))).orderBy(asc(game.id)).all();
    rest.forEach((g, i) => {
      if (g.date === end) return;
      const home = 100 + ((i * 7) % 25);
      let away = 100 + ((i * 11) % 23);
      if (away === home) away++;
      save.db.update(game).set({ status: 'FINAL', homeScore: home, awayScore: away, periods: 4 }).where(eq(game.id, g.id)).run();
    });
    save.db.update(saveMeta).set({ currentDate: end }).run();
    // This fixture skips the management calendar as well as the games. Explicitly acknowledge
    // genuine last-game two-way decisions before testing the unrelated postseason boundary.
    for (const reminder of save.sqlite.transaction(() => syncDeadlineReminders(save, end))()) dismissDeadlineReminder(save, reminder.id);

    const r = await advance('month');
    expect(r.stoppedReason).toBe('REGULAR_SEASON_END');
    expect(r.to).toBe(addDays(end, 1));
    const p = await getPlayoffs();
    expect(p.stage).toBe('PLAY_IN');
    expect(p.projected).toBe(false);
    expect(p.series.filter((x) => x.started)).toHaveLength(4);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `postseason-${s}`)).get()?.body).toMatch(/Your team finished/);
    const records = postseasonRecords();
    await reload();
    expect(await getPlayoffs()).toEqual(p);
    expect(postseasonRecords()).toEqual(records);
  });

  it('plays to a champion, then stops for good', async () => {
    let last: AdvanceResultDto | undefined;
    for (let i = 0; i < 6 && last?.stoppedReason !== 'SEASON_COMPLETE'; i++) last = await advance('month');
    expect(last!.stoppedReason).toBe('SEASON_COMPLETE');
    expect(diffOk(last!.to as IsoDate, cal.keyDates.finalsEnd as IsoDate)).toBe(true);
    expect(save.db.select().from(season).where(eq(season.season, s)).get()!.phase).toBe('POST_FINALS_PRE_DRAFT');

    const completed = postseasonRecords();
    await reload();
    const again = await advance('week');
    expect(again.stoppedReason).toBe('SEASON_COMPLETE');
    expect(again.daysAdvanced).toBe(0);
    expect(again.userGames).toEqual([]);
    expect(postseasonRecords()).toEqual(completed);

    const p = await getPlayoffs();
    expect(p.stage).toBe('COMPLETE');
    expect(p.championId).toBeTruthy();
    expect(p.series.find((x) => x.round === 'FINALS')!.winnerTeamId).toBe(p.championId);
    const finals = p.series.find((x) => x.round === 'FINALS')!;
    const opener = save.db.select().from(game).where(and(eq(game.seriesId, finals.id), eq(game.gameNumberInSeries, 1))).get()!;
    const otherTeam = standings(save).conferences.flatMap((c) => c.rows).find((r) => r.teamId !== opener.homeTeamId && r.teamId !== opener.awayTeamId)!;
    const schedule = await getSchedule(otherTeam.teamId);
    expect(schedule.finalsStart).toBe(opener.date);
    expect(schedule.finalsGames?.[0]).toEqual({ id: opener.id, date: opener.date, number: 1 });
    expect(schedule.finalsGames?.length).toBeGreaterThanOrEqual(4);
    const playIn = save.db.select().from(game).where(and(eq(game.season, s), eq(game.seasonType, 'PLAY_IN'))).get()!;
    expect((await getSchedule(playIn.homeTeamId)).games.find((g) => g.id === playIn.id)?.postseason).toBe('PLAY_IN');
    expect((await getSchedule(opener.homeTeamId)).games.find((g) => g.id === opener.id)?.postseason).toBe('PLAYOFFS');
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `champion-${s}`)).get()?.subject).toMatch(/League champions/);
  });

  it('the bracket follows the rules', () => {
    const series = save.db.select().from(playoffSeries).where(eq(playoffSeries.season, s)).all();
    expect(series).toHaveLength(21);
    const table = standings(save);
    for (const ser of series) {
      const games = save.db.select().from(game).where(eq(game.seriesId, ser.id)).orderBy(asc(game.gameNumberInSeries)).all();
      expect(games.every((g) => g.status === 'FINAL')).toBe(true);
      expect(games.map((g) => g.gameNumberInSeries)).toEqual(games.map((_, i) => i + 1));
      const need = winsNeeded(ser.bestOf);
      expect(Math.max(ser.highWins, ser.lowWins)).toBe(need);
      expect(Math.min(ser.highWins, ser.lowWins)).toBeLessThan(need);
      expect(games).toHaveLength(ser.highWins + ser.lowWins);
      for (const g of games) expect(g.homeTeamId === ser.highSeedTeamId).toBe(highSeedHosts(g.gameNumberInSeries!, ser.bestOf));
      if (ser.round === 'R1') {
        const conf = table.conferences.find((c) => c.name === ser.conference)!;
        const pair = R1_PAIRS[Number(ser.id.at(-1)) - 1]!;
        expect([ser.highSeed, ser.lowSeed]).toEqual(pair);
        for (const [t, seed] of [[ser.highSeedTeamId, ser.highSeed], [ser.lowSeedTeamId, ser.lowSeed]] as const) {
          if (seed! <= 6) expect(conf.rows[seed! - 1]!.teamId).toBe(t);
        }
        expect(games[0]!.date >= cal.keyDates.playoffsStart).toBe(true);
      } else if (ser.round.startsWith('PLAY_IN')) {
        expect(games[0]!.date < cal.keyDates.playoffsStart).toBe(true);
        expect(games[0]!.seasonType).toBe('PLAY_IN');
      }
    }
    // Nobody plays twice on one day.
    const post = save.db.select().from(game).where(eq(game.season, s)).all().filter((g) => g.seasonType !== 'REGULAR_SEASON');
    const seen = new Set<string>();
    for (const g of post) for (const t of [g.homeTeamId, g.awayTeamId]) {
      const k = `${t}:${g.date}`;
      expect(seen.has(k), k).toBe(false);
      seen.add(k);
    }
  });

  it('playoff games do not count toward regular-season averages or records', async () => {
    const roster = (await app.inject({ method: 'GET', url: '/api/teams/BOS/roster' })).json() as TeamRosterDto;
    for (const p of roster.players) if (p.stats) expect(p.stats.gp).toBeLessThanOrEqual(82);
    // The synthetic jump skips Cup knockout/backfill scheduling. Records must match the
    // regular-season games actually present, excluding every League postseason game.
    const regular = save.db.select().from(game).where(and(eq(game.seasonType, 'REGULAR_SEASON'), eq(game.status, 'FINAL'))).all();
    for (const c of standings(save).conferences) for (const r of c.rows)
      expect(r.wins + r.losses).toBe(regular.filter(g => g.homeTeamId === r.teamId || g.awayTeamId === r.teamId).length);
  });

  it.skip('the calendar draws the lottery during the postseason and keeps it after the Finals', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
    expect(response.statusCode).toBe(200);
    const lottery = response.json() as DraftLotteryDto;
    expect(lottery.status).toBe('COMPLETE');
    expect(lottery.firstRound).toHaveLength(30);
    const qualifiers = save.db.select().from(playoffSeries).where(eq(playoffSeries.round, 'R1')).all()
      .flatMap((ser) => [ser.highSeedTeamId, ser.lowSeedTeamId]);
    expect(lottery.seeds.every((seed) => !qualifiers.includes(seed.teamId))).toBe(true);
    const announcement = save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-${s}`)).get()!;
    expect(announcement.date).toBe(cal.keyDates.draftLottery);
    expect(lottery.rights.status).toBe('PARTIAL');
    expect(lottery.rights.resolved + lottery.rights.pending).toBe(30);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `pick-rights-${s}`)).get()!.date).toBe(cal.keyDates.draftLottery);
    await advance('month');
    expect((await app.inject({ method: 'GET', url: '/api/draft-lottery' })).json()).toEqual(lottery);
  });
});

function diffOk(a: IsoDate, b: IsoDate) {
  return a <= b;
}
