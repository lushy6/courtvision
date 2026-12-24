import type { ExecutiveIdentity, ExecutiveProfileDto, GmStyle } from '@nba/server/api';

/** Mirrors apps/server/src/executive/meta.ts (web never imports server runtime code). */
export const DEFAULT_IDENTITY: ExecutiveIdentity = { name: 'General Manager', avatar: { kind: 'INITIALS' }, colorTeamId: null, favoriteTeamId: null, style: 'ANALYTICS' };
export const GM_STYLE_LABEL: Record<GmStyle, string> = { ANALYTICS: 'Analytics', OLD_SCHOOL: 'Old School', PLAYERS_EXEC: "Players' Exec", MONEYBALL: 'Moneyball' };

export const UNAVAILABLE_PROFILE: ExecutiveProfileDto = {
  profileId: 'unavailable', metrics: {}, lineages: 0, achievements: [], identity: DEFAULT_IDENTITY, identitySet: false,
  level: { level: 1, title: 'Front Office Intern', xp: 0, levelXp: 0, nextLevelXp: 250 }, academy: { completed: [], total: 10 }, hasSeenOnboardingPrompt: true,
};

export const initials = (name: string) => name.split(' ').filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || 'GM';
export const levelProgress = (l: ExecutiveProfileDto['level']) => l.nextLevelXp > l.levelXp ? Math.min(1, (l.xp - l.levelXp) / (l.nextLevelXp - l.levelXp)) : 1;
