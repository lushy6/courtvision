import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import { createSaveFromLeague } from '@nba/server';
import { openSaveDb, type SaveHandle } from '@nba/schema';

/** Never replaces an existing franchise. App files may be read-only; saves live in userData. */
export function openDesktopSave(savePath: string, leaguePath: string): SaveHandle {
  if (existsSync(savePath)) return openSaveDb(savePath);
  if (!existsSync(leaguePath)) throw new Error(`Bundled league data is missing: ${leaguePath}`);
  const league = JSON.parse(readFileSync(leaguePath, 'utf8')) as LeagueFile;
  mkdirSync(dirname(savePath), { recursive: true });
  return createSaveFromLeague(savePath, league, {
    name: 'default', userTeamId: 'BOS', saveSeed: randomBytes(4).readUInt32LE(),
  });
}
