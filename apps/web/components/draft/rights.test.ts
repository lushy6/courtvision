import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { DraftRightDto } from '@nba/server/api';
import { DraftRights } from './rights';

vi.mock('../../lib/actions', () => ({ draftCpuRookiesAction: vi.fn(), draftRetainRightsAction: vi.fn(), draftSignRookieAction: vi.fn(), draftStashRightsAction: vi.fn() }));
const right = (patch: Partial<DraftRightDto>): DraftRightDto => ({ capHold: 0, playerId: 'reserve', playerName: 'Reserve Rookie', pickId: 'pick', year: 2027, round: 2, number: 31, overall: 31, teamId: 'BOS', isUser: true, status: 'UNSIGNED', contractId: null, retainedBy: null, reason: 'Awaiting a contract.', terms: null, signBlockedReason: 'Signing window closed.', stash: null, canStash: false, ...patch });
describe('draft prospect reserve', () => {
  it('separates unsigned rights from signed rookies and exposes both second-round pathways', () => {
    const html = renderToStaticMarkup(createElement(DraftRights, { rights: { year: 2027, blockers: [], rights: [right({}), right({ playerId: 'signed', playerName: 'Signed Rookie', status: 'SIGNED', contractId: 'contract' })] } }));
    expect(html).toContain('Unsigned Draft Rights / Prospect Reserve');
    expect(html).toContain('Signed rookies');
    expect(html).toContain('Second-round exception: 3 years');
    expect(html).toContain('Second-round exception: 4 years');
    expect(html).toContain('Sign two-way');
    expect(html).toContain('href="/teams/BOS#development-plan"');
    const reserve = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'));
    expect(reserve).toContain('Reserve Rookie'); expect(reserve).not.toContain('Signed Rookie');
    expect(html).not.toContain('Second-round exception: 2 years');
  });
  it('does not show rookie-scale language for a second-round standard deal', () => {
    const html = renderToStaticMarkup(createElement(DraftRights, { rights: { year: 2027, blockers: [], rights: [right({ terms: { season: 2027, scalePct: 100, salaries: [1e6, 1.1e6, 1.2e6], options: ['NONE', 'NONE', 'TEAM'], projected: false, gameScale: false, scaleSource: { kind: 'LEAGUE_TABLE', anchor: null, algorithm: null, label: 'Second-round exception minimum scale' } } })] } }));
    expect(html).toContain('team option in final year');
    expect(html).not.toContain('team options years 3');
  });
});
