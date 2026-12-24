import data from './retired-jersey-stats.json';

export type TeamRecord = { wins: number; losses: number; firstSeason: number; lastSeason: number; sourceUrl: string };
export type RetiredJerseyStat = {
  role: 'PLAYER' | 'COACH' | 'OTHER' | 'FANS';
  /** Label shown instead of the default role name (e.g. "Founder & owner"). */
  roleLabel?: string;
  position?: string;
  games?: number;
  ppg?: number | null;
  rpg?: number | null;
  apg?: number | null;
  seasons?: number;
  /** Start years of the first and last season counted (2019 = 2019-20). */
  firstSeason?: number;
  lastSeason?: number;
  /** Franchise whose stats are shown when it differs from the card's team (explicit ruling only). */
  statsTeamId?: string;
  statsTeamName?: string;
  teamRecord?: TeamRecord;
  sourceUrl: string;
};
export type MissingStat = { teamId: string; honoree: string; reason: string };

export const retiredJerseyStats = data as unknown as { entries: Record<string, RetiredJerseyStat>; missing: MissingStat[] };
export const retiredJerseyStatKey = (teamId: string, honoree: string) => `${teamId}|${honoree}`;
export const retiredJerseyStat = (teamId: string, honoree: string): RetiredJerseyStat | undefined => retiredJerseyStats.entries[retiredJerseyStatKey(teamId, honoree)];

const one = (v: number) => v.toFixed(1);
const span = (first: number, last: number) => `${first}–${last + 1}`;

export function formatAverages(stat: RetiredJerseyStat): string | null {
  const parts = ([[stat.ppg, 'PPG'], [stat.rpg, 'RPG'], [stat.apg, 'APG']] as const).filter(([v]) => typeof v === 'number').map(([v, l]) => `${one(v as number)} ${l}`);
  return parts.length ? parts.join(' · ') : null;
}
export function formatSpan(stat: RetiredJerseyStat): string | null {
  if (stat.firstSeason === undefined || stat.lastSeason === undefined) return null;
  return `${stat.statsTeamName ? `${stat.statsTeamName} ` : ''}${span(stat.firstSeason, stat.lastSeason)}`;
}
export function formatRole(stat: RetiredJerseyStat): string | null {
  if (stat.role === 'PLAYER') return stat.position ?? null;
  return stat.roleLabel ?? (stat.role === 'COACH' ? 'Coach' : null);
}
export function formatTeamRecord(stat: RetiredJerseyStat): string | null {
  const r = stat.teamRecord;
  return r ? `${stat.statsTeamName ? `${stat.statsTeamName} ` : ''}${span(r.firstSeason, r.lastSeason)} · ${r.wins}–${r.losses}` : null;
}
