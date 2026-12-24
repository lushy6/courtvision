import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PlayEvent } from '@nba/engine';
import type { PlayByPlayDto } from '@nba/server/api';
import { GameTabs } from './game-tabs';
import { formatClock, periodName, PlayByPlayView, readablePlay } from './play-by-play';

describe('Play-by-play UI presentation and states', () => {
  it('formats engine event labels while preserving player names', () => {
    expect(readablePlay('Pax Ashvale scores FREE_THROW after FOUL_SHOOTING')).toBe('Pax Ashvale scores free throw after foul shooting');
  });
  it('formats clocks and period labels consistently', () => {
    expect(periodName(1)).toBe('Q1');
    expect(periodName(4)).toBe('Q4');
    expect(periodName(5)).toBe('OT1');
    expect(periodName(6)).toBe('OT2');

    expect(formatClock(7200)).toBe('12:00');
    expect(formatClock(600)).toBe('1:00');
    expect(formatClock(590)).toBe('0:59');
    expect(formatClock(45)).toBe('0:04');
    expect(formatClock(0)).toBe('0:00');
  });

  it('renders loading state with accessible status indicator', () => {
    const html = renderToStaticMarkup(createElement(PlayByPlayView, { state: { status: 'loading' } }));
    expect(html).toContain('Loading play-by-play events...');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it('renders unavailable state honestly for older saves', () => {
    const html = renderToStaticMarkup(createElement(PlayByPlayView, {
      state: { status: 'unavailable', message: 'Play-by-play is unavailable for game game-old-123' },
    }));
    expect(html).toContain('Play-by-play is unavailable for game game-old-123');
    expect(html).toContain('role="status"');
  });

  it('renders replay mismatch state with an alert and danger styling', () => {
    const html = renderToStaticMarkup(createElement(PlayByPlayView, {
      state: { status: 'mismatch', message: 'Replay verification mismatch: regenerated score 102-99 does not match saved 100-99' },
    }));
    expect(html).toContain('Replay verification mismatch');
    expect(html).toContain('role="alert"');
    expect(html).toContain('danger');
    expect(html).not.toContain('<table'); // Must never expose events on mismatch
  });

  it('renders empty state when no events exist', () => {
    const html = renderToStaticMarkup(createElement(PlayByPlayView, { state: { status: 'empty' } }));
    expect(html).toContain('No play-by-play events recorded for this game.');
    expect(html).toContain('role="status"');
  });

  it('renders full game events with periods, monotonic clocks, scores, and period filters', () => {
    const makeEvent = (index: number, period: number, clockDs: number, teamId: string, desc: string, away: number, home: number): PlayEvent => ({
      index,
      period,
      clockDs,
      shotClockDs: 240,
      type: 'SHOT',
      teamId,
      points: 2,
      homeScore: home,
      awayScore: away,
      description: desc,
    });

    const events: PlayEvent[] = [
      makeEvent(0, 1, 7200, 'BOS', 'Opening tip won by BOS', 0, 0),
      makeEvent(1, 1, 7050, 'BOS', 'Pax Ashvale makes 26-foot 3pt jumper', 0, 3),
      makeEvent(2, 1, 6800, 'NYK', 'Lucan Ashvale makes 12-foot pullup', 2, 3),
      makeEvent(3, 2, 7200, 'NYK', 'Start of 2nd quarter', 2, 3),
      makeEvent(4, 2, 6900, 'BOS', 'Orrin Ashvale dunk', 2, 5),
      makeEvent(5, 5, 3000, 'BOS', 'Start of 1st Overtime', 105, 105),
      makeEvent(6, 5, 2750, 'NYK', 'Fenn Belcroft corner 3pt', 108, 105),
    ];

    const dto: PlayByPlayDto = {
      gameId: 'game-pbp-test',
      periods: 5,
      homeTeamId: 'BOS',
      awayTeamId: 'NYK',
      events,
    };

    const html = renderToStaticMarkup(createElement(PlayByPlayView, { state: { status: 'success', data: dto } }));

    // Filter controls
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Filter events by period"');
    expect(html).toContain('All periods (7)');
    expect(html).toContain('Q1 (3)');
    expect(html).toContain('Q2 (2)');
    expect(html).toContain('OT1 (2)');

    // Table structure
    expect(html).toContain('<table');
    expect(html).toContain('Play-by-play events in chronological game order');
    expect(html).toContain('Period</th>');
    expect(html).toContain('Clock</th>');
    expect(html).toContain('Team</th>');
    expect(html).toContain('Score</th>');
    expect(html).toContain('Play description</th>');

    // Event contents
    expect(html).toContain('Pax Ashvale makes 26-foot 3pt jumper');
    expect(html).toContain('Lucan Ashvale makes 12-foot pullup');
    expect(html).toContain('Fenn Belcroft corner 3pt');
    expect(html).toContain('11:45'); // 7050 ds -> 11:45
    expect(html).toContain('0–3');
    expect(html).toContain('108–105');
  });

  it('paginates long event streams for smooth performance', () => {
    // Generate 75 events (exceeds PAGE_SIZE of 50)
    const events: PlayEvent[] = Array.from({ length: 75 }, (_, i) => ({
      index: i,
      period: 1,
      clockDs: Math.max(0, 7200 - i * 90),
      shotClockDs: 200,
      type: 'SHOT',
      teamId: i % 2 === 0 ? 'BOS' : 'LAL',
      points: 2,
      homeScore: i,
      awayScore: i,
      description: `Play event #${i + 1} description`,
    }));

    const dto: PlayByPlayDto = {
      gameId: 'paged-game',
      periods: 4,
      homeTeamId: 'BOS',
      awayTeamId: 'LAL',
      events,
    };

    const html = renderToStaticMarkup(createElement(PlayByPlayView, { state: { status: 'success', data: dto } }));

    // Page 1 should contain first 50 events
    expect(html).toContain('Play event #1 description');
    expect(html).toContain('Play event #50 description');
    expect(html).not.toContain('Play event #51 description');

    // Pagination controls
    expect(html).toContain('role="navigation"');
    expect(html).toContain('Showing 1–50 of 75 events');
    expect(html).toContain('Page 1 of 2');
    expect(html).toContain('disabled=""'); // Previous button disabled on page 1
  });

  it('renders GameTabs with accessible ARIA tablist and switches panels', () => {
    const boxContent = createElement('div', { id: 'test-box-content' }, 'Box score content');
    const pbpState = { status: 'empty' as const };

    const html = renderToStaticMarkup(createElement(GameTabs, { boxContent, pbpState }));

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('id="tab-box"');
    expect(html).toContain('id="tab-pbp"');
    expect(html).toContain('aria-controls="panel-box"');
    expect(html).toContain('aria-controls="panel-pbp"');
    expect(html).toContain('id="panel-box"');
    expect(html).toContain('id="panel-pbp"');
    expect(html).toContain('Box score content');
  });
});
