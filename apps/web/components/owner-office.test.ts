import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { OwnerOfficeDto } from '@nba/server/api';
import { OwnerOffice, ownerGoalEvidence, ownerGoalLabel } from './owner-office';
vi.mock('../lib/owner-actions', () => ({ ownerAction: vi.fn() }));
const sample = (): OwnerOfficeDto => ({ trust: 20, seat: 'HOT_SEAT', budget: 10_000_000, cannotBeFired: false, dismissed: false, relief: null, history: [], progress: [], stateVersion: 'test', options: [],
  package: { id: 'test', season: 2026, teamId: 'BOS', tenureStart: '2026-10-01', generatedDate: '2026-10-01', eligibility: 'PRESEASON',
    profile: { spending: 'PENNY_PINCHER', patience: 'BALANCED_STEADY', intervention: 'STAR_PROTECTIVE', protectedPlayerId: 'star', rationale: 'Creation-time OVR leader', source: 'GAME' },
    evidence: { rank: 20, averageAge: 24, priorNetRating: null, apron: 'BELOW_SECOND', payroll: 100, topTwo: ['star'], roster: [] }, proposed: [] } });
it('shows an honest legacy state', () => {
  const html = renderToStaticMarkup(createElement(OwnerOffice, { office: null }));
  expect(html).toContain('Prior commitments are never invented'); expect(html).not.toContain('<meter');
});
it('renders the owner profile, semantic trust meter, seat thresholds and operating budget', () => {
  const html = renderToStaticMarkup(createElement(OwnerOffice, { office: sample() }));
  expect(html).toContain('HOT SEAT'); expect(html).toContain('<meter'); expect(html).toContain('20/100');
  expect(html).toContain('$10,000,000'); expect(html).toContain('Protected franchise player'); expect(html).toContain('Cannot Be Fired');
  expect(html).toContain('No completed ownership reviews yet'); expect(html).not.toContain('undefined');
});
it('shows three accessible progress bars and preserves unavailable evidence', () => {
  const office = sample();
  office.package!.commitment = { choice: 'AGGRESSIVE', date: '2026-10-01', initialTrust: 20, trustDelta: 10, penaltyMultiplier: 1.5, budgetBase: 10_000_000, budgetBonus: 1_500_000, receipt: 'test', goals: [] };
  office.progress = [
    { category: 'COMPETITIVE', label: 'Reach Finals', progress: .5, grade: 'PARTIAL', evidence: 'Conference Finals' },
    { category: 'FINANCIAL', label: 'Duck tax', progress: 1, grade: 'PASSED', evidence: 'Deadline payroll 100' },
    { category: 'DEVELOPMENT', label: 'Top ten defense', progress: 1, grade: 'PASSED', evidence: 'Defense rank 5' },
  ];
  const html = renderToStaticMarkup(createElement(OwnerOffice, { office }));
  expect(html.match(/<progress /g)).toHaveLength(3); expect(html.match(/class="owner-goal-progress mt-3"/g)).toHaveLength(3); expect(html).toContain('aria-labelledby="owner-goal-0"'); expect(html).toContain('On target'); expect(html).toContain('1.5');
  office.progress[2]!.progress = null;
  expect(renderToStaticMarkup(createElement(OwnerOffice, { office }))).toContain('Progress unavailable');
});
it('formats financial evidence and removes implementation-only objective wording', () => {
  expect(ownerGoalEvidence('DEADLINE_CAP_SHEET: Team Salary 202656165, second apron 221686000.')).toBe('At the trade deadline: Team salary $202.7M, second apron $221.7M.');
  expect(ownerGoalLabel('Finish top ten in defensive efficiency (all 30 teams; ties by team ID)')).toBe('Finish top ten in defensive efficiency');
  expect(ownerGoalEvidence('37 wins / 65 games; conference rank 5; league rank 9; round 0; net rating 6.15.')).not.toContain('round 0');
});
it('explains protected low trust and retains a normal dismissal career link', () => {
  const office = sample(); office.trust = 5; office.seat = 'TERMINATED'; office.cannotBeFired = true;
  expect(renderToStaticMarkup(createElement(OwnerOffice, { office }))).toContain('PROTECTED');
  office.dismissed = true;
  const html = renderToStaticMarkup(createElement(OwnerOffice, { office }));
  expect(html).toContain('observer mode'); expect(html).toContain('Open lifetime profile');
});
