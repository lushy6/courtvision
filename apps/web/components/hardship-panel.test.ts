import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HardshipViewDto } from '@nba/server/api';
import { describe, expect, it, vi } from 'vitest';
import { HardshipPanel } from './hardship-panel';

vi.mock('../lib/hardship-actions', () => ({ signHardshipAction: vi.fn() }));

const p = (id: string, qualifies: boolean, missedGames: number) => ({ playerId: id, name: `Player ${id}`, injuryId: `i-${id}`, status: 'Out', slotType: 'STANDARD',
  dateOccurred: '2026-11-01', expectedReturn: '2026-12-15', missedGames, qualifies, reasons: qualifies ? [] : ['Missed 1 of 3 consecutive games so far.'] });
const data = {
  teamId: 'BOS', date: '2026-11-08',
  capacity: { standard: 15, standardMax: 15, twoWay: 2, twoWayMax: 3, hardship: 0 },
  eligibility: { teamId: 'BOS', date: '2026-11-08', windowOpen: true, windowReason: null, qualifying: 4, occupied: 0, reserved: 0, grantsAvailable: 1,
    note: 'CourtVision model of the Commissioner’s discretionary approval (By-Laws §6.08): one grant per qualifying player beyond three.',
    players: [p('a', true, 3), p('b', true, 4), p('c', true, 3), p('d', true, 5), p('e', false, 1)] },
  deals: [{ authorizationId: 'auth', requestId: 'r', teamId: 'BOS', season: 2026, date: '2026-11-02', playerId: 'x', contractId: 'k1', termStart: '2026-11-02', termEnd: '2026-11-11',
    termDays: 10, pay: 66_000, capCharge: 66_000, leagueReimbursement: 0, name: 'Dated Guy', status: 'ACTIVE', source: 'COURTVISION_DATED' }],
  unresolvedTenDays: [{ contractId: 'imp', playerId: 'y', teamId: 'BOS', type: 'TEN_DAY', name: 'Imported Guy', reason: 'Imported 10-day without a sourced start or end date: expiry unresolved (no date is invented).', source: 'IMPORTED_UNDATED' }],
  candidates: [
    { playerId: 'v', name: 'Vet Free', overall: 64, ok: true, yos: 8, term: { start: '2026-11-08', end: '2026-11-17', days: 10, expiresOn: '2026-11-18' }, pay: 180_000, capCharge: 120_000, leagueReimbursement: 60_000, salaryAfter: 1, sources: [] },
    { playerId: 'n', name: 'No Go', overall: 50, ok: false, code: 'TEN_DAY_LIMIT', reason: 'A team may sign the same player to at most two 10-day contracts in a season (CBA II §9(c)).' },
  ],
} as unknown as HardshipViewDto;

describe('roster hardship panel', () => {
  it('shows grants, absences, term, gross pay, cap charge and reimbursement, and separates imported terms', () => {
    const html = renderToStaticMarkup(createElement(HardshipPanel, { data }));
    expect(html).toContain('id="hardship"');
    expect(html).toContain('Qualifying absences · 4 counted, 4 needed');
    expect(html).toContain('missed 4 straight');
    expect(html).toContain('$180,000');
    expect(html).toContain('$120,000');
    expect(html).toContain('$60,000');
    expect(html).toContain('Sign Vet Free to a hardship 10-day contract');
    expect(html).toContain('at most two 10-day contracts');
    expect(html).toContain('dated by CourtVision');
    expect(html).toContain('Imported 10-day deals (term unknown)');
    expect(html).toContain('Commissioner');
  });
});
