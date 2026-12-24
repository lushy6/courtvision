import { coachNoteParts } from './coach-board';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GamePlanDto } from '@nba/server/api';
import { CoachBoard } from './coach-board';

it('shows one selected rotation as a table while keeping older plans selectable', () => {
  const entry = { id: 'new', date: '2027-01-05', coachName: 'Coach', kind: 'WEEKLY', explanations: ['Technical prose'], conflicts: [], tactics: { tempo: .96, pnrCoverageScheme: 'BLITZ_AND_RECOVER' }, rotation: [{ playerId: 'p', name: 'Starter Player', starter: true, targetMinutes: 34.2 }] };
  const plan = { teamId: 'DET', editable: false, coachBoard: { config: { mode: 'NO_COACH_CONTROL' }, explanations: [], history: [entry, { ...entry, id: 'old', date: '2026-12-29', rotation: [{ playerId: 'q', name: 'Older Player', starter: false, targetMinutes: 20 }] }] } } as unknown as GamePlanDto;
  const html = renderToStaticMarkup(createElement(CoachBoard, { plan }));
  expect(html).toContain('2026-12-29');
  expect(html).toContain('Rotation for 2027-01-05');
  expect(html).toContain('Starter Player');
  expect(html).not.toContain('Older Player');
  expect(html).not.toContain('Technical prose');
  expect(html).toContain('0.96×');
  expect(html).not.toContain('<details');
});
it('structures coach notes as labelled headlines with supporting points', () => {
  expect(coachNoteParts('J.B. Bickerstaff: five out motion sets the shot mix; seven seconds sets the pace.')).toEqual({ label: 'Philosophy', lead: 'Five out motion offense · seven seconds pace', points: ['Head coach J.B. Bickerstaff'] });
  expect(coachNoteParts('Rotation preference: 10 players. Available players are re-evaluated for each game; injured or assigned players cannot receive guaranteed minutes.'))
    .toEqual({ label: 'Rotation', lead: '10-player rotation', points: ['Available players are re-evaluated for each game; injured or assigned players cannot receive guaranteed minutes.'] });
  expect(coachNoteParts('Automatic rotation age preference: youth trust; minute weights change by at most 15%. Explicit GM rotations and shared minute floors take precedence.'))
    .toEqual({ label: 'Minutes', lead: 'Leans on young players', points: ['Minute weights change by at most 15%.', 'Explicit GM rotations and shared minute floors take precedence.'] });
  expect(coachNoteParts('Coach’s Board is read-only. Saved GM settings are retained for a return to manual control.')).toMatchObject({ label: 'Control', lead: 'Coach’s Board is read-only.' });
});

describe('Coach adjustments section', () => {
  it('shows active changes with reasons, and a one-click suggestion for full GM control', async () => {
    const { CoachAdjustments } = await import('./coach-board');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const html = renderToStaticMarkup(createElement(CoachAdjustments, { teamId: 'GSW', editable: true, adjustments: {
      mode: 'SUGGEST', frozenOn: null,
      active: [{ lever: 'TEMPO', label: 'Pace', change: 'Slower', appliedOn: '2026-11-17', gamesSince: 3, reason: 'Turnovers are costing close games.' }],
      suggestion: { lever: 'SHOT_MIX', label: 'Shot mix', change: 'More threes', suggestedOn: '2026-11-24', reason: 'Shooting 39% from three.' },
      history: [{ date: '2026-11-17', kind: 'APPLY', label: 'Pace', change: 'Slower', reason: 'Turnovers are costing close games.' }],
    } }));
    expect(html).toContain('Coach recommends');
    expect(html).toContain('Shot mix: More threes');
    expect(html).toContain('Apply to my game plan');
    expect(html).toContain('Since 2026-11-17 · 3 games');
    expect(html).toContain('Adjustment history (1)');
  });
});
