import { deriveSeed, Rng } from '@nba/core';
import type { GameResult, GameSimInput, SimulateGameOptions } from './gameTypes.js';
import { chance } from './gameActions.js';
import { checkScheduledCommands } from './gameCommands.js';
import { closeStint, openStint, rotate } from './gameLineups.js';
import { createTeam, emit, GAME_ENGINE_VERSION, recoverBetweenPeriods, validateGame, type GameState } from './gameState.js';
import { resolveGameProfile } from './gameProfile.js';
import { startClutchPeriod } from './clutchRuntime.js';

export { GAME_ENGINE_VERSION } from './gameState.js';

/** Pure deterministic exhibition. Input and options seeds must agree to keep replay metadata unambiguous. */
export function simulateGame(input: GameSimInput, opts: SimulateGameOptions): GameResult {
  validateGame(input, opts);
  const teams = [createTeam(input.home), createTeam(input.away)] as const;
  const result: GameResult = {
    gameId: input.gameId, engineVersion: GAME_ENGINE_VERSION, seed: opts.seed,
    homeTeamId: input.home.id, awayTeamId: input.away.id, periods: 0, durationDs: 0,
    box: { homeScore: 0, awayScore: 0, periodScores: [] }, teamLogs: teams.map(t => t.log),
    playerLogs: teams.flatMap(t => t.players.map(p => p.log)), stints: [], shots: [], energyEnd: [],
    ...(opts.sink === 'full' ? { events: [] } : {}),
    ...(input.commandLog && input.commandLog.length > 0 ? { commandLog: [...input.commandLog] } : {}),
  };
  const s: GameState = { input, result, teams: [teams[0], teams[1]], profile: resolveGameProfile(input.home.gameProfileId), period: 0, clock: 0, shotClock: 240,
    elapsed: 0, eventIndex: 0, rng: new Rng(deriveSeed(opts.seed, 'opening-tip')), source: 'INBOUND' };
  const opening = s.rng.nextInt(0, 1);
  let possession = 0;
  for (let period = 1; ; period++) {
    if (period > 104) throw new Error('Simulation safety limit exceeded: game still tied after 100 overtimes');
    s.period = period; s.clock = period <= 4 ? 7200 : 3000; s.shotClock = 240;
    s.source = 'INBOUND';
    startClutchPeriod(s);
    const before = teams.map(t => t.log.pts);
    for (const t of teams) { t.periodFouls = 0; t.lastTwoFouls = 0; openStint(s, t); }
    if (period > 1) { recoverBetweenPeriods(s); rotate(s); }
    if (period > 4) { for (const t of teams) { t.timeoutsRemaining = 2; } }
    emit(s, 'PERIOD_START', teams[0], `Period ${period} starts`, undefined, 0, undefined, {
      lineup: teams[0].court.map(p => p.view.playerId),
      lineupHome: teams[0].court.map(p => p.view.playerId),
      lineupAway: teams[1].court.map(p => p.view.playerId),
    });
    if (input.commandLog && input.commandLog.length > 0 && s.lastEvent) {
      checkScheduledCommands(s, s.lastEvent.index);
    }
    let offenseIndex = period === 1 || period === 4 ? opening : period <= 4 ? 1 - opening : new Rng(deriveSeed(opts.seed, 'overtime-tip', period)).nextInt(0, 1);
    while (s.clock > 0) {
      const offense = teams[offenseIndex]!; const defense = teams[1 - offenseIndex]!;
      s.activeOffense = offense;
      s.rng = new Rng(deriveSeed(opts.seed, 'possession', possession++));
      s.shotClock = 240;
      let retained = true;
      let chances = 0;
      while (retained && s.clock > 0) {
        if (++chances > 1000) throw new Error('Simulation safety limit exceeded: possession did not terminate');
        retained = chance(s, offense, defense);
        if (input.commandLog && input.commandLog.length > 0 && s.lastEvent?.isDeadBall) {
          checkScheduledCommands(s, s.lastEvent.index);
        }
      }
      offense.log.possessions++;
      offenseIndex = 1 - offenseIndex;
    }
    emit(s, 'PERIOD_END', teams[0], `Period ${period} ends`);
    if (input.commandLog && input.commandLog.length > 0 && s.lastEvent) {
      checkScheduledCommands(s, s.lastEvent.index);
    }
    for (const t of teams) closeStint(s, t);
    result.box.periodScores.push({ period, home: teams[0].log.pts - before[0]!, away: teams[1].log.pts - before[1]! });
    result.periods = period;
    if (period >= 4 && teams[0].log.pts !== teams[1].log.pts) break;
  }
  result.durationDs = s.elapsed;
  result.box.homeScore = teams[0].log.pts; result.box.awayScore = teams[1].log.pts;
  result.energyEnd = teams.flatMap(t => t.players.map(p => ({ playerId: p.view.playerId, energy: p.energy })));
  emit(s, 'GAME_END', teams[0], 'Game final');
  return result;
}
