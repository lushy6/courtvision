import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CoachPerkViewDto } from '@nba/server/api';
import { CoachSkills } from './coach-skills';
vi.mock('../lib/coaching-actions', () => ({ upgradeCoachPerkAction: vi.fn() }));
const skills: CoachPerkViewDto = { staffId: 'coach', xp: 1000, points: 4, manual: true, nextPointAt: 1100,
  perks: [{ id: 'ATO_SAVANT', branch: 'SIDELINE_TACTICIAN', tier: 3, nextCost: null, unsupported: null },
    { id: 'SHOT_DOCTOR', branch: 'PLAYER_WHISPERER', tier: 0, nextCost: 1, unsupported: null },
    { id: 'BADGE_FORGER', branch: 'PLAYER_WHISPERER', tier: 0, nextCost: null, unsupported: 'Badges are derived; no badge XP exists.' }],
  receipts: [{ key: 'coy:2026', xp: 100, source: 'COACH_OF_THE_YEAR', season: 2026 }], modelNote: 'Saved GAME model.' };
describe('coach skills controls', () => {
  it('exposes tier costs, maximums, truthful unavailable perks and saved XP evidence', () => {
    const html = renderToStaticMarkup(createElement(CoachSkills, { skills }));
    for (const text of ['Coach skill tree', '4 skill points', 'Gold is the maximum tier', 'Unavailable', 'no badge XP exists', 'Upgrade Shot Doctor to Bronze for 1 skill points', 'Coach of the Year', '100 XP', 'do not stack across seasons']) expect(html).toContain(text);
    expect(html).not.toContain('Upgrade Badge Forger'); expect(html).not.toContain('Upgrade ATO Savant');
  });
  it('disables upgrades that exceed available points', () => {
    const html = renderToStaticMarkup(createElement(CoachSkills, { skills: { ...skills, points: 0 } }));
    expect(html).toMatch(/disabled=""[^>]*aria-label="Upgrade Shot Doctor/);
  });
});
