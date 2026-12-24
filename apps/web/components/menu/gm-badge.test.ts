import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { GmAvatar, GmBadge } from './gm-badge';
import { UNAVAILABLE_PROFILE, initials, levelProgress } from '../../lib/executive';
vi.mock('../../app/menu/executive/actions', () => ({ saveIdentityAction: vi.fn() }));

describe('GM badge', () => {
  it('shows name and level, disabled when the profile is unavailable', () => {
    const html = renderToStaticMarkup(createElement(GmBadge, { initial: UNAVAILABLE_PROFILE, saveLoaded: false }));
    expect(html).toContain('General Manager'); expect(html).toContain('Lv 1'); expect(html).toContain('disabled');
  });
  it('renders initials or a preset icon on the team palette', () => {
    expect(initials('sam presti jr')).toBe('SP');
    const id = { ...UNAVAILABLE_PROFILE.identity, name: 'Ann Lee', colorTeamId: 'BOS' };
    expect(renderToStaticMarkup(createElement(GmAvatar, { identity: id }))).toContain('AL');
    expect(renderToStaticMarkup(createElement(GmAvatar, { identity: { ...id, avatar: { kind: 'PRESET', preset: 'crown' } } }))).toContain('<svg');
  });
  it('level progress is a 0–1 fraction', () => {
    expect(levelProgress({ level: 2, title: '', xp: 500, levelXp: 250, nextLevelXp: 750 })).toBe(0.5);
  });
});
