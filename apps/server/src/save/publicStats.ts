import { createHash } from 'node:crypto';
import type { LeagueFile } from '@nba/league-import';

type PublicTable = Record<string, number | null>;
interface PublicPlayerStats {
  /** The importer retains all-team season totals, not historical team identities. */
  teamId: null;
  /** BBRef on/off ratings are not a counting plus/minus total. */
  plusMinus: null;
  totals: PublicTable | null;
  advanced: PublicTable | null;
  perGame: PublicTable | null;
  shooting: PublicTable | null;
  pbp: PublicTable | null;
}

export interface PublicStatsSource {
  version: 1;
  provider: 'BASKETBALL_REFERENCE';
  season: number;
  seasonType: 'REGULAR_SEASON';
  asOf: string;
  teamScope: 'PLAYER_SEASON_ALL_TEAMS';
  /** Original BBRef keys/units: totals.mp is minutes; rates retain source units. */
  units: 'BBREF_DATA_STAT';
  sources: string[];
  /** SHA256 of the saved season/asOf/sources/players payload, not of ratings or a CSV. */
  sourceSha256: string;
  players: Record<string, PublicPlayerStats>;
  /** Older regular-season totals are display history; gameplay still reads the original snapshot. */
  history?: PublicStatsSource[];
  teamHistory?: NonNullable<LeagueFile['historicalTeamStats']>;
}

const TOTAL_KEYS = ['games', 'games_started', 'mp', 'pts', 'fg', 'fga', 'fg3', 'fg3a', 'fg2', 'fg2a', 'ft', 'fta', 'orb', 'drb', 'trb', 'ast', 'stl', 'blk', 'tov', 'pf'];
const ADVANCED_KEYS = ['ts_pct', 'efg_pct', 'usg_pct', 'ortg', 'drtg', 'obpm', 'dbpm', 'bpm', 'vorp', 'ws', 'ws_per_48', 'per', 'ast_pct', 'orb_pct', 'drb_pct', 'trb_pct', 'stl_pct', 'blk_pct', 'tov_pct', 'ows', 'dws'];

function table(raw: Record<string, number> | undefined, keys: string[] = []): PublicTable | null {
  if (!raw) return null;
  return Object.fromEntries([...new Set([...keys, ...Object.keys(raw)])].sort().map(key =>
    [key, typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? raw[key]! : null]));
}

function digest(source: Pick<PublicStatsSource, 'season' | 'asOf' | 'sources' | 'players'>): string {
  return createHash('sha256').update(JSON.stringify({ season: source.season, asOf: source.asOf, sources: source.sources, players: source.players })).digest('hex');
}

/** New saves only. Keep imported history separate from mutable simulated season aggregates. */
function captureSeason(league: LeagueFile, season: number, totalsOnly = false): PublicStatsSource {
  const players = Object.fromEntries([...league.players].sort((a, b) => a.id.localeCompare(b.id)).map(p => {
    const stats = p.stats[season];
    return [p.id, { teamId: null, plusMinus: null, totals: table(stats?.totals, TOTAL_KEYS), advanced: totalsOnly ? null : table(stats?.advanced, ADVANCED_KEYS),
      perGame: totalsOnly ? null : table(stats?.perGame), shooting: totalsOnly ? null : table(stats?.shooting), pbp: totalsOnly ? null : table(stats?.pbp) }];
  }));
  if (totalsOnly) for (const id of Object.keys(players)) if (!players[id]?.totals) delete players[id];
  const payload = { season, asOf: league.meta.asOf, sources: [...league.meta.sources], players };
  return { version: 1, provider: 'BASKETBALL_REFERENCE', seasonType: 'REGULAR_SEASON', teamScope: 'PLAYER_SEASON_ALL_TEAMS', units: 'BBREF_DATA_STAT',
    ...payload, sourceSha256: digest(payload) };
}

export function capturePublicStats(league: LeagueFile): PublicStatsSource {
  const source = captureSeason(league, league.meta.season - 1);
  const history = [league.meta.season - 2, league.meta.season - 3]
    .map(season => captureSeason(league, season, true)).filter(snapshot => Object.keys(snapshot.players).length > 0);
  const teamHistory = league.historicalTeamStats?.filter(entry => entry.season < league.meta.season && entry.season >= league.meta.season - 3);
  return { ...source, ...(history.length ? { history } : {}), ...(teamHistory?.length ? { teamHistory } : {}) };
}

