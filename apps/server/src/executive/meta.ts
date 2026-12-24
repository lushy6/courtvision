import type { AchievementTier } from './catalog.js';

/**
 * Cross-save GM profile meta-progression: identity, level/XP and GM Academy progress.
 * 100% cosmetic. Nothing here is read by any franchise save, free agency, trades or coach signing.
 */

export const GM_STYLES = ['ANALYTICS', 'OLD_SCHOOL', 'PLAYERS_EXEC', 'MONEYBALL'] as const;
export type GmStyle = (typeof GM_STYLES)[number];
export const AVATAR_PRESETS = ['clipboard', 'whistle', 'briefcase', 'trophy', 'film', 'chart', 'handshake', 'crown'] as const;
export type AvatarPreset = (typeof AVATAR_PRESETS)[number];

export interface ExecutiveIdentity {
  name: string;
  avatar: { kind: 'INITIALS' } | { kind: 'PRESET'; preset: AvatarPreset };
  /** Avatar palette: a team's colors (team id), or null for the neutral palette. */
  colorTeamId: string | null;
  favoriteTeamId: string | null;
  style: GmStyle;
}
export const DEFAULT_IDENTITY: ExecutiveIdentity = { name: 'General Manager', avatar: { kind: 'INITIALS' }, colorTeamId: null, favoriteTeamId: null, style: 'ANALYTICS' };

const TEAM_ID = /^[A-Z]{3}$/;
/** Validate a client identity payload; throws a player-facing message. */
export function parseIdentity(raw: unknown): ExecutiveIdentity {
  const b = (raw ?? {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 1 || name.length > 32) throw new Error('GM name must be 1–32 characters.');
  if (/[<>{}]/.test(name)) throw new Error('GM name contains unsupported characters.');
  const a = (b.avatar ?? {}) as Record<string, unknown>;
  const avatar: ExecutiveIdentity['avatar'] = a.kind === 'PRESET' && AVATAR_PRESETS.includes(a.preset as AvatarPreset) ? { kind: 'PRESET', preset: a.preset as AvatarPreset }
    : a.kind === 'INITIALS' ? { kind: 'INITIALS' } : (() => { throw new Error('Choose initials or one of the preset icons.'); })();
  const team = (v: unknown, label: string) => { if (v === null || v === undefined) return null; if (typeof v === 'string' && TEAM_ID.test(v)) return v; throw new Error(`Invalid ${label}.`); };
  if (!GM_STYLES.includes(b.style as GmStyle)) throw new Error('Choose a GM style.');
  return { name, avatar, colorTeamId: team(b.colorTeamId, 'avatar colors'), favoriteTeamId: team(b.favoriteTeamId, 'favorite team'), style: b.style as GmStyle };
}

/** GM Academy topic lessons (content lives in the web app, keyed by these ids). */
export const ACADEMY_LESSONS = [
  'salary-cap', 'bird-rights', 'extensions', 'trades', 'draft', 'free-agency', 'coaching', 'development', 'owner', 'nba-cup',
] as const;
export type AcademyLessonId = (typeof ACADEMY_LESSONS)[number];
export const LESSON_XP = 50;

const TIER_XP: Readonly<Record<AchievementTier, number>> = { Bronze: 100, Silver: 250, Gold: 500, Platinum: 1000 };
const METRIC_XP: Readonly<Record<string, number>> = { regularWins: 2, playoffWins: 10, playoffSeriesWins: 50, finalsAppearances: 250, championships: 1000 };

export function executiveXp(metrics: Readonly<Record<string, number | null>>, earnedTiers: readonly AchievementTier[], lessonsCompleted: number): number {
  let xp = lessonsCompleted * LESSON_XP;
  for (const t of earnedTiers) xp += TIER_XP[t];
  for (const [k, per] of Object.entries(METRIC_XP)) xp += Math.max(0, metrics[k] ?? 0) * per;
  return Math.round(xp);
}

/** Level n needs 250·n(n−1)/2 XP in total: 0, 250, 750, 1500, … */
const LEVEL_STEP = 250;
const xpForLevel = (n: number) => (LEVEL_STEP * n * (n - 1)) / 2;
const TITLES: readonly [number, string][] = [[30, 'Hall of Fame Executive'], [20, 'President of Basketball Operations'], [15, 'Championship Architect'],
  [10, 'Rising Executive'], [6, 'General Manager'], [3, 'Assistant GM'], [1, 'Front Office Intern']];

export interface ExecutiveLevel { level: number; title: string; xp: number; levelXp: number; nextLevelXp: number }
export function executiveLevel(xp: number): ExecutiveLevel {
  const level = Math.max(1, Math.floor((1 + Math.sqrt(1 + (8 * xp) / LEVEL_STEP)) / 2));
  return { level, title: TITLES.find(([min]) => level >= min)![1], xp, levelXp: xpForLevel(level), nextLevelXp: xpForLevel(level + 1) };
}
