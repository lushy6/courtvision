import { saveMeta, type SaveHandle } from '@nba/schema';

export interface CupHistoryEntry {
  winnerTeamId: string;
  runnerUpTeamId?: string;
  mvpPlayerId?: string | null;
  championPlayerIds?: string[];
}
export function recordedCups(save: SaveHandle): Record<string, CupHistoryEntry> {
  const value = save.db.select().from(saveMeta).get()!.settings.cupHistory;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([year, row]) => /^\d{4}$/.test(year) && row && typeof row === 'object' && typeof row.winnerTeamId === 'string'));
}

/** Saved Cup results are separate from League Finals and CBA award-eligibility evidence. No writes/backfill on read. */
export function cupHonors(save: SaveHandle) {
  return Object.entries(recordedCups(save)).flatMap(([year, cup]) => {
    const season = Number(year);
    // Legacy saves can establish final participants from retained box scores, never today's roster.
    const ids = Array.isArray(cup.championPlayerIds) ? cup.championPlayerIds : (save.sqlite.prepare(`SELECT DISTINCT l.player_id AS id FROM player_game_log l JOIN game g ON g.id=l.game_id
      WHERE g.season=? AND g.season_type='CUP_FINAL' AND g.status='FINAL' AND g.is_cup_game=1 AND l.team_id=?
      AND ((g.home_team_id=? AND g.home_score>g.away_score) OR (g.away_team_id=? AND g.away_score>g.home_score))`).all(season, cup.winnerTeamId, cup.winnerTeamId, cup.winnerTeamId) as { id: string }[]).map(r => r.id);
    const result = [...new Set(ids.filter(id => typeof id === 'string'))].map(personId => ({ id: `cup:${season}:${personId}`, season, type: 'CUP', personId, teamId: cup.winnerTeamId, rank: 1 }));
    if (typeof cup.mvpPlayerId === 'string' && cup.mvpPlayerId) result.push({ id: `cup-mvp:${season}`, season, type: 'CUP_MVP', personId: cup.mvpPlayerId, teamId: cup.winnerTeamId, rank: 1 });
    return result;
  });
}
