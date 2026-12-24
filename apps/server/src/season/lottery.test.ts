import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar } from '@nba/cba';
import type { LeagueFile } from '@nba/league-import';
import { draftPick, game, inboxMessage, lotteryResult, openSaveDb, playoffSeries, saveMeta, season } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { draftLotteryView, lotteryBlockRecord, progressDraftLottery, savedLotteryBlock } from './lottery.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
const league = hasLeague ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined as never;

describe.skipIf(!hasLeague)('franchise draft lottery', () => {
  const saves: ReturnType<typeof createSaveFromLeague>[] = [];
  afterEach(() => { for (const s of saves.splice(0)) s.close(); });
  function fixture() {
    const save = createSaveFromLeague(':memory:', league, { name: 'lottery', saveSeed: 27, userTeamId: 'BOS' });
    saves.push(save);
    const s = save.db.select().from(season).all().at(-1)!.season;
    const date = buildLeagueCalendar(s).keyDates.draftLottery;
    // An entirely completed regular season; playoff qualifiers deliberately include BOS.
    save.db.insert(game).values({ id: 'regular-final', season: s, seasonType: 'REGULAR_SEASON', date: `${s + 1}-04-01`, homeTeamId: 'BOS', awayTeamId: 'ATL', homeScore: 100, awayScore: 90, periods: 4, neutralSite: false, status: 'FINAL', isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
    const qualifiers = ['BOS', 'ATL', 'NYK', 'MIA', 'CHI', 'CLE', 'DET', 'MIL', 'LAL', 'LAC', 'GSW', 'PHX', 'SAC', 'DEN', 'DAL', 'HOU'];
    for (let i = 0; i < 8; i++) save.db.insert(playoffSeries).values({
      id: `${s}-R1-${i}`, season: s, round: 'R1', conference: i < 4 ? 'EAST' : 'WEST',
      highSeedTeamId: qualifiers[i * 2]!, lowSeedTeamId: qualifiers[i * 2 + 1]!, highSeed: 1, lowSeed: 8,
      bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 0, lowWins: 0,
    }).run();
    return { save, s, date, qualifiers };
  }

  it('waits for the date and actual playoff field; reading never draws', () => {
    const { save, s, date } = fixture();
    expect(progressDraftLottery(save, `${s + 1}-05-01`)).toBe(false);
    save.db.delete(playoffSeries).run();
    expect(progressDraftLottery(save, date)).toBe(false);
    expect(draftLotteryView(save).status).toBe('WAITING_FOR_FIELD');
    expect(save.db.select().from(lotteryResult).all()).toHaveLength(0);
  });

  it('draws once, excludes actual qualifiers, persists all 30 first-round positions without changing rights', () => {
    const { save, s, date, qualifiers } = fixture();
    const owners = save.db.select().from(draftPick).all().map((p) => [p.id, p.currentOwnerId, p.conveyed]);
    expect(progressDraftLottery(save, date)).toBe(true);
    const result = save.db.select().from(lotteryResult).get()!;
    expect(result.seeds).toHaveLength(14);
    expect(result.combos.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(result.seeds.every((id) => !qualifiers.includes(id))).toBe(true);
    expect(new Set(result.finalOrder).size).toBe(14);
    for (const [index, id] of result.seeds.entries()) expect(result.finalOrder.indexOf(id) - index).toBeLessThanOrEqual(4);
    const view = draftLotteryView(save);
    expect(view.status).toBe('COMPLETE');
    expect(view.firstRound).toHaveLength(30);
    expect(view.firstRound.map((p) => p.pickNumber)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(view.firstRound.slice(0, 14).map((p) => p.originalOwnerId)).toEqual(result.finalOrder);
    expect(new Set(view.firstRound.slice(14).map((p) => p.originalOwnerId))).toEqual(new Set(qualifiers));
    expect(save.db.select().from(draftPick).all().map((p) => [p.id, p.currentOwnerId, p.conveyed])).toEqual(owners);
    expect(progressDraftLottery(save, date)).toBe(false);
    expect(draftLotteryView(save)).toEqual(view);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-${s}`)).all()).toHaveLength(1);
    expect(save.db.select().from(draftPick).where(and(eq(draftPick.draftYear, s + 1), eq(draftPick.round, 2))).all().every((p) => p.resolvedPickNumber === null)).toBe(true);
  });

  it('reproduces the draw and tied playoff-team order in a separate save', () => {
    const a = fixture();
    const b = fixture();
    progressDraftLottery(a.save, a.date);
    progressDraftLottery(b.save, b.date);
    expect(draftLotteryView(a.save)).toEqual(draftLotteryView(b.save));
  });

  it('blocks without drawing if it cannot assign a complete order, announcing once', () => {
    const { save, s, date } = fixture();
    save.db.delete(draftPick).where(eq(draftPick.originalOwnerId, 'BOS')).run();
    const before = save.db.select().from(draftPick).all();
    expect(progressDraftLottery(save, date)).toBe(false);
    expect(save.db.select().from(lotteryResult).all()).toHaveLength(0);
    expect(save.db.select().from(draftPick).all()).toEqual(before);
    expect(savedLotteryBlock(save, s)?.reason).toMatch(/BOS/);
    expect(progressDraftLottery(save, date)).toBe(false);
    const notices = save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-blocked-${s}`)).all();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.body).toMatch(/BOS/);
    expect(draftLotteryView(save).blockedReason).toMatch(/BOS/);
  });

  it('opens an incomplete-order save from disk, stays blocked and announces once across reopening', async () => {
    const { save, s, date } = fixture();
    save.db.delete(draftPick).where(eq(draftPick.originalOwnerId, 'BOS')).run();
    save.db.update(saveMeta).set({ currentDate: date, settings: { ...save.db.select().from(saveMeta).get()!.settings, keepOther: 1 } }).run();
    const dir = mkdtempSync(join(tmpdir(), 'nba-lottery-blocked-'));
    const path = join(dir, 'blocked.sqlite');
    await save.sqlite.backup(path);
    try {
      for (let i = 0; i < 2; i++) {
        const reopened = openSaveDb(path);
        const app = buildApp(reopened);
        try {
          const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
          expect(response.statusCode).toBe(200);
          expect(response.json().status).not.toBe('COMPLETE');
          expect(response.json().blockedReason).toMatch(/BOS/);
          expect(reopened.db.select().from(lotteryResult).all()).toHaveLength(0);
          expect(reopened.db.select().from(draftPick).all().every((p) => p.resolvedPickNumber === null)).toBe(true);
          expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-blocked-${s}`)).all()).toHaveLength(1);
          expect(reopened.db.select().from(saveMeta).get()!.settings.keepOther).toBe(1);
        } finally { await app.close(); reopened.close(); }
      }
    } finally { unlinkSync(path); rmdirSync(dir); }
  });

  it('lifts the block once the records are corrected: one draw, one unblock notice, stable across reopening', async () => {
    const control = fixture();
    expect(progressDraftLottery(control.save, control.date)).toBe(true);
    const expected = control.save.db.select().from(lotteryResult).all();
    const { save, s, date } = fixture();
    const bos = save.db.select().from(draftPick).where(eq(draftPick.id, `${s + 1}-R1-BOS`)).get()!;
    save.db.delete(draftPick).where(eq(draftPick.id, bos.id)).run();
    expect(progressDraftLottery(save, date)).toBe(false);
    expect(savedLotteryBlock(save, s)).not.toBeNull();
    // The data is corrected; the save is then opened from disk as a player would.
    save.db.insert(draftPick).values(bos).run();
    save.db.update(saveMeta).set({ currentDate: date, settings: { ...save.db.select().from(saveMeta).get()!.settings, keepOther: 1 } }).run();
    const dir = mkdtempSync(join(tmpdir(), 'nba-lottery-unblocked-'));
    const path = join(dir, 'unblocked.sqlite');
    await save.sqlite.backup(path);
    try {
      for (let i = 0; i < 2; i++) {
        const reopened = openSaveDb(path);
        const app = buildApp(reopened);
        try {
          const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
          expect(response.statusCode).toBe(200);
          expect(response.json().status).toBe('COMPLETE');
          expect(response.json().blockedReason).toBeUndefined();
          expect(reopened.db.select().from(lotteryResult).all()).toEqual(expected);
          expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-unblocked-${s}`)).all()).toHaveLength(1);
          expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-blocked-${s}`)).all()).toHaveLength(1);
          expect(savedLotteryBlock(reopened, s)).toBeNull();
          expect(lotteryBlockRecord(reopened, s)).toMatchObject({ reason: expect.stringMatching(/BOS/), resolvedAt: date });
          expect(reopened.db.select().from(saveMeta).get()!.settings.keepOther).toBe(1);
        } finally { await app.close(); reopened.close(); }
      }
    } finally { unlinkSync(path); rmdirSync(dir); }
  });

  it('rolls back result and positions if the announcement cannot be written', () => {
    const { save, s, date } = fixture();
    save.db.insert(inboxMessage).values({ id: `lottery-${s}`, date, category: 'LEAGUE', from: 'Test', subject: 'Conflict', body: '', actions: [], read: false, resolved: false }).run();
    expect(() => progressDraftLottery(save, date)).toThrow();
    expect(save.db.select().from(lotteryResult).all()).toHaveLength(0);
    expect(save.db.select().from(draftPick).all().every((p) => p.resolvedPickNumber === null)).toBe(true);
  });

  it('serves the saved order through the API after startup catchup', async () => {
    const { save, s, date } = fixture();
    save.db.update(saveMeta).set({ currentDate: date }).run();
    const app = buildApp(save);
    try {
      const changesBefore = save.sqlite.prepare('SELECT total_changes() AS n').get();
      const response = await app.inject({ method: 'GET', url: '/api/draft-lottery' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ season: s, draftYear: s + 1, status: 'COMPLETE' });
      expect(response.json().firstRound).toHaveLength(30);
      expect((await app.inject({ method: 'GET', url: '/api/draft-lottery' })).json()).toEqual(response.json());
      expect(save.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changesBefore);
    } finally { await app.close(); }
  });

  it('catches up a completed disk save and preserves the draw across closing and reopening', async () => {
    const { save, s } = fixture();
    save.db.update(saveMeta).set({ currentDate: `${s + 1}-06-10` }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).run();
    save.db.insert(playoffSeries).values({ id: `${s}-FINALS`, season: s, round: 'FINALS', highSeedTeamId: 'BOS', lowSeedTeamId: 'LAL', bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 1, winnerTeamId: 'BOS' }).run();
    const dir = mkdtempSync(join(tmpdir(), 'nba-lottery-'));
    const path = join(dir, 'completed.sqlite');
    await save.sqlite.backup(path);
    let reopened = openSaveDb(path);
    let app = buildApp(reopened);
    try {
      const before = (await app.inject({ method: 'GET', url: '/api/draft-lottery' })).json();
      expect(before.status).toBe('COMPLETE');
      const advance = (await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'month' } })).json();
      expect(advance.stoppedReason).toBe('SEASON_COMPLETE');
      expect(advance.daysAdvanced).toBe(0);
      await app.close();
      reopened.close();
      reopened = openSaveDb(path);
      app = buildApp(reopened);
      expect((await app.inject({ method: 'GET', url: '/api/draft-lottery' })).json()).toEqual(before);
      expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.id, `lottery-${s}`)).all()).toHaveLength(1);
    } finally {
      await app.close();
      reopened.close();
      unlinkSync(path);
      rmdirSync(dir);
    }
  });
});
