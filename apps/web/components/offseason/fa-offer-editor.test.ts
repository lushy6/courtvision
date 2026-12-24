import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FaOfferEditor } from './fa-offer-editor';

vi.mock('../../lib/offseason-actions', () => ({ previewOfferAction: vi.fn(), makeOfferAction: vi.fn() }));

describe('free-agent offer on the shared negotiation editor', () => {
  const html = renderToStaticMarkup(createElement(FaOfferEditor, {
    target: { playerId: 'p1', name: 'Test Player', mechanism: 'FULL_BIRD', estimate: 12_340_000 }, mechanisms: ['CAP_ROOM', 'FULL_BIRD', 'MINIMUM'], onClose: () => {}, onSent: () => {},
  }));
  it('opens on the $0.25M grid with stepper rows and Submit disabled until the server preview answers', () => {
    expect(html).toContain('value="12.25"');
    expect(html).toContain('Full Bird');
    expect(html).toContain('Checking terms…');
    expect(html).toMatch(/<button type="button" class="primary-button" disabled="">Send offer<\/button>/);
    expect(html).toContain('<button type="button">Find affordable offer</button>');
    expect(html).toContain('Preview the offer to see his interest.');
  });
  it('offers no options and an optional minutes promise (none by default)', () => {
    expect(html).not.toContain('aria-label="Option"');
    expect(html).toContain('aria-label="Promise"');
    expect(html).toMatch(/Optional: promise him a minimum role/);
    expect(html).not.toMatch(/odds|chance|probab/i);
  });
  it('shows the exact fixed minimum even for a player with a $45M market estimate', () => {
    const minimum = renderToStaticMarkup(createElement(FaOfferEditor, {
      target: { playerId: 'p1', name: 'Test Player', mechanism: 'MINIMUM', estimate: 45_000_000, minimumSalary: 3_857_323 },
      mechanisms: ['CAP_ROOM', 'MINIMUM'], onClose: () => {}, onSent: () => {},
    }));
    expect(minimum).toContain('$3,857,323');
    expect(minimum).not.toContain('id="fa-offer-salary"');
    expect(minimum).not.toContain('45.00');
  });
});
