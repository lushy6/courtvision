import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TwoWayConversionViewDto } from '@nba/server/api';
import { describe, expect, it, vi } from 'vitest';
import { TwoWayConversionPanel } from './two-way-conversion-panel';

vi.mock('../lib/two-way-actions', () => ({ convertUnilateralAction: vi.fn(), previewNegotiatedAction: vi.fn(), offerNegotiatedAction: vi.fn(), withdrawNegotiatedAction: vi.fn() }));

const unilateral = { expectedVersion: 'v', originalTerm: [{ season: 2026, baseSalary: 678_882, guaranteeType: 'NONE', guaranteeAmount: 0 }],
  quote: { ok: true, blockers: [], currentSeason: { standardPay: 2_449_421, twoWayPay: 0 } }, payroll: { teamSalaryBefore: 168_000_000, teamSalaryAfter: 170_449_421 } };
const data = {
  mechanisms: ['CAP_ROOM', 'NT_MLE', 'MINIMUM'],
  contracts: [
    { contractId: 'a', playerId: 'pa', name: 'Open Guy', yos: 2, unilateral, refusal: null, offers: [] },
    { contractId: 'b', playerId: 'pb', name: 'Pending Guy', yos: 0, unilateral, refusal: null,
      offers: [{ id: 'negconv-b-1', status: 'PENDING', terms: { mechanism: 'NT_MLE', years: 2, firstYearSalary: 5_000_000, raisePct: 0.05 }, salaries: [5_000_000, 5_250_000] }] },
  ],
  recent: [{ id: 'negconv-c-1', name: 'Done Guy', status: 'REJECTED', decidedDate: '2026-11-02', explanation: 'Done Guy declined: the offer is below what he wants.' }],
} as unknown as TwoWayConversionViewDto;

describe('two-way conversion panel', () => {
  it('offers both paths, shows a pending offer with withdraw, and lists answers', () => {
    const html = renderToStaticMarkup(createElement(TwoWayConversionPanel, { data }));
    expect(html).toContain('id="two-way"');
    expect(html).toContain('Convert Open Guy on his current terms');
    expect(html).toContain('Standard salary this season');
    expect(html).toContain('$2,449,421');
    expect(html).toContain('$168.0M → $170.4M');
    expect(html).toContain('Negotiate a new contract');
    expect(html).toContain('Offer pending: 2 yr, $5,000,000 first year (Non-taxpayer MLE)');
    expect(html).toContain('Withdraw offer');
    expect(html).toContain('Done Guy declined');
  });

  it('associates the roster-limit reason with the blocked conversion and keeps negotiation available', () => {
    const reason = 'The team already has 15 of 15 standard contracts.';
    const contract = data.contracts[0]!;
    const term = contract.unilateral!;
    const blocked = { ...contract, unilateral: { ...term, quote: { ...term.quote, ok: false, blockers: [{ detail: reason }] } } } as typeof contract;
    const html = renderToStaticMarkup(createElement(TwoWayConversionPanel, { data: { ...data, contracts: [blocked] } }));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-describedby="conversion-blocked-a"/);
    expect(html).toContain('id="conversion-blocked-a"');
    expect(html).toContain(reason);
    expect(html).toMatch(/<button[^>]*aria-expanded="false">Negotiate a new contract/);
  });
});
