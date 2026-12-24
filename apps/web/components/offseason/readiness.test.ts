import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { blockerDestination, blockerGroups, HistoricalOptions, ReadinessPanel } from './readiness';

vi.mock('../../lib/offseason-actions', () => ({ recordHistoricalOptionAction: vi.fn(), startNextSeasonAction: vi.fn() }));

describe('offseason readiness presentation', () => {
  it('shows the authoritative blocker and a relevant action without offering rollover', () => {
    const html = renderToStaticMarkup(createElement(ReadinessPanel, { readiness: {
      season: 2026, nextSeason: 2027, canStartNextSeason: false,
      blockers: [{ code: 'DRAFT_INCOMPLETE', detail: 'One rookie right is unresolved.' }],
    } }));
    expect(html).toContain('One rookie right is unresolved.');
    expect(html).toContain('href="/draft/room"');
    expect(html).not.toContain('Start next season</button>');
  });

  it('offers the existing rollover confirmation flow only when server readiness allows it', () => {
    const html = renderToStaticMarkup(createElement(ReadinessPanel, { readiness: {
      season: 2026, nextSeason: 2027, canStartNextSeason: true, blockers: [],
    } }));
    expect(html).toContain('Start next season</button>');
    expect(html).toContain('financial inputs, date and league rosters');
    expect(html).not.toContain('Confirm start next season</button>');
  });

  it('labels unsupported, unknown and other-team checks without inventing an action', () => {
    expect(blockerDestination({ code: 'ROOKIE_SCALE_MISSING', detail: '' }, 'CHI')).toEqual({ href: '#offseason-calendar',
      label: expect.stringMatching(/secondary-sourced, user-approved.*not official/) });
    expect(blockerDestination({ code: 'QUALIFYING_OFFERS_UNAVAILABLE', detail: '' }, 'CHI')).toEqual({ unavailable: expect.stringMatching(/offer sheets from any team.*October 1.*game convention.*bonus offer sheets, sheets funded by exceptions other than the Non-Taxpayer MLE.*acceptance without required saved evidence/) });
    expect(blockerDestination({ code: 'OFFER_SHEET_MATCH_DECISION', detail: '' }, 'CHI')).toMatchObject({ href: '#offer-sheets-incoming' });
    expect(blockerDestination({ code: 'OFFER_SHEETS_PENDING', detail: '' }, 'CHI')).toMatchObject({ href: '#free-agency' });
    expect(blockerDestination({ code: 'SOMETHING_NEW', detail: '' }, 'CHI')).toEqual({ unavailable: expect.stringMatching(/No in-game action/) });
    expect(blockerDestination({ code: 'ROSTER_NOT_SEASON_READY', detail: '', entityId: 'BOS' }, 'CHI')).toEqual({ unavailable: expect.stringMatching(/Another front office/) });
    expect(blockerDestination({ code: 'ROSTER_NOT_SEASON_READY', detail: '', entityId: 'CHI' }, 'CHI')).toMatchObject({ href: '#free-agency' });
    expect(blockerDestination({ code: 'ROLLOVER_DATE_REQUIRED', detail: '' }, 'CHI')).toMatchObject({ href: '#offseason-calendar' });
    expect(blockerDestination({ code: 'QUALIFYING_OFFER_PENDING', detail: '', entityId: 'p1' }, 'CHI')).toMatchObject({ href: '#qualifying-offers' });
    const html = renderToStaticMarkup(createElement(ReadinessPanel, { userTeamId: 'CHI', readiness: {
      season: 2026, nextSeason: 2027, canStartNextSeason: false,
      blockers: [{ code: 'QUALIFYING_OFFERS_UNAVAILABLE', detail: 'Unsupported.' }, { code: 'ROOKIE_SCALE_MISSING', detail: 'Scale absent.' }],
    } }));
    expect(html).toContain('<em>Players may accept');
    expect(html).toContain('secondary-sourced, user-approved anchor; not official');
    expect(html).not.toMatch(/official League rookie scale|>Official/);
    expect(html).not.toContain('href="/draft/room"');
  });

  it('groups repeated checks, lists actionable ones first and keeps every blocker and the total', () => {
    const blockers = [
      { code: 'ROSTER_NOT_SEASON_READY', detail: 'BOS short.', entityId: 'BOS' },
      { code: 'ROSTER_NOT_SEASON_READY', detail: 'LAL short.', entityId: 'LAL' },
      { code: 'ROSTER_NOT_SEASON_READY', detail: 'CHI short.', entityId: 'CHI' },
      { code: 'QUALIFYING_OFFER_PENDING', detail: 'A.', entityId: 'a' },
      { code: 'QUALIFYING_OFFER_PENDING', detail: 'B.', entityId: 'b' },
    ];
    const groups = blockerGroups(blockers, 'CHI');
    expect(groups.map(g => [g.code, g.items.length, 'href' in g.action])).toEqual([
      ['ROSTER_NOT_SEASON_READY', 1, true], ['QUALIFYING_OFFER_PENDING', 2, true], ['ROSTER_NOT_SEASON_READY', 2, false]]);
    const html = renderToStaticMarkup(createElement(ReadinessPanel, { userTeamId: 'CHI',
      readiness: { season: 2026, nextSeason: 2027, canStartNextSeason: false, blockers } }));
    expect(html).toContain('5 blockers');
    for (const b of blockers) expect(html).toContain(b.detail);
    expect(html).toContain('Qualifying offers to decide');
    expect(html).toContain('Show 1 more');
  });

  it('does not invent historical outcomes for a save without missing records', () => {
    const html = renderToStaticMarkup(createElement(HistoricalOptions, { data: { options: [] }, actorTeamId: 'CHI' }));
    expect(html).toContain('No missing historical option outcomes.');
    expect(html).not.toContain('<form');
  });
});
