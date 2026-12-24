import { saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { savedSettingsIfAny } from '../save/settingsMemo.js';

const NBA_TEAMS = 'ATL BKN BOS CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK OKC ORL PHI PHX POR SAC SAS TOR UTA WAS';

/** Display authority only: never seed eligibility evidence or enforce jersey rules from this fallback. */
export function historyDisplayThroughSeason(save: SaveHandle): number | undefined {
  const settings = savedSettingsIfAny(save);
  const receipt = settings?.conferenceFinalsHistory as { version?: number; throughSeason?: number } | undefined;
  if (receipt?.version === 1) return receipt.throughSeason;
  const meta = save.db.select().from(saveMeta).get();
  if (!meta || settings?.source !== 'basketball-reference' || meta.createdAt < '2026-07-01') return undefined;
  const firstSeason = Math.min(...save.db.select({ year: season.season }).from(season).all().map(row => row.year));
  if (firstSeason !== 2026 || save.db.select({ id: team.id }).from(team).all().map(row => row.id).sort().join(' ') !== NBA_TEAMS) return undefined;
  return 2025;
}
