import { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';
import { bigBoard, inboxMessage, lotteryResult, openSaveDb, saveMeta, tradeOffer } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { frontOfficeTasks } from '../frontOffice/rotationReview.js';
import { refreshMediaFeed } from '../media/feed.js';
import { advanceOffseason, preflightOffseasonDay } from '../offseason/calendar.js';
import { publishDraftRumors } from './rumors.js';
import { cleanup, fixture, track, USER } from './testFixture.js';

afterEach(cleanup);
const dates = buildLeagueCalendar(2026).keyDates;
const draftDone = (_save: unknown, year: number) => ({ year, complete: true, unresolvedPickIds: [] });

it('publishes lottery rumors only after the lottery and public class, using resolved open picks', () => {
  const save = fixture({ pending: [1] });
  save.db.update(saveMeta).set({ currentDate: dates.draftLottery }).run();
  publishDraftRumors(save, 2026, dates.draftLottery, dates);
  expect(frontOfficeTasks(save).draftRumors).toEqual([]);

  save.db.update(bigBoard).set({ date: dates.draftLottery }).run();
  publishDraftRumors(save, 2026, addDays(dates.draftLottery, -1), dates);
  expect(frontOfficeTasks(save).draftRumors).toEqual([]);
  publishDraftRumors(save, 2026, dates.draftLottery, dates);
  const reports = frontOfficeTasks(save).draftRumors;
  expect(reports).toHaveLength(2);
  expect(reports).toEqual(expect.arrayContaining([
    expect.objectContaining({ author: 'Draft Desk', date: dates.draftLottery, text: expect.stringContaining('at No. 2?'), href: '/teams/T01/picks' }),
    expect.objectContaining({ author: 'Draft Desk', date: dates.draftLottery, text: expect.stringContaining('at No. 3?'), href: `/teams/${USER}/picks` }),
  ]));
  const before = save.sqlite.serialize();
  publishDraftRumors(save, 2026, dates.draftLottery, dates);
  expect(save.sqlite.serialize()).toEqual(before);
  expect(save.db.select().from(tradeOffer).all()).toEqual([]);
});

it('publishes draft-week rumors through offseason advancement, preserves them on reopen and retires them after draft night', () => {
  const save = fixture({ financials: 'scale' });
  const draftWeek = addDays(dates.draftNight1, -7);
  save.db.update(bigBoard).set({ date: dates.draftLottery }).run();
  save.db.update(saveMeta).set({ currentDate: addDays(draftWeek, -1) }).run();
  publishDraftRumors(save, 2026, dates.draftLottery, dates);
  const early = frontOfficeTasks(save).draftRumors;
  expect(early).toHaveLength(2);
  preflightOffseasonDay(save, draftDone);
  expect(frontOfficeTasks(save).draftRumors).toEqual(early);
  expect(advanceOffseason(save, draftDone, 'day')).toMatchObject({ to: draftWeek, stoppedReason: 'COMPLETED' });
  const reports = frontOfficeTasks(save).draftRumors;
  expect(reports).toHaveLength(4);
  expect(reports.slice(0, 2).every(r => r.date === draftWeek)).toBe(true);
  expect(reports[0]?.id).not.toBe(early[0]?.id);
  expect(refreshMediaFeed(save).posts.filter(p => p.topic === 'DRAFT_RUMOR')).toHaveLength(4);
  const reopened = track(openSaveDb(save.sqlite.serialize()));
  expect(frontOfficeTasks(reopened).draftRumors).toEqual(reports);
  reopened.db.update(saveMeta).set({ currentDate: addDays(dates.draftNight2, 1) }).run();
  expect(frontOfficeTasks(reopened).draftRumors).toEqual([]);
  expect(reopened.db.select().from(inboxMessage).where(eq(inboxMessage.from, 'Draft Desk')).all()).toHaveLength(4);
});

it('waits for a saved lottery before speculating about pick ownership', () => {
  const save = fixture();
  save.db.delete(lotteryResult).run();
  publishDraftRumors(save, 2026, dates.draftNight1, dates);
  expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.from, 'Draft Desk')).all()).toEqual([]);
});