/** No hydration/backfill: legacy saves without this creation-time snapshot stay unavailable. */
export function savedPublicStats(value: unknown, season: number, currentDate: string): PublicStatsSource | undefined {
  if (!value || typeof value !== 'object') return;
  const source = value as PublicStatsSource;
  if (source.version !== 1 || source.provider !== 'BASKETBALL_REFERENCE' || source.season !== season - 1 ||
    source.seasonType !== 'REGULAR_SEASON' || source.teamScope !== 'PLAYER_SEASON_ALL_TEAMS' || source.units !== 'BBREF_DATA_STAT' ||
    typeof source.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(source.asOf) ||
    !Number.isFinite(Date.parse(source.asOf)) || new Date(source.asOf).toISOString().slice(0, 10) !== source.asOf ||
    source.asOf < `${season}-07-01` || source.asOf > currentDate ||
    !Array.isArray(source.sources) || !source.sources.length || source.sources.some(url => typeof url !== 'string') ||
    !source.players || typeof source.players !== 'object' || Array.isArray(source.players) || source.sourceSha256 !== digest(source)) return;
  return source;
}

export interface ImportedPlayerSeason {
  season: number;
  games: number;
  mpg: number | null;
  ppg: number | null;
  rpg: number | null;
  apg: number | null;
  spg: number | null;
  bpg: number | null;
  fgPct: number | null;
  threePct: number | null;
  ftPct: number | null;
  source: string;
  provider?: string;
}

export function importedTeamSeasons(value: unknown, currentDate: string): NonNullable<PublicStatsSource['teamHistory']> {
  if (!value || typeof value !== 'object') return [];
  const candidate = value as PublicStatsSource;
  if (!Number.isInteger(candidate.season)) return [];
  const verified = savedPublicStats(candidate, candidate.season + 1, currentDate);
  if (!Array.isArray(verified?.teamHistory)) return [];
  return verified.teamHistory.filter(entry => entry && Number.isInteger(entry.season) && entry.season <= candidate.season
    && entry.season >= candidate.season - 2 && entry.source === `https://www.basketball-reference.com/leagues/NBA_${entry.season + 1}.html`
    && verified.sources.includes(entry.source) && Array.isArray(entry.rows) && entry.rows.length === 30
    && new Set(entry.rows.map(row => row?.teamId)).size === 30
    && entry.rows.every(row => row && /^[A-Z]{3}$/.test(row.teamId) && Number.isInteger(row.wins) && row.wins >= 0
      && Number.isInteger(row.losses) && row.losses >= 0 && row.wins + row.losses === 82
      && Number.isFinite(row.ppg) && row.ppg > 0 && Number.isFinite(row.oppg) && row.oppg > 0));
}

export function importedPlayerSeasons(value: unknown, id: string, currentDate: string): ImportedPlayerSeason[] {
  if (!value || typeof value !== 'object') return [];
  const candidate = value as PublicStatsSource;
  if (!Number.isInteger(candidate.season)) return [];
  const latest = savedPublicStats(candidate, candidate.season + 1, currentDate);
  if (!latest) return [];
  const older = Array.isArray(latest.history) ? latest.history : [];
  return [latest, ...[latest.season - 1, latest.season - 2].flatMap(season => {
    const entry = older.find(source => source?.season === season && source.asOf === latest.asOf);
    const verified = savedPublicStats(entry, season + 1, currentDate);
    return verified ? [verified] : [];
  })].flatMap(snapshot => {
    const totals = snapshot.players[id]?.totals;
    const games = totals?.games;
    if (!totals || typeof games !== 'number' || !Number.isInteger(games) || games <= 0) return [];
    const number = (key: string) => {
      const value = totals[key];
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    };
    const average = (key: string) => { const value = number(key); return value === null ? null : value / games; };
    const shooting = (made: string, attempts: string) => {
      const m = number(made), a = number(attempts);
      return m !== null && a !== null && a > 0 && m <= a ? 100 * m / a : null;
    };
    const url = snapshot.sources.find(url => url === `https://www.basketball-reference.com/leagues/NBA_${snapshot.season + 1}_totals.html`);
    return [{ season: snapshot.season, games, mpg: average('mp'), ppg: average('pts'), rpg: average('trb'), apg: average('ast'),
      spg: average('stl'), bpg: average('blk'), fgPct: shooting('fg', 'fga'), threePct: shooting('fg3', 'fg3a'), ftPct: shooting('ft', 'fta'),
      source: url ?? 'Basketball Reference' }];
  });
}
