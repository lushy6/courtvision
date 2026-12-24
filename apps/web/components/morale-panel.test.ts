import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PlayerMoraleDto } from '@nba/server/api';
import { MoralePanel } from './morale-panel';

describe('MoralePanel component (living world presentation)', () => {
  it('returns empty when morale is null or undefined', () => {
    expect(renderToStaticMarkup(createElement(MoralePanel, { morale: null }))).toBe('');
    expect(renderToStaticMarkup(createElement(MoralePanel, { morale: undefined }))).toBe('');
  });

  it('renders morale band, score, and transparent reasons', () => {
    const morale: PlayerMoraleDto = {
      morale: 78,
      band: 'HAPPY',
      components: { PLAYING_TIME: 0.4, CONTRACT: 0.2 },
      reasons: [
        'Content with role: averaging 32.4 MPG as Starter.',
        'Satisfied with contract ($30.00M/yr).',
      ],
      activePromises: [],
      tradeRequest: null,
    };

    const html = renderToStaticMarkup(createElement(MoralePanel, { morale }));
    expect(html).toContain('Morale &amp; Role Expectations');
    expect(html).toContain('Happy');
    expect(html).toContain('Score 78/100');
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuenow="78"');
    expect(html).toContain('Playing time');
    expect(html).toContain('Content with role');
    expect(html).toContain('Averaging 32.4 MPG as Starter.');
    expect(html).toContain('Satisfied with contract ($30.00M/yr).');
    expect(html).toContain('aria-label="Morale factors and reasons"');
  });

  it('keeps rotation expectations and market pay visible in separate readable cards', () => {
    const html = renderToStaticMarkup(createElement(MoralePanel, { morale: {
      morale: 51,
      band: 'UNSETTLED',
      components: { PLAYING_TIME: 0.08, CONTRACT: -0.93 },
      reasons: [
        'Content with playing time: averaging 28.3 MPG (expected 26.0 MPG as SIXTH_MAN).',
        'Strongly dissatisfied with contract: earning $5.60M/yr compared to market rate of $12.00M.',
      ],
      activePromises: [],
      tradeRequest: null,
    } }));
    expect(html).toContain('28.3 MPG (expected 26.0 MPG as Sixth Man)');
    expect(html).toContain('$5.60M/yr compared to market rate of $12.00M');
    expect(html).not.toContain('SIXTH_MAN');
  });

  it('renders trade request banner with role="status" when present', () => {
    const morale: PlayerMoraleDto = {
      morale: 28,
      band: 'UNHAPPY',
      components: { PLAYING_TIME: -0.8 },
      reasons: ['Frustrated by lack of playing time.'],
      activePromises: [],
      tradeRequest: {
        stage: 'PRIVATE_REQUEST',
        enteredDate: '2026-11-15',
        reasons: ['Persistent lack of playing time'],
      },
    };

    const html = renderToStaticMarkup(createElement(MoralePanel, { morale }));
    expect(html).toContain('role="status"');
    expect(html).toContain('Trade Request: Private Request');
    expect(html).toContain('Active since 2026-11-15');
  });

  it('renders active front office promises with deadlines and badges', () => {
    const morale: PlayerMoraleDto = {
      morale: 65,
      band: 'CONTENT',
      components: {},
      reasons: ['Standard rotation role.'],
      activePromises: [
        {
          id: 'prom-1',
          type: 'PLAYING_TIME',
          deadline: '2026-12-15',
          description: 'Guaranteed 30 MPG for 20 games',
        },
      ],
      tradeRequest: null,
    };

    const html = renderToStaticMarkup(createElement(MoralePanel, { morale }));
    expect(html).toContain('Active Front Office Promises');
    expect(html).toContain('Playing Time');
    expect(html).toContain('Guaranteed 30 MPG for 20 games');
    expect(html).toContain('Deadline: <time dateTime="2026-12-15">2026-12-15</time>');
  });
});
