import { person, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import statisticsAsset from './nba-season-statistics.json' with { type: 'json' };
import { historyDisplayThroughSeason } from './historyDisplay.js';
import { estimateNbaHistoricalAdvanced } from './nbaHistoricalAdvanced.js';
import type { LeagueStatsDto, LeagueStatsRowDto } from '../stats/leagueStats.js';
import { importedPlayerSeasons, type ImportedPlayerSeason } from '../save/publicStats.js';

type HistoricalPlayer = { name: string; teamId: string; gp: number; minutes: number; pts: number; rebounds: number; ast: number; stl: number; blk: number; tov: number; fgm: number; fga: number; fg3m: number; fg3a: number; ftm: number; fta: number; tsPct: number | null; efgPct: number | null; usgPct: number | null; nbaId: number; birthDate: string | null; bioSource: string | null; position: string | null; teamCount: number; orb: number; drb: number; pf: number; plusMinus: number } & {
  nbaId?: number; birthDate?: string | null; orb?: number; drb?: number; pf?: number; plusMinus?: number;
};
type HistoricalTeam = { teamId: string; wins: number; losses: number; ppg: number; oppg: number; ortg: number | null; drtg: number | null; netRating: number | null; pace: number | null; nbaId: number; name?: string } & { name?: string };
type HistoricalSeason = { season: number; sources: Array<{ url: string; retrievedOn?: string; sha256: string }> } & { players: HistoricalPlayer[]; teams: HistoricalTeam[]; completedOn?: string };
const asset = statisticsAsset as unknown as { source: typeof statisticsAsset.source; seasons: HistoricalSeason[] };

export const nbaStatisticsSource = asset.source;
export function nbaStatisticsSourceFor(season: number): NonNullable<LeagueStatsDto['importedSource']> {
  return season >= 2004 && season <= 2025 ? { provider: 'League Stats', url: `https://www.nba.com/stats/players/traditional?Season=${season}-${String(season + 1).slice(-2)}&PerMode=Totals`,
    license: 'https://www.nba.com/termsofuse', licenseLabel: 'League terms',
    retrievedOn: (season < 2014 ? asset.seasons.find(row => row.season === season)?.sources[0]?.retrievedOn : null) ?? '2026-11-21',
    ...(season > 2022 ? { estimates: asset.source } : {}) } : asset.source;
}
const nameKey = (name: string) => {
  const key = name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  // Explicit League spelling for Quill Ashvale (official ID 202710); birth evidence is still required for links.
  return key === 'jimmybutleriii' ? 'jimmybutler' : key;
};
export function nbaHistoryIdentity(season: number, name: string) {
  // Explicit League award-page spellings for these two verified official identities; no fuzzy matching.
  const sourceAliases: Record<string, string> = { herbjones: 'Kellan Ashvale', ggjacksonii: 'Hollis Ashvale' };
  const key = nameKey(sourceAliases[nameKey(name)] ?? name);
  const matches = asset.seasons.find(s => s.season === season)?.players.filter(p => nameKey(p.name) === key) ?? [];
  return matches.length === 1 && matches[0]?.nbaId ? matches[0] : undefined;
}

export function nbaSeasonsBeforeSave(save: SaveHandle, date: string) {
  const throughSeason = historyDisplayThroughSeason(save);
  return throughSeason === undefined ? [] : asset.seasons.filter(row => row.season <= throughSeason && (row.completedOn ?? `${row.season + 1}-07-01`) <= date);
}

export function nbaLeagueStatistics(
  season: ReturnType<typeof nbaSeasonsBeforeSave>[number],
  people: ReadonlyMap<string, string>,
  birthDates: ReadonlyMap<string, string | null> = new Map(),
): LeagueStatsDto {
  const byName = new Map<string, string | null>();
  for (const [id, name] of people) {
    const key = nameKey(name);
    byName.set(key, byName.has(key) ? null : id);
  }
  const qualifiedMinGames = Math.ceil(Math.max(...season.teams.map(t => t.wins + t.losses)) * 0.7);
  const advanced = estimateNbaHistoricalAdvanced(season);
  const rows: LeagueStatsRowDto[] = season.players.map((row, index) => {
    const key = nameKey(row.name);
    const candidate = byName.get(key);
    const playerId = row.nbaId ? candidate && row.birthDate && birthDates.get(candidate) === row.birthDate ? candidate : null : candidate;
    return { ...row, playerId: playerId ?? `nba-history:${row.nbaId ?? key}`, profileAvailable: !!playerId, position: null,
      ...(row.nbaId ? { photoId: `nba-${row.nbaId}` } : {}),
      usgPct: row.usgPct === null ? null : row.usgPct * 100,
      teams: [row.teamId], gs: null, plusMinus: row.plusMinus ?? null, orb: row.orb ?? null, drb: row.drb ?? null, pf: row.pf ?? null,
      ...advanced[index]!,
      onOff: null, qualified: row.gp >= qualifiedMinGames };
  });
  return { season: season.season, seasonType: 'REGULAR_SEASON', qualifiedMinGames, rows, advancedEstimated: true, importedSource: nbaStatisticsSourceFor(season.season) };
}

function nbaPlayerStatistics(seasons: ReturnType<typeof nbaSeasonsBeforeSave>, name: string, birthDate: string | null) {
  const key = nameKey(name);
  return [...seasons].reverse().flatMap(season => {
    const matches = season.players.filter(row => nameKey(row.name) === key);
    const row = matches.length === 1 ? matches[0] : undefined;
    if (!row || row.gp <= 0 || row.nbaId && (!row.birthDate || row.birthDate !== birthDate)) return [];
    const pct = (made: number, attempted: number) => attempted > 0 ? made / attempted * 100 : null;
    return [{ season: season.season, games: row.gp, mpg: row.minutes / row.gp, ppg: row.pts / row.gp,
      rpg: row.rebounds / row.gp, apg: row.ast / row.gp, spg: row.stl / row.gp, bpg: row.blk / row.gp,
      fgPct: pct(row.fgm,row.fga), threePct: pct(row.fg3m,row.fg3a), ftPct: pct(row.ftm,row.fta),
      source: season.sources[0]!.url, provider: nbaStatisticsSourceFor(season.season).provider }];
  });
}

export function preFranchisePlayerStatistics(save: SaveHandle, snapshot: unknown, playerId: string, name: string, date: string): ImportedPlayerSeason[] {
  const imported = importedPlayerSeasons(snapshot, playerId, date);
  const covered = new Set(imported.map(row => row.season));
  const birthDate = save.db.select({ value: person.birthDate }).from(person).where(eq(person.id, playerId)).get()?.value ?? null;
  const bundled = nbaPlayerStatistics(nbaSeasonsBeforeSave(save, date), name, birthDate).filter(row => !covered.has(row.season));
  return [...imported, ...bundled].sort((a, b) => b.season - a.season);
}
