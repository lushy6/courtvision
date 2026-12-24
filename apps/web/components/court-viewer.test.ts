import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CourtViewer, formatClock, formatShotClock } from './court-viewer';
import { GameTabs } from './game-tabs';

describe('CourtViewer Component', () => {
  it('formats clock and shot clock values properly', () => {
    expect(formatClock(7200)).toBe('12:00');
    expect(formatClock(600)).toBe('1:00');
    expect(formatClock(590)).toBe('0:59');
    expect(formatClock(45)).toBe('0:04');
    expect(formatClock(0)).toBe('0:00');

    expect(formatShotClock(240)).toBe('24.0');
    expect(formatShotClock(140)).toBe('14.0');
    expect(formatShotClock(45)).toBe('4.5');
    expect(formatShotClock(0)).toBe('0.0');
  });

  it('renders all four discrete zones (RIM, PAINT, MID, THREE) with labels', () => {
    const html = renderToStaticMarkup(
      createElement(CourtViewer, {
        homeName: 'Harbors',
        awayName: 'Heat',
        homeScore: 45,
        awayScore: 40,
        period: 2,
        clockDs: 3600,
        shotClockDs: 180,
        possessionTeamId: 'BOS',
        homeTeamId: 'BOS',
        awayTeamId: 'MIA',
      }),
    );

    // Scoreboard
    expect(html).toContain('45');
    expect(html).toContain('40');
    expect(html).toContain('Harbors');
    expect(html).toContain('Heat');
    expect(html).toContain('Q2');
    expect(html).toContain('6:00');
    expect(html).toContain('18.0');

    // Possession arrow
    expect(html).toContain('POSS ▶');

    // All 4 zones present
    expect(html).toContain('data-testid="zone-rim"');
    expect(html).toContain('data-testid="zone-paint"');
    expect(html).toContain('data-testid="zone-mid"');
    expect(html).toContain('data-testid="zone-three"');

    // The court itself carries no zone text labels
    for (const text of ['>RIM<', '>PAINT<', '>MID-RANGE<', '>3-POINT<']) expect(html).not.toContain(text);

    // Mandatory zone approximation label
    expect(html).toContain('Zone representation (discrete engine zones: Rim, Paint, Mid-range, Three; locations are zone approximations)');
  });

  it('highlights made shot with green active class and callout banner', () => {
    const html = renderToStaticMarkup(
      createElement(CourtViewer, {
        homeName: 'Harbors',
        awayName: 'Heat',
        homeScore: 50,
        awayScore: 40,
        period: 3,
        clockDs: 2400,
        shotClockDs: 240,
        possessionTeamId: 'MIA',
        homeTeamId: 'BOS',
        awayTeamId: 'MIA',
        lastShot: {
          teamId: 'BOS',
          shooterName: 'Pax Ashvale',
          zone: 'THREE',
          made: true,
          points: 3,
        },
      }),
    );

    expect(html).toContain('court-zone-active-made');
    expect(html).toContain('shot-made');
    expect(html).toContain('MADE (3 PTS)');
    expect(html).toContain('Pax Ashvale');
    expect(html).toContain('THREE');
    expect(html).toContain('◀ POSS');
  });

  it('highlights missed shot with red active class and callout banner', () => {
    const html = renderToStaticMarkup(
      createElement(CourtViewer, {
        homeName: 'Harbors',
        awayName: 'Heat',
        homeScore: 50,
        awayScore: 42,
        period: 3,
        clockDs: 2000,
        shotClockDs: 140,
        possessionTeamId: 'BOS',
        homeTeamId: 'BOS',
        awayTeamId: 'MIA',
        lastShot: {
          teamId: 'MIA',
          shooterName: 'Quill Ashvale',
          zone: 'PAINT',
          made: false,
          points: 0,
        },
      }),
    );

    expect(html).toContain('court-zone-active-miss');
    expect(html).toContain('shot-missed');
    expect(html).toContain('MISSED');
    expect(html).toContain('Quill Ashvale');
    expect(html).toContain('PAINT');
  });

  it('GameTabs renders court viewer tab alongside box score and play-by-play', () => {
    const html = renderToStaticMarkup(
      createElement(GameTabs, {
        boxContent: createElement('div', { id: 'box-test' }, 'Box Content'),
        pbpState: { status: 'empty' },
        courtContent: createElement('div', { id: 'court-test' }, 'Court Content'),
      }),
    );

    expect(html).toContain('tab-box');
    expect(html).toContain('tab-court');
    expect(html).toContain('tab-pbp');
    expect(html).toContain('Court viewer');
    expect(html).toContain('panel-court');
    expect(html).toContain('Court Content');
  });
});
