import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ContinueButton, LastGameResult, WeekAdvanceRecap } from './continue-button';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../lib/sound', () => ({ play: vi.fn() }));

describe('header continuation controls', () => {
  it('renders the loss badge, both team identities and an accessible box-score link', () => {
    const html = renderToStaticMarkup(createElement(LastGameResult, { game: { gameId: 'game-1', date: '2027-01-07', away: 'LAL', home: 'WAS', awayScore: 125, homeScore: 133 }, won: false }));
    expect(html).toContain('Loss: LAL 125 at WAS 133. Open box score.');
    expect(html).toContain('href="/games/game-1"');
    expect(html).toContain('continue-outcome is-loss');
    expect(html).toContain('/team-logos/LAL.svg');
    expect(html).toContain('/team-logos/WAS.svg');
    expect(html).not.toContain('125 @');
  });
  it('keeps the advancement menu and offseason destination available', () => {
    const html = renderToStaticMarkup(createElement(ContinueButton, { userTeamId: 'LAL', seasonOver: false }));
    expect(html).toContain('Choose how far to advance');
    expect(html).toContain('aria-expanded="false"');
    const offseason = renderToStaticMarkup(createElement(ContinueButton, { userTeamId: 'LAL', seasonOver: true }));
    expect(offseason).toContain('href="/offseason"');
    expect(offseason).not.toContain('Choose how far to advance');
  });
  it('links week recap results, injuries and rotation changes to the related screens', () => {
    const html = renderToStaticMarkup(createElement(WeekAdvanceRecap, { teamId: 'LAL', result: {
      from: '2027-01-07', to: '2027-01-14', daysAdvanced: 7, gamesPlayed: 51, stoppedReason: 'COMPLETED',
      userGames: [{ gameId: 'game-1', date: '2027-01-07', away: 'LAL', home: 'WAS', awayScore: 125, homeScore: 133 }],
      weekRecap: { injuries: [{ id: 'report', gameId: 'game-1', headline: 'Player injured' }],
        rotation: [{ playerId: 'p', name: 'Replacement Player', before: 5, after: 18 }],
        coachChanges: [{ id: 'change', reason: 'Use a deeper bench.', date: '2027-01-10' }] },
    } }));
    expect(html).toContain('Week simulation recap');
    expect(html).toContain('href="/games/game-1"');
    expect(html).toContain('Replacement Player: 5 → 18 target minutes');
    expect(html).toContain('href="/teams/LAL/tactics#rotation"');
    expect(html).toContain('href="/teams/LAL/tactics#coach-board-title"');
  });
});
