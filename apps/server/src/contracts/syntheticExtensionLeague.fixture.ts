import type { LeagueFile } from '@nba/league-import';
import type { SaveHandle } from '@nba/schema';

/** TEST-ONLY fictional extension world. Existing tests rewrite contracts and simulate past awards;
 * relabel WAS throughout all team references so those assertions never acquire real League award history.
 * Keeps the 30-team shape and CHI/BOS identities. No production import bypass exists.
 */
export function syntheticExtensionLeague(league: LeagueFile): LeagueFile {
  const result=JSON.parse(JSON.stringify(league).replaceAll('WAS','TEST_WAS')) as LeagueFile;
  result.meta.asOf='2026-07-01'; // earliest modeled current-season noon; revisions cannot predate seed authority.
  return result;
}
/** Custom fixture calendars are immutable successors of any generated seed calendar. */
export function seededWindowPredecessor(save: SaveHandle, kind: string, season: number | null): string | null {
  if (kind!=='EXTENSION_WINDOWS') return null;
  const row=save.sqlite.prepare("SELECT id FROM cba_evidence WHERE kind='EXTENSION_WINDOWS' AND subject_id='LEAGUE' AND contract_id IS NULL AND season=? ORDER BY effective_at DESC,rowid DESC LIMIT 1").get(season) as {id:string}|undefined;
  return row?.id ?? null;
}
