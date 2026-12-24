import { expect, it } from 'vitest';
import { navigationVisible } from './navigation-visibility';

it('keeps draft scouting and lottery available during the regular season', () => {
  for (const phase of ['PRESEASON', 'REGULAR_SEASON_PRE_DEADLINE', 'REGULAR_SEASON_POST_DEADLINE', 'PLAY_IN', 'PLAYOFFS']) {
    expect(navigationVisible('/draft', phase)).toBe(true);
    expect(navigationVisible('/draft-lottery', phase)).toBe(true);
    for (const href of ['/draft/room', '/offseason', '/offseason#decision-center', '/offseason/cap-plan']) expect(navigationVisible(href, phase)).toBe(false);
  }
});
it('opens offseason work after the Finals and retires the live draft entry after draft decisions', () => {
  for (const phase of ['POST_FINALS_PRE_DRAFT', 'DRAFT', 'PRE_FREE_AGENCY', 'MORATORIUM', 'FREE_AGENCY_OPEN', 'OFFSEASON_LATE']) expect(navigationVisible('/offseason', phase)).toBe(true);
  expect(navigationVisible('/draft/room', 'DRAFT')).toBe(true);
  expect(navigationVisible('/draft/room', 'FREE_AGENCY_OPEN')).toBe(false);
});
