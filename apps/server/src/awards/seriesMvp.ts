import { award, type SaveHandle } from '@nba/schema';
import { awardConferenceMvp } from './conferenceMvp.js';

/**
 * League Finals MVP retains GAME_CONVENTION SERIES_MVP_V1 (the real award is a media vote): the series winner's player with the highest
 * total Game Score across the series' games; ties go to more points, then the lower player id. Written once,
 * when the series is decided, into the history `award` table (no contract effect).
 * Conference trophies use the separately versioned, saved-clinch/coverage-checked GAME_CONFERENCE_MVP_V1 ballot.
 */
export const SERIES_MVP_MODEL = 'SERIES_MVP_V1';
export type SeriesMvpType = 'FINALS_MVP' | 'ECF_MVP' | 'WCF_MVP';

export function seriesMvpType(round: string, conference: string | null): SeriesMvpType | null {
  if (round === 'FINALS') return 'FINALS_MVP';
  if (round === 'CONF_FINALS') return conference === 'EAST' ? 'ECF_MVP' : conference === 'WEST' ? 'WCF_MVP' : null;
  return null;
}

export function awardSeriesMvp(save: SaveHandle, season: number, series: { id: string; round: string; conference: string | null; winnerTeamId: string | null }): { playerId: string; type: SeriesMvpType } | null {
  const type = seriesMvpType(series.round, series.conference);
  if (!type || !series.winnerTeamId) return null;
  if (type !== 'FINALS_MVP') return awardConferenceMvp(save,season,series);
  const best = save.sqlite.prepare(`SELECT l.player_id AS playerId, SUM(l.game_score) AS gs, SUM(l.pts) AS pts FROM player_game_log l JOIN game g ON g.id=l.game_id
    WHERE g.series_id=? AND g.status='FINAL' AND l.team_id=? AND l.game_score IS NOT NULL GROUP BY l.player_id ORDER BY gs DESC, pts DESC, l.player_id LIMIT 1`)
    .get(series.id, series.winnerTeamId) as { playerId: string; gs: number; pts: number } | undefined;
  if (!best) return null; // imported score-only games carry no box score: nothing truthful to award
  save.db.insert(award).values({ id: `series-mvp:${series.id}`, season, type, personId: best.playerId, teamId: series.winnerTeamId, rank: 1 }).onConflictDoNothing().run();
  return { playerId: best.playerId, type };
}
