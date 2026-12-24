import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CupBracket } from './cup-bracket';

describe('Cup knockout bracket', () => {
  it('separates team rows, marks the winner and links the recorded game', () => {
    const html = renderToStaticMarkup(createElement(CupBracket, { bracket: [{
      id: 'final', round: 'CUP_FINAL', conference: null,
      high: { teamId: 'HOU', name: 'Houston Orbit', seed: null, wins: 0 },
      low: { teamId: 'WAS', name: 'Washington Monuments', seed: null, wins: 1 },
      winnerTeamId: 'WAS', games: [{ id: 'cup-final', date: '2026-12-15', status: 'FINAL', homeScore: 88, awayScore: 123 }],
    }] }));
    expect(html).toContain('aria-label="Quarterfinals"');
    expect(html).toContain('aria-label="Championship"');
    expect(html).toContain('aria-label="Advanced"');
    expect(html).toMatch(/cup-match-team is-winner[^]*Washington Monuments/);
    expect(html).toContain('/games/cup-final');
    expect(html).toContain('Final · 88–123');
    expect(html).toContain('/team-logos/HOU.svg');
  });
  it('keeps unplayed rounds legible without inventing results', () => {
    const html = renderToStaticMarkup(createElement(CupBracket, { bracket: [] }));
    expect(html.match(/Awaiting qualifiers/g)).toHaveLength(3);
    expect(html).not.toContain('Advanced');
  });
});
