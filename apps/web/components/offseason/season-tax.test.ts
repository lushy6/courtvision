import type { SeasonTaxDto } from '@nba/server/api';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SeasonTaxPanel } from './season-tax';

const team = (teamId: string, o: Partial<SeasonTaxDto['teams'][number]> = {}): SeasonTaxDto['teams'][number] => ({
  teamId, booksDate: '2027-04-11', booksGameId: 'g', salary: 150_000_000, isRepeater: false, taxpayerHistory: [false, false, false, false],
  taxBill: 0, belowFloor: false, floorShortfall: 0, floorShortfallUnpaid: 0, distributionReceived: 0, apronStatus: 'NONE', ...o,
});
const base: SeasonTaxDto = {
  season: 2026, status: 'ASSESSED', date: '2027-04-11', reason: null, conventions: ['GAME: the distribution uses the full 50% "up to" maximum.'],
  financials: { floor: 148_465_000, tax: 200_428_000, taxBracketSize: 5_000_000, projected: false }, historyBasis: {},
  payrollThresholds: { cap: 164_961_000, tax: 200_428_000, apron1: 209_000_000, apron2: 222_000_000 },
  distribution: { totalProceeds: 10_000_000, declaredPool: 5_000_000, recipients: ['BKN'], perTeam: 5_000_000, distributed: 5_000_000, roundingRetained: 0, leagueRetained: 5_000_000 },
  userTeam: null, teams: [team('BKN', { teamName: 'Brooklyn Ironworks', distributionReceived: 5_000_000 }),
    team('NYK', { teamName: 'New York Sentinels', salary: 210_000_000, taxBill: 10_000_000, isRepeater: true, apronStatus: 'FIRST_APRON' })],
};

describe('season tax panel', () => {
  it('renders nothing before the season closes', () => {
    expect(renderToStaticMarkup(createElement(SeasonTaxPanel, { tax: null }))).toBe('');
  });

  it('shows the managed team\'s bill, shortfall payees, sortable league standings and labelled conventions', () => {
    const html = renderToStaticMarkup(createElement(SeasonTaxPanel, { tax: { ...base, userTeam: { ...team('NYK', { salary: 140_000_000, belowFloor: true, floorShortfall: 8_465_000 }),
      shortfallPayments: [{ playerId: 'p1', name: 'Test Player', amount: 8_465_000 }] } } }));
    expect(html).toContain('Below the salary floor.');
    expect(html).toContain('Floor shortfall paid');
    expect(html).toContain('Test Player');
    expect(html).toContain('Repeater');
    expect(html).toContain('Above the First Apron');
    expect(html).toContain('Under the tax line');
    expect(html).toContain('<details class="pick-rights-detail"><summary>League totals and thresholds</summary>');
    expect(html).toContain('<details class="pick-rights-detail"><summary>How it works</summary>');
    expect(html).toContain('Eligible teams split half the tax collected.');
    expect(html).toMatch(/<details class="mt-3 text-xs text-muted"><summary[^>]*>Full calculation notes<\/summary>.*the distribution uses the full 50%/);
    expect(html).toContain('aria-sort="descending"');
    expect(html).toContain('data-user-team="true"');
    expect(html).toContain('New York Sentinels');
    expect(html).toContain('/team-logos/NYK.svg');
    expect(html).toContain('payroll:');
    expect(html.indexOf('New York Sentinels')).toBeLessThan(html.indexOf('Brooklyn Ironworks'));
  });

  it('explains an unavailable assessment and that nothing was charged', () => {
    const html = renderToStaticMarkup(createElement(SeasonTaxPanel, { tax: { ...base, status: 'UNAVAILABLE', reason: '2 team(s) have no books.', distribution: null, teams: [] } }));
    expect(html).toContain('Not assessed');
    expect(html).toContain('2 team(s) have no books.');
    expect(html).toContain('No tax was charged, distributed or paid');
  });
});
