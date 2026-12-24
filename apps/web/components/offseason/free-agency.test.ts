import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QualifyingOfferDto } from '@nba/server/api';
import { describe, expect, it, vi } from 'vitest';
import { CalendarControls, FreeAgencyPanel, IncomingOfferSheets, marketRows, QualifyingOfferList, RestrictedFreeAgentsPanel } from './free-agency';
import type { FreeAgencyDto } from '@nba/server/api';
import { OffseasonTaskSection } from './task-section';

vi.mock('../../lib/offseason-actions', () => ({}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe('offseason calendar busy state', () => {
  it('shows a milestone button with the upcoming event and date', () => {
    const html = renderToStaticMarkup(createElement(CalendarControls, { today: '2027-06-29', calendar: { canAdvance: true,
      blockerCode: null, retryable: false, reason: null, keyDates: [{ date: '2027-07-01', label: 'Free agency negotiations open' }] } }));
    expect(html).toContain('title="Free agency negotiations open · Jul 1">Advance to next milestone</button>');
  });

  it('shows a transient "busy, retry" with a retry control instead of a game blocker', () => {
    const html = renderToStaticMarkup(createElement(CalendarControls, { calendar: { canAdvance: false, blockerCode: 'SAVE_BUSY', retryable: true,
      reason: 'The save is busy with another change. Retry in a moment.', keyDates: [] } }));
    expect(html).toContain('role="status"');
    expect(html).toContain('busy with another change. Retry in a moment.');
    expect(html).toMatch(/<button type="button">Retry<\/button>/);
    expect(html).not.toContain('cannot advance');
  });

  it('keeps a real blocker as plain text with no retry control', () => {
    const html = renderToStaticMarkup(createElement(CalendarControls, { calendar: { canAdvance: false, blockerCode: 'DRAFT_PENDING', retryable: false,
      reason: 'The 2027 draft must be complete before the calendar moves past draft night.', keyDates: [] } }));
    expect(html).toContain('draft must be complete');
    expect(html).not.toContain('Retry');
  });
});

const row: QualifyingOfferDto = { playerId: 'p1', name: 'Test Player', overall: 73, contractType: 'STANDARD', nextYos: 1,
  salary: 2_000_000, deadline: '2027-06-29', status: 'PENDING', decidedBy: null, actionable: true, note: null,
  unavailableReason: null, offer: { version: 1,
    tenderTerms: { baseSalary: 2_500_000, likelyBonus: 125_000, unlikelyBonus: 25_000 },
    july1Terms: { baseSalary: 3_000_000, likelyBonus: 0, unlikelyBonus: 0 }, july1EffectiveOn: '2027-07-01',
    evidence: { contractId: 'c1', contractYearId: 'cy1', season: 2027, priorContractSignedOn: '2023-06-30', signatureSource: 'test',
      priorBase: 2_000_000, priorLikely: 100_000, priorUnlikely: 20_000, yos: 1, minimum: 2_800_000,
      minimumSource: 'OFFSEASON_PROJECTION', minimumProjected: true, starterRule: 'NOT_APPLICABLE' } } };

describe('qualifying-offer tender presentation', () => {
  it('shows portraits, formatted terms and spaced decision controls', () => {
    const html = renderToStaticMarkup(createElement(QualifyingOfferList, { offers: [row] }));
    expect(html).toContain('src="/media/players/p1.png"');
    expect(html).toContain('title="Overall 73"');
    expect(html).toContain('$2,500,000</strong> base');
    expect(html).toContain('$125,000 likely bonus');
    expect(html).toContain('$25,000 unlikely bonus');
    expect(html).toContain('<time dateTime="2027-07-01">Jul 1</time>');
    expect(html).toContain('$3,000,000</strong> base');
    expect(html).toContain('Projected minimum · <span class="whitespace-nowrap">$2,800,000</span>');
    expect(html).toContain('aria-label="Qualifying offer for Test Player" class="flex flex-wrap items-center gap-2"');
    expect(html).toMatch(/<button type="button"[^>]*>Tender<\/button>/);
  });

  it('blocks unavailable tendering visibly while retaining the decline decision', () => {
    const html = renderToStaticMarkup(createElement(QualifyingOfferList, { offers: [{ ...row, offer: null,
      unavailableReason: 'Actual signature evidence is missing.' }] }));
    expect(html).toContain('Actual signature evidence is missing.');
    expect(html).toMatch(/<button type="button"[^>]*disabled=""[^>]*>Tender<\/button>/);
    expect(html).toMatch(/<button type="button"[^>]*>Don’t tender<\/button>/);
  });

  it('retains unavailable historical tenders without reconstructing terms from current inputs', () => {
    const html = renderToStaticMarkup(createElement(QualifyingOfferList, { offers: [{ ...row, offer: null, status: 'TENDERED',
      actionable: false, unavailableReason: 'Exact terms were not recorded for this historical tender.', note: 'Tendered.' }] }));
    expect(html).toContain('Exact terms were not recorded');
    expect(html).not.toContain('>Tender</button>');
  });

  it('shows the outcome for completed offers without repeating the saved rule and formula', () => {
    const html = renderToStaticMarkup(createElement(QualifyingOfferList, { offers: [
      { ...row, status: 'TENDERED', actionable: false, note: 'Tendered. One-year tender: base $2500000 (QO_NON_ROOKIE_125_OR_MIN_PLUS_200K_V1).' },
      { ...row, playerId: 'p2', status: 'NOT_TENDERED', actionable: false, offer: null },
    ] }));
    expect(html).toContain('Restricted free agency');
    expect(html).toContain('Unrestricted free agency');
    expect(html).not.toContain('QO_NON_ROOKIE');
  });
});

it('shows player photos, playstyle stars and the exact schedule of an expandable rival offer', () => {
  const fa: FreeAgencyDto = {
    open: true, reason: null, projected: false, offensiveScheme: 'PACE_AND_SPACE', financials: null, team: null,
    freeAgents: [{ playerId: 'target', name: 'Target Guard', age: 24, ovr: 82, priorTeamId: 'MEM', birdLevel: 'EARLY_BIRD',
      capHold: null, marketEstimate: 14_000_000, signedTeamId: null, schemeFit: 4, positions: ['PG', 'SG'], minimumSalary: 2_000_000, affordableMechanism: 'NT_MLE',
      rivalOffers: [{ id: 'offer-a', teamId: 'BOS', mechanism: 'CAP_ROOM', salaries: [12_345_678, 13_456_789], kind: 'OFFER' }] }],
    held: [], offers: [], offerSheets: [], incomingOfferSheets: [], mechanisms: ['CAP_ROOM'],
  };
  const html = renderToStaticMarkup(createElement(FreeAgencyPanel, { fa, userTeamId: 'LAL' }));
  for (const copy of ['Target Guard', '/media/players/target.png', '4 of 5 stars', '★★★★', '1 active offer',
    '/team-logos/BOS.svg', '$12,345,678', '$13,456,789', 'Affordable only', 'All positions', 'PG/SG', 'aria-sort="descending"']) expect(html).toContain(copy);
  const [guard] = fa.freeAgents;
  const rows: FreeAgencyDto['freeAgents'] = [guard!, { ...guard!, playerId: 'center', positions: ['C'], ovr: 93, affordableMechanism: null }];
  expect(marketRows(rows, '', false, 'OVR', 'desc').map(f => f.playerId)).toEqual(['center', 'target']);
  expect(marketRows(rows, 'SG', true, 'OVR', 'desc').map(f => f.playerId)).toEqual(['target']);
  expect(marketRows(rows, 'C', true, 'OVR', 'desc')).toEqual([]);
  const historyHtml = renderToStaticMarkup(createElement(FreeAgencyPanel, { fa: { ...fa, freeAgents: [
    { ...guard!, rivalOffers: [], rivalOfferHistory: [{ teamId: 'BOS', count: 2, lastDate: '2027-09-01', lastSalary: 12_000_000, lastStatus: 'REJECTED' }] },
    { ...guard!, playerId: 'center', rivalOffers: [] },
  ] }, userTeamId: 'LAL' }));
  for (const copy of ['No active offers', 'No recorded offers', 'Past rival offers', 'Latest Sep 1', 'Declined by player']) expect(historyHtml).toContain(copy);
});

it('keeps current decisions visible and collapses a completed task with its results available', () => {
  const render = (complete: boolean) => renderToStaticMarkup(createElement(OffseasonTaskSection, {
    id: 'your-options', title: 'Your options', complete, children: 'Recorded decisions',
  }));
  expect(render(false)).toMatch(/<section .*Recorded decisions<\/section>/);
  const complete = render(true);
  expect(complete).toContain('<details class="panel offseason-task-complete" aria-labelledby="your-options">');
  expect(complete).toContain('>Complete</span>');
  expect(complete).toContain('</summary>Recorded decisions</details>');
});

describe('restricted free agents and offer sheets', () => {
  const fa = { held: [
    { playerId: 'r1', name: 'Rival RFA', priorTeamId: 'BOS', offerSheet: { allowed: true, reason: null } },
    { playerId: 'r2', name: 'Own RFA', priorTeamId: 'CHI', offerSheet: { allowed: false, reason: 'Your own restricted free agent.' } },
  ], offerSheets: [
    { id: 's1', playerId: 'r3', playerName: 'Signed RFA', priorTeamId: 'NYK', salaries: [3_000_000, 3_150_000], status: 'SIGNED',
      sheetStatus: 'PENDING', matchDeadline: '2027-07-08', createdDate: '2027-07-06', decidedDate: '2027-07-07', explanation: 'Signed.' },
    { id: 's2', playerId: 'r4', playerName: 'Open RFA', priorTeamId: 'LAL', salaries: [2_500_000, 2_500_000], status: 'PENDING',
      sheetStatus: null, matchDeadline: null, createdDate: '2027-07-07', decidedDate: null, explanation: null },
  ], incomingOfferSheets: [] } as unknown as FreeAgencyDto;

  it('offers sheets only where allowed and shows the matching deadline for a signed sheet', () => {
    const html = renderToStaticMarkup(createElement(RestrictedFreeAgentsPanel, { fa }));
    expect(html).toContain('Restricted free agents');
    expect(html.match(/>Offer sheet<\/button>/g)).toHaveLength(1);
    expect(html).toContain('Your own restricted free agent.');
    expect(html).toContain('signed · awaiting the prior team');
    expect(html).toContain('<section class="panel" aria-labelledby="outgoing-offer-sheets">');
    expect(html).toContain('<time dateTime="2027-07-08">2027-07-08</time>');
    // Only an unsigned proposal can be withdrawn.
    expect(html.match(/>Withdraw<\/button>/g)).toHaveLength(1);
  });

  it('renders nothing without restricted players or sheets', () => {
    expect(renderToStaticMarkup(createElement(RestrictedFreeAgentsPanel, { fa: { ...fa, held: [], offerSheets: [] } }))).toBe('');
  });
});

describe('matching an offer sheet for your restricted free agent', () => {
  const sheet = { sheetId: 'sheet-2027-r9', playerId: 'r9', playerName: 'Own RFA', offeringTeamId: 'BOS', offeringTeamName: 'Boston Harbors',
    salaries: [3_000_000, 3_000_000], signedDate: '2027-07-07', matchDeadline: '2027-07-08', dueToday: true, projected: true,
    match: { legal: true, violations: [], mechanism: 'EARLY_BIRD', preSalary: 100_000_000, postSalary: 103_000_000, capRoomAfter: 0, hardCapAfter: 'APRON1', hardCapLine: 195_000_000 },
    decline: { capHoldReleased: 4_800_000 } } as FreeAgencyDto['incomingOfferSheets'][number];

  it('shows exact terms, deadline and post-match cap and hard-cap consequences with both choices', () => {
    const html = renderToStaticMarkup(createElement(IncomingOfferSheets, { sheets: [sheet] }));
    expect(html).toContain('id="offer-sheets-incoming"');
    expect(html).toContain('<time dateTime="2027-07-08">Jul 8</time>');
    expect(html).toContain('Decide before advancing.');
    expect(html).toContain('2 seasons, fully guaranteed, no bonuses');
    expect(html).toContain('If you match (projected) (early bird rights)');
    expect(html).toContain('hard-capped at the first apron line');
    expect(html).toContain('and releases your');
    expect(html).toMatch(/<button type="button" class="primary-button">Match<\/button>/);
    expect(html).toMatch(/>Decline<\/button>/);
  });

  it('disables only Match when matching is illegal, and says why', () => {
    const html = renderToStaticMarkup(createElement(IncomingOfferSheets, { sheets: [{ ...sheet, match: { ...sheet.match, legal: false,
      violations: ['Matching team: NON_BIRD allows at most 3349532 in year 1 (offered 6164000)', 'Matching team: hard cap exceeded'] } }] }));
    expect(html).toContain('Match unavailable');
    expect(html).toContain('Non-Bird rights allow up to $3,349,532 in year one. The offer starts at $6,164,000.');
    expect(html).toContain('hard cap exceeded');
    expect(html).toMatch(/disabled=""[^>]*>Match<\/button>/);
    expect(html).toMatch(/<button type="button">Decline<\/button>/);
  });
});
