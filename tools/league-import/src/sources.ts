import { join } from 'node:path';
import { CachedFetcher } from './fetch.js';
import { TEAMS } from './teams.js';

export const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
export const RAW_DIR = join(REPO_ROOT, 'data', 'raw', 'bbref');

const BBREF = 'https://www.basketball-reference.com';

export const urls = {
  contracts: (bbrefTeam: string) => `${BBREF}/contracts/${bbrefTeam}.html`,
  /** `endYear` is BBRef's season label: 2027 = 2026-27. */
  leagueTable: (endYear: number, table: 'per_game' | 'advanced' | 'totals' | 'per_poss' | 'shooting' | 'play-by-play') =>
    `${BBREF}/leagues/NBA_${endYear}_${table}.html`,
  leagueSeason: (endYear: number) => `${BBREF}/leagues/NBA_${endYear}.html`,
  teamSeason: (bbrefTeam: string, endYear: number) => `${BBREF}/teams/${bbrefTeam}/${endYear}.html`,
};

export function makeFetcher(offline = false): CachedFetcher {
  return new CachedFetcher({ cacheDir: RAW_DIR, offline, log: (m) => console.error(m) });
}

export async function fetchAllContracts(f: CachedFetcher): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const t of TEAMS) out.set(t.id, await f.get(urls.contracts(t.bbref)));
  return out;
}
