import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { OwnerOfficeDto } from '@nba/server/api';
import { OwnerChoices, OwnerOpener } from './owner-opener';
vi.mock('../lib/owner-actions', () => ({ ownerAction: vi.fn() }));
const nav = vi.hoisted(() => ({ path: '/' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
it('waits for the franchise: never opens over the title screen or its menus', () => {
  const office = { budget: 1, stateVersion: 'v', package: { season: 2026 }, options: [{ choice: 'STANDARD', goals: [], trustDelta: 0, penaltyMultiplier: 1, available: true, reason: null }] } as unknown as OwnerOfficeDto;
  for (const path of ['/menu', '/menu/load', '/menu/new']) { nav.path = path; expect(renderToStaticMarkup(createElement(OwnerOpener, { office }))).toBe(''); }
  nav.path = '/';
  expect(renderToStaticMarkup(createElement(OwnerOpener, { office }))).toContain('Your season. Your commitment.');
});
it('keeps legacy saves free of invented preseason promises', () => {
  expect(renderToStaticMarkup(createElement(OwnerOpener, { office: null }))).toBe('');
});
it('shows explicit goals, risk, budget amount and unavailable pivot reasons before acceptance', () => {
  const office = { budget: 10_000_000, stateVersion: 'test', options: [
    { choice: 'AGGRESSIVE', goals: [{ category: 'COMPETITIVE', label: 'Win the championship', target: 'TITLE', threshold: 1 }], trustDelta: 10, penaltyMultiplier: 1.5, available: true, reason: null },
    { choice: 'CAUTIOUS', goals: [], trustDelta: 0, penaltyMultiplier: 1, available: false, reason: 'Rebuild conflicts with spending expectations.' },
  ] } as OwnerOfficeDto;
  const html = renderToStaticMarkup(createElement(OwnerChoices, { office }));
  expect(html).toContain('Win the championship'); expect(html).toContain('Trust +10'); expect(html).toContain('1.5');
  expect(html).toContain('$1,500,000'); expect(html).toContain('Rebuild conflicts'); expect(html).toContain('disabled');
});
