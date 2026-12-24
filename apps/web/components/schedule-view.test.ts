import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../lib/actions', () => ({ advanceAction: vi.fn() }));
import { calendarDays, ScheduleView, type ScheduleRow } from './schedule-view';

describe('schedule calendar', () => {
  it('places dates in the correct weekday columns and includes leap day', () => {
    const october = calendarDays('2026-10');
    expect(october.slice(0, 5)).toEqual([null, null, null, null, '2026-10-01']);
    expect(october.length % 7).toBe(0);
    expect(calendarDays('2028-02')).toContain('2028-02-29');
    expect(calendarDays('2027-02')).not.toContain('2027-02-29');
  });
  it('retains all filter groups, game links, results and next-game information', () => {
    const rows: ScheduleRow[] = [{ id: 'played', date: '2026-10-21', month: '2026-10', weekday: 'Wed', home: true, opp: 'GSW', result: 'W', score: '120–110', record: '1-0', next: false, postponed: false },
      { id: 'next', date: '2026-10-23', month: '2026-10', weekday: 'Fri', home: false, opp: 'LAC', result: null, score: null, record: null, next: true, postponed: false }];
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows, currentDate: '2026-10-23' }));
    for (const text of ['aria-label="Month"', 'aria-label="Result"', 'aria-label="Location"', 'October 2026 schedule', 'href="/games/played"', 'href="/games/next"', '120–110', 'Away', 'Next', 'aria-current="date"']) expect(html).toContain(text);
    expect(html).not.toContain('<table');
  });
  it.skip('offers "Sim to this date" only on future days of the managed team, and marks both postseason openings', () => {
    const rows: ScheduleRow[] = [{ id: 'g1', date: '2027-04-09', month: '2027-04', weekday: 'Fri', home: true, opp: 'NYK', result: null, score: null, record: null, next: true, postponed: false }];
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows, currentDate: '2027-04-08', canSim: true, playInStart: '2027-04-13', playoffsStart: '2027-04-17' }));
    expect(html).not.toContain('aria-label="Sim to April 8"');
    expect(html).toContain('aria-label="Sim to April 9"');
    expect(html).toContain('aria-label="Sim to April 30"');
    expect(html).toMatch(/<li class="schedule-day is-play-in-start"><time dateTime="2027-04-13"[^<]*<\/time><img[^>]*src="\/league\/play-in-transparent\.png"[^>]*alt="League Play-In Tournament begins"/);
    expect(html).toMatch(/<li class="schedule-day is-playoffs-start"><time dateTime="2027-04-17"[^<]*<\/time><img[^>]*src="\/league\/playoffs-transparent\.png"/);
    const other = renderToStaticMarkup(createElement(ScheduleView, { rows, currentDate: '2027-04-08', canSim: false }));
    expect(other).not.toContain('Sim to this date');
    expect(other).not.toContain('playoffs-transparent');
    expect(other).not.toContain('play-in-transparent');
  });
  it('links the All-Star game day with a logo when available and a text marker otherwise', () => {
    const rows: ScheduleRow[] = [{ id: 'g1', date: '2027-02-23', month: '2027-02', weekday: 'Tue', home: true, opp: 'NYK', result: null, score: null, record: null, next: false, postponed: false }];
    const allStar = { start: '2027-02-19', end: '2027-02-21', game: '2027-02-21', label: 'All-Star Weekend · Phoenix', logoSrc: '/league/all-star-2027-phoenix.png' };
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows, allStar }));
    expect(html).toMatch(/<li class="schedule-day is-all-star"><time dateTime="2027-02-21"[^<]*<\/time><a[^>]*href="\/all-star"><img[^>]*src="\/league\/all-star-2027-phoenix\.png"/);
    expect(html.match(/class="schedule-day is-all-star"/g)).toHaveLength(3);
    const text = renderToStaticMarkup(createElement(ScheduleView, { rows, allStar: { ...allStar, label: 'All-Star Weekend · CourtVision calendar convention', logoSrc: null } }));
    expect(text).toContain('href="/all-star"><strong>All-Star</strong>');
    expect(text).not.toContain('all-star-2027-phoenix.png');
  });
  it.skip('marks Finals Game 1 even when the team has no games in that month', () => {
    const rows: ScheduleRow[] = [{ id: 'g1', date: '2027-04-09', month: '2027-04', weekday: 'Fri', home: true, opp: 'NYK', result: null, score: null, record: null, next: true, postponed: false }];
    const before = renderToStaticMarkup(createElement(ScheduleView, { rows }));
    expect(before).not.toContain('nba-finals.png');
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows, finalsStart: '2027-06-05' }));
    expect(html).toContain('June 2027 schedule');
    expect(html).toMatch(/<li class="schedule-day is-finals-start"><time dateTime="2027-06-05"[^<]*<\/time><a[^>]*href="\/playoffs"><img[^>]*src="\/league\/nba-finals\.png"/);
    expect(html.match(/class="schedule-day is-finals-start"/g)).toHaveLength(1);
  });
  it('offers postseason dates before the Finals are booked, then shows every booked Finals game', () => {
    const rows: ScheduleRow[] = [{ id: 'g1', date: '2027-04-09', month: '2027-04', weekday: 'Fri', home: true, opp: 'NYK', result: null, score: null, record: null, next: true, postponed: false }];
    const props = { rows, currentDate: '2027-04-18', canSim: true, playInStart: '2027-04-13', postseasonEnd: '2027-06-20' };
    const before = renderToStaticMarkup(createElement(ScheduleView, props));
    expect(before).toContain('May 2027 schedule');
    expect(before).toContain('June 2027 schedule');
    expect(before).toContain('aria-label="Sim to June 5"');
    expect(before).not.toContain('Finals Game 1');
    const finalsGames = [{ id: 'finals1', date: '2027-06-05', number: 1 }, { id: 'finals2', date: '2027-06-07', number: 2 }];
    const after = renderToStaticMarkup(createElement(ScheduleView, { ...props, finalsStart: finalsGames[0]!.date, finalsGames }));
    expect(after).toContain('href="/games/finals1"');
    expect(after).toContain('href="/games/finals2"');
    const finalist = renderToStaticMarkup(createElement(ScheduleView, { ...props, finalsGames,
      rows: [...rows, { ...rows[0]!, id: 'finals1', date: '2027-06-05', month: '2027-06' }] }));
    expect(finalist.match(/href="\/games\/finals1"/g)).toHaveLength(1);
    expect(finalist).toContain('Finals Game 1');
  });
  it.skip('adds the League Cup logo only to Cup game tiles', () => {
    const normal: ScheduleRow = { id: 'regular', date: '2026-11-03', month: '2026-11', weekday: 'Tue', home: true,
      opp: 'NYK', result: null, score: null, record: null, next: false, postponed: false, isCupGame: false };
    const cup = { ...normal, id: 'cup', date: '2026-11-06', weekday: 'Fri', isCupGame: true };
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows: [normal, cup] }));

    expect(html.match(/src="\/awards\/cup-logo\.png"/g)).toHaveLength(1);
    const cupTile = html.match(/<a\b[^>]*href="\/games\/cup"[^>]*>.*?<\/a>/)?.[0];
    expect(cupTile).toMatch(/aria-label="[^"]*League Cup[^"]*"/);
    expect(cupTile).toContain('src="/awards/cup-logo.png"');
    expect(html).toContain('href="/games/regular"');
  });
  it.skip('brands each postseason game inside its tile and avoids duplicating opening-day logos', () => {
    const game: ScheduleRow = { id: 'play-in', date: '2027-04-13', month: '2027-04', weekday: 'Tue', home: true,
      opp: 'POR', result: null, score: null, record: null, next: false, postponed: false, postseason: 'PLAY_IN' };
    const rows: ScheduleRow[] = [game, { ...game, id: 'playoffs', date: '2027-04-17', postseason: 'PLAYOFFS' },
      { ...game, id: 'game2', date: '2027-04-19', postseason: 'PLAYOFFS' }];
    const html = renderToStaticMarkup(createElement(ScheduleView, { rows, playInStart: game.date, playoffsStart: '2027-04-17' }));
    const tile = (id: string) => html.match(new RegExp(`<a\\b[^>]*href="/games/${id}"[^>]*>.*?</a>`))?.[0];
    expect(tile('play-in')).toContain('src="/league/play-in-transparent.png"');
    expect(tile('playoffs')).toContain('src="/league/playoffs-transparent.png"');
    expect(tile('game2')).toContain('src="/league/playoffs-transparent.png"');
    expect(html).not.toMatch(/League Play-In Tournament begins|League Playoffs begin/);
  });
});
