import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CoachPortrait, coachPortraitTraits } from './coach-portrait';
import { COACH_PORTRAITS } from '../../server/src/coaching/portraits';
import { HEAD_COACHES_2026, SOURCED_ASSISTANTS_2026 } from '../../server/src/coaching/realCoaches';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

describe('coach portrait identities', () => {
  it.skip('ships an offline photo for every seeded head coach', () => {
    for (const name of [...Object.values(HEAD_COACHES_2026), ...SOURCED_ASSISTANTS_2026.map(c => c.name)]) {
      const portrait = COACH_PORTRAITS[name];
      expect(portrait, name).toBeDefined();
      expect(existsSync(resolve('apps/web/public', portrait!.headshotUrl.slice(1))), name).toBe(true);
    }
  });
  it('keeps generated faces stable with varied appearance', () => {
    expect(coachPortraitTraits('coach-1')).toEqual(coachPortraitTraits('coach-1'));
    expect(new Set(Array.from({ length: 30 }, (_, i) => JSON.stringify(coachPortraitTraits(`coach-${i}`)))).size).toBeGreaterThan(20);
    const html = renderToStaticMarkup(createElement(CoachPortrait, { id: 'generated', name: 'Alex Smith' }));
    expect(html).toContain('<svg');
    expect(html).toContain('Alex Smith, coach portrait');
  });
  it('uses the retained player face and marks the new coaching role', () => {
    const html = renderToStaticMarkup(createElement(CoachPortrait, { id: 'coach-retired-p1', name: 'Retired star', playerId: 'p1', headshotUrl: '/unrelated.png' }));
    expect(html).toContain('/media/players/p1.png');
    expect(html).toContain('Coach</span>');
    expect(html).toContain('data-suit');
    expect(html).not.toContain('/unrelated.png');
  });
});
