import { award, type SaveHandle } from '@nba/schema';
import { priorMipGameScores } from './mipBaseline.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { awardModelContext, awardModelRows, scoreAwardModel, type ModelAward } from './awardModel.js';

/**
 * Season-end ROY, Sixth Man, Most Improved and Clutch Player of the Year.
 * GAME_CONVENTION SEASON_EXTRA_AWARDS_V2 (the real awards are media votes; these have no contract effect and
 * live in the history `award` table, written once when the regular-season vote runs). Scores come from
 * AWARD_MODEL_V2 (`awardModel.ts`), the same model the live ladders show:
 *  - Winner = top qualified player (≥50% of team games and the award's MPG floor).
 *  - SMOY, MIP and CLUTCH also need the 65-game rule as the vote counts it (20+ minute games, prorated to the
 *    games the save simulated). ROY is not a 65-game award in the CBA, so it uses the qualified pool only.
 *  - CLUTCH points come from the engine's shot log (last 5:00 of the 4th/OT in games decided by 5 or fewer).
 * Ties go to the lower player id. A category with no eligible candidate is not awarded.
 */
export const SEASON_EXTRA_AWARDS_MODEL = 'SEASON_EXTRA_AWARDS_V2';
const RULE_GAMES = 65, SEASON_GAMES = 82;

export function awardSeasonExtras(save: SaveHandle, season: number): string[] {
  const { logs, games } = awardModelRows(save, season, '9999-12-31');
  if (!logs.length) return [];
  const teamGames = new Map<string, number>();
  for (const g of games) for (const id of [g.home_team_id, g.away_team_id]) teamGames.set(id, (teamGames.get(id) ?? 0) + 1);
  const required = Math.floor(RULE_GAMES * Math.min(Math.max(0, ...teamGames.values()), SEASON_GAMES) / SEASON_GAMES);
  const prior = priorMipGameScores(save, season, savedMetaColumns(save).currentDate);
  const scored = scoreAwardModel(logs, games, '9999-12-31', awardModelContext(save, season, prior));
  const pick = (type: ModelAward, gated: boolean) => scored[type].find((x) => x.qualified && (!gated || x.counted >= required));
  const picks: [string, ReturnType<typeof pick>][] = [['ROY', pick('ROY', false)], ['SMOY', pick('SMOY', true)], ['MIP', pick('MIP', true)], ['CLUTCH', pick('CLUTCH', true)]];
  const written: string[] = [];
  for (const [type, r] of picks) {
    if (!r) continue;
    save.db.insert(award).values({ id: `season-extra:${season}:${type}`, season, type: type as 'ROY', personId: r.playerId, teamId: r.teamId, rank: 1 }).onConflictDoNothing().run();
    written.push(type);
  }
  return written;
}

/** Per-player clutch points from one game's shot log (see the model note above). */
export function clutchPointsByPlayer(shots: readonly { period: number; clockDs: number; playerId: string; points: number; made: boolean }[], finalMargin: number): Map<string, number> {
  const out = new Map<string, number>();
  if (Math.abs(finalMargin) > 5) return out;
  for (const s of shots) if (s.period >= 4 && s.clockDs <= 3000 && s.made) out.set(s.playerId, (out.get(s.playerId) ?? 0) + s.points);
  return out;
}
