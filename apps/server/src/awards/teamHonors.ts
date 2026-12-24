import { award, seasonAwardRun, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { awardModelContext, awardModelRows, scoreAwardModel } from './awardModel.js';

/** All-Defensive teams use the saved DPOY ballot order (positionless, as on the real ballot since 2023-24; the
 * ballot only holds 65-game-eligible, qualified players). All-Rookie teams use the AWARD_MODEL_V2 ROY score with no
 * 65-game gate (the CBA rule does not cover it), among rookies who played at least a quarter of their team's games.
 * These history honors never create contract-eligibility accolades. */
export function awardSeasonTeams(save: SaveHandle, season: number) {
  const run = save.db.select().from(seasonAwardRun).where(eq(seasonAwardRun.season, season)).all().find(row => row.status === 'RECOGNIZED');
  if (!run) return;
  const defenders = run.pool.filter(p => p.status === 'ELIGIBLE' && p.loggedGames > 0 && (p.ballots?.DPOY?.voterCount ?? 0) > 0 && p.tieKeys?.DPOY)
    .sort((a, b) => b.ballots!.DPOY!.scoreMicroPointSum / b.ballots!.DPOY!.voterCount - a.ballots!.DPOY!.scoreMicroPointSum / a.ballots!.DPOY!.voterCount || a.tieKeys!.DPOY.localeCompare(b.tieKeys!.DPOY));
  const { logs, games } = awardModelRows(save, season, '9999-12-31');
  const rookies = scoreAwardModel(logs, games, '9999-12-31', awardModelContext(save, season, new Map())).ROY
    .filter(r => r.teamGames > 0 && r.played * 4 >= r.teamGames).map(r => ({ playerId: r.playerId, teamId: r.teamId }));
  const groups = [
    { prefix: 'ALL_DEF', players: defenders.map(p => ({ playerId: p.playerId, teamId: p.primaryTeamId })) },
    { prefix: 'ALL_ROOKIE', players: rookies },
  ];
  for (const group of groups) for (const [index, player] of group.players.slice(0, 10).entries()) {
    const type = `${group.prefix}_${index < 5 ? 1 : 2}` as 'ALL_DEF_1' | 'ALL_DEF_2' | 'ALL_ROOKIE_1' | 'ALL_ROOKIE_2';
    save.db.insert(award).values({ id: `season-team:${season}:${type}:${player.playerId}`, season, type, personId: player.playerId, teamId: player.teamId, rank: index % 5 + 1 }).onConflictDoNothing().run();
  }
}
