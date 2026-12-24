import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CpuOfferDto, TradePreview, TransactionHistoryDto } from '@nba/server/api';
import { offerOutcome } from '../../lib/trade-api';
import { TradeOffers } from './offers';
import { ClaimModeOffer, TradeReview } from './review';
import { TransactionHistory } from './history';

describe('trade review and persisted history presentation', () => {
  it('shows legality and persistence failures without implying authorization', () => {
    const preview: TradePreview = { version: 'v', season: 2026, date: '2026-12-20', committable: false,
      validation: { legal: true, violations: [], teams: { A: { preSalary: 100, postSalary: 120, incoming: 20, outgoing: 0, path: 'TPE', statusAfter: 'OVER_CAP_BELOW_TAX', aggregated: false, tpeCreated: 0, hardCapAfter: 'APRON1', usedTpeId: 'tpe-old' } } },
      blockers: [{ code: 'SPECIAL_SALARY_INPUTS_REQUIRED', assetId: 'p', detail: 'Missing authoritative inputs.' }] };
    const html = renderToStaticMarkup(createElement(TradeReview, { preview }));
    expect(html).toContain('Cannot commit'); expect(html).toContain('SPECIAL_SALARY_INPUTS_REQUIRED');
    expect(html).toContain('Missing authoritative inputs.'); expect(html).toContain('no effects are authorized');
    expect(html).toContain('tpe-old'); expect(html).toContain('APRON1'); expect(html).toContain('scope="col"');
    expect(html).not.toContain('Ready to commit');
  });
  it('shows a conditional claim assignment with both server outcomes, its terms and its receipt identity, never as a guaranteed first', () => {
    const preview: TradePreview = { version: 'v', season: 2026, date: '2026-12-20', committable: true, blockers: [],
      validation: { legal: true, violations: [], teams: {} },
      pickAssignments: [{ mode: 'CONDITIONAL_CLAIM', pickId: '2028-R1-T00', from: 'T01', to: 'T02', debtorTeamId: 'T00', draftYear: 2028, round: 1,
        condition: { kind: 'TOP_N', n: 4 }, fallback: 'EXTINGUISH', sourceRecordId: '2028-R1-T00', sourceDigest: 'a'.repeat(64), termsDigest: 'b'.repeat(64), sequence: 1,
        outcomes: { protectedSlots: [1, 4], retainedBy: 'T00', ifProtected: 'EXTINGUISH', conveysSlots: [5, 30], conveysTo: 'T02' } }] };
    const html = renderToStaticMarkup(createElement(TradeReview, { preview }));
    expect(html).toContain('Conditional claim assignment');
    expect(html).toContain('entire 2028 first-round entitlement on the T00 pick to T02');
    expect(html).toContain('not a guaranteed first-round pick');
    expect(html).toContain('top-4 protected, fallback EXTINGUISH');
    expect(html).toContain('Pick lands 1–4: T00 keeps it and the entitlement is extinguished');
    expect(html).toContain('Pick lands 5–30: it conveys to T02');
    expect(html).toContain('source record 2028-R1-T00, assignment sequence 1, terms bbbbbbbbbbbb');
    // No claim section without server-derived assignments.
    expect(renderToStaticMarkup(createElement(TradeReview, { preview: { version: preview.version, season: preview.season, date: preview.date, committable: preview.committable, validation: preview.validation, blockers: [] } }))).not.toContain('Conditional claim assignment');
  });
  it('offers the claim mode only for outright legs the server lists as claim-assignable', () => {
    const base: TradePreview = { version: 'v', season: 2026, date: '2026-12-20', committable: false, validation: { legal: true, violations: [], teams: {} },
      blockers: [{ code: 'CONDITIONAL_PICK_UNSUPPORTED', assetId: '2028-R1-T00', detail: 'resend with CONDITIONAL_CLAIM' }, { code: 'CONDITIONAL_PICK_UNSUPPORTED', assetId: '2029-R1-T03', detail: 'not a supported claim' }],
      claimAssignable: ['2028-R1-T00'] };
    const legs = [{ kind: 'PICK' as const, pickId: '2028-R1-T00', from: 'T01', to: 'T02' }, { kind: 'PICK' as const, pickId: '2029-R1-T03', from: 'T01', to: 'T02' }];
    const html = renderToStaticMarkup(createElement(ClaimModeOffer, { preview: base, assets: legs, onAssign: () => {} }));
    expect(html).toContain('Transfer 2028-R1-T00 as the entire conditional claim');
    expect(html).not.toContain('2029-R1-T03');
    // Nothing to offer when the server lists none, or once the leg already uses the mode.
    expect(renderToStaticMarkup(createElement(ClaimModeOffer, { preview: { version: base.version, season: base.season, date: base.date, committable: false, validation: base.validation, blockers: base.blockers }, assets: legs, onAssign: () => {} }))).toBe('');
    expect(renderToStaticMarkup(createElement(ClaimModeOffer, { preview: base, assets: [{ ...legs[0]!, assignment: 'CONDITIONAL_CLAIM' as const }], onAssign: () => {} }))).toBe('');
  });
  it('shows a pending CPU offer with its assets, explanation and Accept / Decline; closed offers have no buttons', () => {
    const offer: CpuOfferDto = { id: 'cpuoffer-2026-12-20-NYK', createdDate: '2026-12-20', proposerTeamId: 'NYK', proposerName: 'New York Sentinels', status: 'PROPOSED',
      expires: '2026-12-23', motive: 'SELL', proposal: { teams: ['NYK', 'CHI'], assets: [] },
      assets: [{ kind: 'PLAYER', id: 'p1', label: 'Veteran Guard', from: 'NYK', to: 'CHI' }, { kind: 'PLAYER', id: 'p2', label: 'Young Wing', from: 'CHI', to: 'NYK' },
        { kind: 'PICK', id: '2029-R1-CHI', label: '2029 1st-round pick (CHI)', from: 'CHI', to: 'NYK' }],
      explanation: 'The New York Sentinels are selling. It is re-checked when you accept and never executes on its own.' };
    const html = renderToStaticMarkup(createElement(TradeOffers, { offers: [offer, { ...offer, id: 'old', status: 'EXPIRED' }], userTeamId: 'CHI' }));
    expect(html).toContain('Offers from other teams'); expect(html).toContain('1 awaiting your answer');
    expect(html).toContain('You receive'); expect(html).toContain('Veteran Guard');
    expect(html).toContain('You send'); expect(html).toContain('Young Wing'); expect(html).toContain('2029 1st-round pick (CHI)');
    expect(html).toContain('never executes on its own'); expect(html).toContain('expires after');
    expect(html.match(/>Accept</g)).toHaveLength(1); expect(html.match(/>Decline</g)).toHaveLength(1);
    expect(html).toContain('Expired');
    expect(renderToStaticMarkup(createElement(TradeOffers, { offers: [], userTeamId: 'CHI' }))).toContain('No team has made you an offer yet');
  });
  it('explains every offer outcome, including a stale offer’s reason', () => {
    expect(offerOutcome({ data: { offerId: 'o', status: 'ACCEPTED', tradeId: 'trade-o' } })).toBe('Trade accepted and executed (trade-o).');
    expect(offerOutcome({ data: { offerId: 'o', status: 'REJECTED' } })).toMatch(/declined/);
    expect(offerOutcome({ data: { offerId: 'o', status: 'EXPIRED', reason: 'The trade is no longer valid (STALE_ROSTER): moved.' } }))
      .toBe('This offer can no longer be accepted. The trade is no longer valid (STALE_ROSTER): moved. Nothing was traded.');
    expect(offerOutcome({ error: 'This offer is expired.', code: 'OFFER_CLOSED', retrySameCommand: false, reasons: [] })).toBe('This offer is expired.');
  });
  it('shows an empty history explicitly', () => {
    expect(renderToStaticMarkup(createElement(TransactionHistory, { history: { ledger: [], trades: [], assets: [], playerNames: {} } }))).toContain('No transactions recorded');
  });
  it('renders historical destinations and accounting from stored rows', () => {
    const history: TransactionHistoryDto = { ledger: [{ id: 'l', transactionId: 'trade-x', seq: 0, timestamp: '2026-12-20', date: '2026-12-20', season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE', type: 'TRADE', teamId: 'A', teamIds: ['A', 'B'], playerIds: ['historic-player'], pickIds: [], salaryDelta: -100, cashDelta: 50, exceptionUsed: null, hardCapTriggered: 'APRON1', tradeId: 'trade-x', contractId: null, notes: null }],
      trades: [{ id: 'trade-x', date: '2026-12-20', season: 2026, status: 'EXECUTED', teamIds: ['A', 'B'], createdTpeIds: ['new-tpe'], hardCapsTriggered: [{ teamId: 'A', level: 'APRON1' }], consents: [] }],
      assets: [{ id: 'a', offerId: null, tradeId: 'trade-x', assetType: 'PLAYER', fromTeamId: 'A', toTeamId: 'B', refId: 'historic-player', amount: null }], playerNames: { 'historic-player': 'Historic Player' } };
    const html = renderToStaticMarkup(createElement(TransactionHistory, { history }));
    expect(html).toContain('Historic Player</a>');
    expect(html).toContain('First apron');
    expect(html).not.toContain('new-tpe');
    expect(html).not.toContain('Trade details');
    expect(html).not.toContain('Recorded consent');
    expect(html).toContain('one accounting row per team');
  });
});
