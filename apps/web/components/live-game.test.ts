import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LiveGameStateView } from '@nba/engine';
import { LiveGame, LiveTacticsDialog } from './live-game';
import { schemeTactics } from '../lib/tactic-options';

function makeMockState(overrides?: Partial<LiveGameStateView>): LiveGameStateView {
  return {
    gameId: 'game-live-101',
    period: 1,
    clockDs: 7200,
    shotClockDs: 240,
    atDeadBall: true,
    isGameOver: false,
    possessionTeamId: 'BOS',
    lastEvent: {
      index: 0,
      period: 1,
      clockDs: 7200,
      shotClockDs: 240,
      type: 'PERIOD_START',
      teamId: 'BOS',
      points: 0,
      homeScore: 0,
      awayScore: 0,
      description: 'Period 1 starts',
    },
    recentEvents: [],
    lastShot: null,
    home: {
      id: 'BOS',
      name: 'Boston Harbors',
      score: 0,
      timeoutsRemaining: 7,
      timeoutsUsed: 0,
      tactics: { tempo: 1.0, threePointBias: 0.0 },
      court: [
        { playerId: 'H0', name: 'Player 0', positions: ['PG'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'H1', name: 'Player 1', positions: ['SG'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'H2', name: 'Player 2', positions: ['SF'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'H3', name: 'Player 3', positions: ['PF'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'H4', name: 'Player 4', positions: ['C'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
      ],
      bench: [
        { playerId: 'H5', name: 'Bench 5', positions: ['PG'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'H6', name: 'Bench 6', positions: ['C'], pts: 0, pf: 6, energy: 100, courtTimeDs: 0, available: true, fouledOut: true },
        { playerId: 'H7', name: 'Bench 7', positions: ['SF'], pts: 0, pf: 1, energy: 60, courtTimeDs: 0, available: false, fouledOut: false },
      ],
    },
    away: {
      id: 'MIA',
      name: 'Miami Tides',
      score: 0,
      timeoutsRemaining: 7,
      timeoutsUsed: 0,
      tactics: { tempo: 1.0, threePointBias: 0.0 },
      court: [
        { playerId: 'A0', name: 'Away 0', positions: ['PG'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'A1', name: 'Away 1', positions: ['SG'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'A2', name: 'Away 2', positions: ['SF'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'A3', name: 'Away 3', positions: ['PF'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
        { playerId: 'A4', name: 'Away 4', positions: ['C'], pts: 0, pf: 0, energy: 100, courtTimeDs: 0, available: true, fouledOut: false },
      ],
      bench: [],
    },
    ...overrides,
  };
}

describe('LiveGame Coaching View Component', () => {
  it('renders live court and coaching action bar during active game', () => {
    const state = makeMockState();
    const html = renderToStaticMarkup(
      createElement(LiveGame, {
        gameId: 'game-live-101',
        userTeamId: 'BOS',
        initialState: state,
      }),
    );

    // Court viewer rendered
    expect(html).toContain('Boston Harbors');
    expect(html).toContain('Miami Tides');
    expect(html).toContain('12:00');
    expect(html).toContain('data-testid="zone-rim"');

    // Action buttons
    expect(html).toContain('Next Play / Dead Ball ▶');
    expect(html).toContain('Fast forward 8 stops');
    expect(html).toContain('Call Timeout (7 left)');
    expect(html).toContain('Substitutions');
    expect(html).toContain('Tactics (1.00x tempo)');
    expect(html).toContain('Abandon');

    // On-court lineups
    expect(html).toContain('Player 0');
    expect(html).toContain('Player 4');
    expect(html).toContain('Away 0');
  });

  it('shows the on-court situation and keeps a tactic marker visible while the sample fills', () => {
    const state = makeMockState();
    state.home.court[0] = { ...state.home.court[0]!, energy: 59, pf: 3, inFoulTrouble: true };
    const marker = { ...state.lastEvent!, index: 7, description: 'Harbors update tactics', type: 'TACTIC_CHANGE' as const };
    state.coachingComparisons = [{ marker, possessions: 3, targetPossessions: 8, before: { home: 6, away: 7 }, after: { home: 3, away: 2 } }];
    state.recentEvents = [{ ...state.lastEvent!, index: 19, description: 'Later play' }];
    const render = () => renderToStaticMarkup(createElement(LiveGame, { gameId: state.gameId, userTeamId: 'BOS', initialState: state }));
    const partial = render();
    expect(partial).toContain('On-court matchup');
    expect(partial).toContain('59%');
    expect(partial).toContain('foul trouble');
    expect(partial).toContain('Need 8 completed possessions to compare. 3 completed');
    expect(partial.indexOf('Harbors update tactics')).toBeLessThan(partial.indexOf('Later play'));
    state.coachingComparisons[0]!.possessions = 8;
    expect(render()).toContain('First 8 possessions after the change: 3 scored, 2 allowed. Previous 8: 6 scored, 7 allowed.');
  });

  it('renders game over actions when game is final', () => {
    const finalState = makeMockState({
      isGameOver: true,
      clockDs: 0,
      period: 4,
      home: {
        ...makeMockState().home,
        score: 105,
      },
      away: {
        ...makeMockState().away,
        score: 98,
      },
    });

    const html = renderToStaticMarkup(
      createElement(LiveGame, {
        gameId: 'game-live-101',
        userTeamId: 'BOS',
        initialState: finalState,
      }),
    );

    expect(html).toContain('Game Final!');
    expect(html).toContain('Commit &amp; Finalize Game');
    expect(html).not.toContain('Next Play / Dead Ball ▶');
  });

  it('renders loading state when no initial state is provided', () => {
    const html = renderToStaticMarkup(
      createElement(LiveGame, {
        gameId: 'game-live-loading',
        userTeamId: 'BOS',
      }),
    );

    expect(html).toContain('Loading live match session...');
    expect(html).toContain('role="status"');
  });
});

describe('live tactics dialog', () => {
  const dialog = (readOnly: boolean, error: string | null = null) => renderToStaticMarkup(createElement(LiveTacticsDialog, {
    tempo: 1, onTempo: () => {}, threePointBias: 0, onThreePointBias: () => {}, schemes: schemeTactics({}), onSchemes: () => {},
    readOnly, busy: false, error, onApply: () => {}, onClose: () => {},
  }));
  const apply = (html: string) => html.match(/<button[^>]*>Apply Tactics/)![0];

  it('is editable when the GM controls tactics', () => {
    expect(dialog(false)).not.toContain('disabled=""');
    expect(dialog(false)).not.toContain('view-only');
  });
  it('is view-only with an explanation under full coach control, and can still be closed', () => {
    const html = dialog(true);
    expect(html).toMatch(/<fieldset disabled=""/);
    expect(apply(html)).toContain('disabled=""');
    expect(html).toContain('tactics are view-only');
    expect(html).toMatch(/<button type="button" class="button secondary">Close/);
  });
  it('shows a server refusal inside the dialog', () => {
    expect(dialog(false, 'Your coach has full control.')).toContain('<p role="alert" class="text-sm danger">Your coach has full control.</p>');
  });
  it('keeps timeouts and substitutions available under full coach control', () => {
    const html = renderToStaticMarkup(createElement(LiveGame, { gameId: 'game-live-101', userTeamId: 'BOS', initialState: makeMockState(), fullCoach: true }));
    for (const label of ['Call Timeout (7 remaining)', 'Substitutions']) expect(html.match(new RegExp(`<button[^>]*aria-label="${label.replace(/[()]/g, '\\$&')}"[^>]*>`))![0]).not.toContain('disabled');
  });
});
