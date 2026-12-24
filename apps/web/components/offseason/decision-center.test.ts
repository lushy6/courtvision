import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DecisionCenter } from './decision-center';
import { AutomatePhase } from './automate-phase';
import { DecisionList } from './decision-list';
import type { OffseasonOptionDto } from '@nba/server/api';

describe('Decision Center cards', () => {
  it('offers draft automation with an explicit confirmation for the user’s picks', () => {
    const html = renderToStaticMarkup(createElement(AutomatePhase, { phase: { phase: 'DRAFT', label: 'Draft', target: '2027-06-25' } }));
    expect(html).toContain('>Automate draft<');
    expect(html).toContain('including yours');
    expect(html).toContain('>Automate this phase<');
    expect(renderToStaticMarkup(createElement(AutomatePhase, { phase: null }))).toBe('');
  });

  it('shows the decision window on a player card and offers controls only when actionable', () => {
    const option: OffseasonOptionDto = { contractYearId: 'y', contractId: 'c', playerId: 'p', playerName: 'Option Player', teamId: 'LAL', season: 2027,
      optionType: 'TEAM', baseSalary: 2_500_000, capHit: 2_500_000, guaranteeType: 'FULL', guaranteeAmount: 2_500_000, deadline: '2027-06-29', deadlineSource: 'LEAGUE_CALENDAR', decider: 'USER', status: 'PENDING', actionable: false, note: 'Decision opens after the Finals.' };
    const early = renderToStaticMarkup(createElement(DecisionList, { options: [option], seasonLabel: '2027–28', compact: true }));
    expect(early).toContain('2027–28 team option');
    expect(early).toContain('2027-06-29');
    expect(early).toContain('Decision opens after the Finals.');
    expect(early).not.toContain('>Exercise<');
    const open = renderToStaticMarkup(createElement(DecisionList, { options: [{ ...option, actionable: true, note: null }], seasonLabel: '2027–28', compact: true }));
    expect(open).toContain('>Exercise<');
    expect(open).toContain('>Decline<');
    const table = renderToStaticMarkup(createElement(DecisionList, { options: [option], seasonLabel: '2027–28' }));
    expect(table).toContain('src="/media/players/p.png"');
    expect(table).toContain('href="/players/p"');
  });
  it('keeps unknown deadlines explicit and links to authoritative action panels', () => {
    const html = renderToStaticMarkup(createElement(DecisionCenter, { view: { attentionCount: 1, cards: [{ id: 'rights:p', title: 'Unsigned Rookie', category: 'Round 2 draft rights', status: 'ACTION', date: null, dateLabel: 'Deadline unavailable', detail: 'Retain or sign through the existing rights service.', href: '/draft/room#rights-title' }] } }));
    expect(html).toContain('id="decision-center"'); expect(html).toContain('Offseason Decision Center');
    expect(html).toContain('Deadline unavailable'); expect(html).not.toContain('<time');
    expect(html).toContain('href="/draft/room#rights-title"');
  });
  it('shows the clear state without implying deadlines are resolved by visiting', () => {
    const html = renderToStaticMarkup(createElement(DecisionCenter, { view: { cards: [], attentionCount: 0 } }));
    expect(html).toContain('No pending decisions.');
    expect(html).not.toContain('All requirements complete');
  });
});
