import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { GamePlanDto } from '@nba/server/api';
import { CoachBoard } from './coach-board';

vi.mock('../lib/actions', () => ({ applyCoachSuggestionAction: vi.fn() }));
vi.mock('../lib/coaching-actions', () => ({ saveCoachingControlAction: vi.fn() }));

type Board = NonNullable<GamePlanDto['coachBoard']>;
const next: NonNullable<Board['nextGamePlan']> = {
  gameId: 'g1', date: '2027-01-08', opponentTeamId: 'MIA', mode: 'APPLY', unfamiliarity: 0.3,
  changes: [{ setting: 'helpPolicy', to: 'STAY_HOME', reason: 'They shoot 43% from three.' }],
};
const render = (mode: string, extra: Partial<Board> = {}, config: object = {}) => renderToStaticMarkup(createElement(CoachBoard, { plan: {
  teamId: 'BOS', editable: true, players: [],
  coachBoard: { config: { mode, tacticLocks: [], startingFive: [], minimumMinutes: {}, ...config }, explanations: [], ...extra },
} as unknown as GamePlanDto }));

describe('adjustment cadence', () => {
  it('defaults to weekly and offers every cadence', () => {
    const html = render('FULL_COACH');
    expect(html).toContain('for="coach-cadence"');
    expect(html).toContain('<option value="WEEKLY" selected="">');
    for (const value of ['COACH_DECIDES', 'EVERY_GAME', 'MONTHLY', 'HOLD']) expect(html).toContain(`value="${value}"`);
  });
  it('shows the saved cadence', () => {
    expect(render('FULL_COACH', {}, { cadence: 'MONTHLY' })).toContain('<option value="MONTHLY" selected="">');
  });
});

describe('next game plan', () => {
  it('has an empty state when there is no plan', () => {
    expect(render('FULL_COACH')).toContain('No opponent plan for your next game.');
    expect(render('FULL_COACH', { nextGamePlan: null })).toContain('No opponent plan for your next game.');
  });
  it('words an applied plan with opponent, change, reason and unfamiliarity', () => {
    const html = render('FULL_COACH', { nextGamePlan: next });
    for (const text of ['MIA', 'applies this for one game', 'Help rules', 'Switching to', 'Stay home', 'They shoot 43% from three.', 'Unfamiliarity 30%']) expect(html).toContain(text);
    expect(html).not.toContain('Suggestion only');
  });
  it('reads as a suggestion only when marked so or under full GM control', () => {
    for (const html of [render('SEMI_COLLABORATIVE', { nextGamePlan: { ...next, mode: 'SUGGEST' } }), render('NO_COACH_CONTROL', { nextGamePlan: next })]) {
      expect(html).toContain('Suggestion only');
      expect(html).toContain('Consider');
      expect(html).not.toContain('Switching to');
      expect(html).not.toContain('applies this');
    }
  });
});

it('names suggested values as the game plan editor does', () => {
  const changes = [{ setting: 'tempo', to: 'SLOW', reason: 'Save legs.' }, { setting: 'pnrHuntPolicy', to: 'WEAKEST_PERIMETER_DEFENDER', reason: 'Attack.' }];
  const html = render('FULL_COACH', { nextGamePlan: { ...next, changes } });
  expect(html).toContain('Deliberate');
  expect(html).toContain('Weak defender');
});
