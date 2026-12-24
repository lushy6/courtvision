import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TradePreview } from '@nba/server/api';
import { TradeBlockers, TradeProposal } from './proposal';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../../lib/trade-actions', () => ({ commitTradeAction: vi.fn(), validateTradeAction: vi.fn() }));

describe('trade proposal evidence guidance', () => {
  it('distinguishes new-save history from older saves and separate in-season accumulation', () => {
    const html = renderToStaticMarkup(createElement(TradeProposal, { rosters: [], picks: [] }));
    expect(html).toContain('New saves with usable prior-season public stats and BPM can support trade acceptance.');
    expect(html).toContain('Older saves without that historical evidence remain unavailable unless usable current-season evidence is present.');
    expect(html).toContain('In-season stats accumulation remains separate work; current-season evidence takes precedence when present.');
    expect(html).toContain('Confirming a proposal cannot supply acceptance.');
    expect(html).toContain('each CPU participant using its own incoming and outgoing assets');
    expect(html).not.toContain('two-team only for now');
    expect(html).not.toContain('unavailable in all real saves');
  });
  it('explains that protected picks never move outright and claim mode is offered only after server validation', () => {
    const html = renderToStaticMarkup(createElement(TradeProposal, { rosters: [], picks: [] }));
    expect(html).toContain('Protected picks cannot move outright.');
    expect(html).toContain('offers to transfer the whole claim with its recorded terms');
    expect(html).not.toContain('Conditional claim available');
  });
  it('labels the pre-execution draft return as cancellation without changing its destination', () => {
    const html = renderToStaticMarkup(createElement(TradeProposal, { rosters: [], picks: [], returnToDraft: true }));
    expect(html).toContain('href="/draft/room"');
    expect(html).toContain('Cancel trade and return to Draft Room');
  });

});

describe('trade blockers', () => {
  it('summarizes repeated first-round rules and keeps each explanation under closed details', () => {
    const preview: TradePreview = {
      version: 'test', date: '2027-01-01', season: 2026, committable: false,
      validation: { legal: false, teams: {}, violations: [
        { code: 'ROSTER_OVER_MAX', teamId: 'CHA', detail: '17 standard contracts (max 15)' },
        { code: 'STEPIEN_VIOLATION', teamId: 'LAL', detail: 'LAL could have no first in 2027 and 2028' },
        { code: 'STEPIEN_VIOLATION', teamId: 'CHA', detail: 'CHA could have no first in 2027 and 2028' },
        { code: 'STEPIEN_VIOLATION', teamId: 'LAL', detail: 'LAL could have no first in 2028 and 2029' },
      ] },
      blockers: [
        { code: 'CONDITIONAL_PICK_UNSUPPORTED', detail: '2030-R1-LAL cannot be assigned outright.' },
        { code: 'COUNTERPARTY_REJECTED', teamId: 'CHA', detail: 'The return is too weak.' },
        { code: 'TRADE_WINDOW_CLOSED', detail: 'The trade window has closed for this season.' },
      ],
    };
    const nameOf = (team: string) => team === 'LAL' ? 'Stars' : 'Crowns';
    const html = renderToStaticMarkup(createElement(TradeBlockers, { preview, nameOf }));
    const [overview, details] = html.split('<details');

    expect(overview?.match(/<li>/g)).toHaveLength(4);
    expect(overview).toContain('Stars and Crowns could go two drafts in a row without a first-round pick');
    expect(overview).toContain('A selected conditional pick cannot be traded outright');
    expect(overview).toContain('Crowns turned the deal down');
    expect(overview).not.toContain('2027 and 2028');
    expect(details).toContain('View details (1 more issue)');
    expect(details?.split('>')[0]).not.toContain('open');
    for (const explanation of ['17 standard contracts', 'LAL could have no first in 2027 and 2028', 'CHA could have no first in 2027 and 2028', 'LAL could have no first in 2028 and 2029', '2030-R1-LAL', 'The return is too weak', 'The trade window has closed for this season']) {
      expect(details).toContain(explanation);
    }
  });
});
