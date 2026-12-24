import { Rng } from '@nba/core';
import { describe, expect, it, vi } from 'vitest';
import {
  CommandRefusalError,
  GAME_ENGINE_VERSION,
  executeCommand,
  isDeadBall,
  LiveGameSession,
  reconcileGameFromEvents,
  simulateGame,
  type GameSimInput,
  type LiveCommandInput,
} from './index.js';
import { buildGoldenTeam } from './goldenFixture.generator.js';

function makeTestInput(seed = 10): GameSimInput {
  return {
    gameId: `test-cmd-${seed}`,
    engineVersion: GAME_ENGINE_VERSION,
    gameSeed: seed,
    home: buildGoldenTeam('H', 50, 10),
    away: buildGoldenTeam('A', 50, 10),
    env: { homeCourtAdvantage: 0.02 },
  };
}

describe('Engine Coaching Commands & Live Game Session', () => {
  it('keeps the adjustment marker and possession comparison identical across normal and batched live steps', () => {
    const normal = new LiveGameSession(makeTestInput(55));
    const fast = new LiveGameSession(makeTestInput(55));
    const command: LiveCommandInput = { teamId: 'H', type: 'SET_TACTIC', payload: { tempo: 1.15 } };
    for (const session of [normal, fast]) {
      session.stepDeadBalls(8);
      session.stepDeadBalls(8);
      session.applyCommand(command);
      expect(session.getState().coachingComparisons?.[0]).toMatchObject({
        marker: { type: 'TACTIC_CHANGE', teamId: 'H' }, possessions: 0, targetPossessions: 8,
        before: { home: expect.any(Number), away: expect.any(Number) }, after: { home: 0, away: 0 },
      });
    }
    const one = normal.stepToNextDeadBall();
    const partial = normal.getState().coachingComparisons![0]!;
    expect(partial.possessions).toBeLessThan(partial.targetPossessions);
    const others = Array.from({ length: 7 }, () => normal.stepToNextDeadBall().newEvents).flat();
    expect(fast.stepDeadBalls(8).newEvents).toEqual([...one.newEvents, ...others]);
    expect(normal.getState()).toEqual(fast.getState());
    const sample = fast.getState().coachingComparisons![0]!;
    expect(sample).toMatchObject({ possessions: 8, after: { home: expect.any(Number), away: expect.any(Number) } });
    fast.stepDeadBalls(8);
    expect(fast.getState().coachingComparisons?.[0]).toEqual(sample);
    fast.applyCommand(command);
    expect(fast.getState().coachingComparisons?.[0]).toEqual(sample);
    fast.applyCommand({ ...command, payload: { tempo: 1 } });
    fast.applyCommand({ ...command, payload: { tempo: 0.85 } });
    expect(fast.getState().coachingComparisons?.[1]).toMatchObject({ possessions: 0, superseded: true });
    expect(fast.getState().coachingComparisons?.[2]).toMatchObject({ possessions: 0 });
  });
  describe('Dead Ball Recognition', () => {
    it('identifies dead-ball events correctly', () => {
      expect(isDeadBall('PERIOD_START')).toBe(true);
      expect(isDeadBall('PERIOD_END')).toBe(true);
      expect(isDeadBall('TIMEOUT')).toBe(true);
      expect(isDeadBall('SUBSTITUTION')).toBe(true);
      expect(isDeadBall('TACTIC_CHANGE')).toBe(true);
      expect(isDeadBall('FOUL')).toBe(true);
      expect(isDeadBall('TURNOVER', { stolen: false })).toBe(true);
      expect(isDeadBall('TURNOVER', { stolen: true })).toBe(false);
      expect(isDeadBall('FREE_THROW', { attempt: 1, ofAttempts: 2 })).toBe(true);
      expect(isDeadBall('FREE_THROW', { attempt: 2, ofAttempts: 2, made: true })).toBe(true);
      expect(isDeadBall('FREE_THROW', { attempt: 2, ofAttempts: 2, made: false })).toBe(false);
      expect(isDeadBall('SHOT', { made: true })).toBe(false);
      expect(isDeadBall('REBOUND', { reboundType: 'DEFENSIVE' })).toBe(false);
      expect(isDeadBall('GAME_END')).toBe(false);
    });
  });

  describe('Invalid Command Refusals (Typed Reasons)', () => {
    it('refuses command when not at a dead ball', () => {
      const input = makeTestInput(1);
      const session = new LiveGameSession(input);
      // Step to live play (simulate past the initial dead ball)
      session.stepToNextDeadBall();
      // Force internal atDeadBall = false to test refusal
      (session as any).atDeadBall = false;
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'TIMEOUT',
          payload: {},
        });
      }).toThrow(CommandRefusalError);

      try {
        session.applyCommand({ teamId: 'H', type: 'TIMEOUT', payload: {} });
      } catch (err: any) {
        expect(err.reason).toBe('NOT_A_DEAD_BALL');
      }
    });

    it('refuses invalid team ID', () => {
      const input = makeTestInput(2);
      const session = new LiveGameSession(input);
      expect(() => {
        session.applyCommand({
          teamId: 'UNKNOWN_TEAM',
          type: 'TIMEOUT',
          payload: {},
        });
      }).toThrowError(/INVALID_TEAM/);
    });

    it('refuses unsupported command type', () => {
      const input = makeTestInput(3);
      const session = new LiveGameSession(input);
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'INVALID_TYPE' as any,
          payload: {},
        });
      }).toThrowError(/INVALID_COMMAND_TYPE/);
    });

    it('refuses substitution when player not found on team', () => {
      const input = makeTestInput(4);
      const session = new LiveGameSession(input);
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SUB',
          payload: { subInId: 'H99', subOutId: 'H0' },
        });
      }).toThrowError(/PLAYER_NOT_FOUND/);
    });

    it('refuses substitution when subOut player is not on court', () => {
      const input = makeTestInput(5);
      const session = new LiveGameSession(input);
      // H5 is on bench initially
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SUB',
          payload: { subInId: 'H6', subOutId: 'H5' },
        });
      }).toThrowError(/PLAYER_NOT_ON_COURT/);
    });

    it('refuses substitution when subIn player is already on court', () => {
      const input = makeTestInput(6);
      const session = new LiveGameSession(input);
      // H0 and H1 are starters on court
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SUB',
          payload: { subInId: 'H1', subOutId: 'H0' },
        });
      }).toThrowError(/PLAYER_ALREADY_ON_COURT/);
    });

    it('refuses substitution when subIn player is unavailable', () => {
      const input = makeTestInput(7);
      // Mark H5 as unavailable
      (input.home.players[5] as any).available = false;
      const session = new LiveGameSession(input);
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SUB',
          payload: { subInId: 'H5', subOutId: 'H0' },
        });
      }).toThrowError(/PLAYER_UNAVAILABLE/);
    });

    it('refuses substitution when subIn player has fouled out', () => {
      const input = makeTestInput(8);
      const session = new LiveGameSession(input);
      // Simulate H5 having 6 fouls
      const h5 = session.teams[0].players.find(p => p.view.playerId === 'H5')!;
      h5.log.pf = 6;
      h5.log.fouledOut = true;
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SUB',
          payload: { subInId: 'H5', subOutId: 'H0' },
        });
      }).toThrowError(/PLAYER_DISQUALIFIED/);
    });

    it('refuses timeout when no timeouts remaining', () => {
      const input = makeTestInput(9);
      const session = new LiveGameSession(input);
      session.teams[0].timeoutsRemaining = 0;
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'TIMEOUT',
          payload: {},
        });
      }).toThrowError(/NO_TIMEOUTS_LEFT/);
    });

    it('refuses invalid tactic values', () => {
      const input = makeTestInput(10);
      const session = new LiveGameSession(input);
      // Empty payload
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: {},
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);

      // Tempo out of bounds
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: { tempo: 1.5 },
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: { tempo: 0.5 },
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);

      // Three point bias out of bounds
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: { threePointBias: 0.5 },
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: { threePointBias: -0.4 },
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);

      // Invalid rotation minutes
      expect(() => {
        session.applyCommand({
          teamId: 'H',
          type: 'SET_TACTIC',
          payload: { rotation: [{ playerId: 'H0', targetMinutes: 50 }] },
        });
      }).toThrowError(/INVALID_TACTIC_VALUE/);
    });
  });

  describe('RNG Neutrality of Commands', () => {
    it('executing commands draws 0 random numbers from Rng', () => {
      const input = makeTestInput(11);
      const session = new LiveGameSession(input);

      const spy = vi.spyOn(Rng.prototype, 'nextU32');

      session.applyCommand({
        teamId: 'H',
        type: 'TIMEOUT',
        payload: { timeoutType: 'FULL' },
      });
      expect(spy).not.toHaveBeenCalled();

      session.applyCommand({
        teamId: 'H',
        type: 'SUB',
        payload: { subInId: 'H5', subOutId: 'H0' },
      });
      expect(spy).not.toHaveBeenCalled();

      session.applyCommand({
        teamId: 'H',
        type: 'SET_TACTIC',
        payload: { tempo: 1.10, threePointBias: 0.10 },
      });
      expect(spy).not.toHaveBeenCalled();

      spy.mockRestore();
    });

    it('RNG trace prior to command is identical to zero-command game', () => {
      const inputBaseline = makeTestInput(12);
      const inputCmd = makeTestInput(12);

      // In baseline, step to 1st dead ball after period start
      const baselineSession = new LiveGameSession(inputBaseline);
      const baselineStep = baselineSession.stepToNextDeadBall();
      expect(baselineStep.event).not.toBeNull();

      // In live session with command, do the exact same step, then apply command
      const cmdSession = new LiveGameSession(inputCmd);
      const cmdStep = cmdSession.stepToNextDeadBall();

      // Events up to this dead ball must be identical
      expect(cmdStep.newEvents.map(e => e.description)).toEqual(baselineStep.newEvents.map(e => e.description));
    });
  });

  describe('Live Session Stepping & Game Playthrough', () => {
    it('steps to completion through successive dead balls', () => {
      const input = makeTestInput(13);
      const session = new LiveGameSession(input);

      let stepCount = 0;
      let timeoutCalled = false;
      let subMade = false;

      while (!session.isGameOver()) {
        const step = session.stepToNextDeadBall();
        stepCount++;
        if (session.isAtDeadBall() && !session.isGameOver()) {
          // Verify we can inspect state
          const state = session.getState();
          expect(state.home.court.length).toBe(5);
          expect(state.away.court.length).toBe(5);
          expect(state.period).toBeGreaterThanOrEqual(1);

          // Apply a timeout early on
          if (!timeoutCalled && state.home.timeoutsRemaining > 0) {
            session.applyCommand({
              teamId: 'H',
              type: 'TIMEOUT',
              payload: { timeoutType: 'FULL' },
            });
            timeoutCalled = true;
            expect(session.getState().home.timeoutsRemaining).toBe(6);
          }

          // Apply a substitution
          if (!subMade && timeoutCalled) {
            const benchPlayer = state.home.bench.find(p => p.available && !p.fouledOut);
            const courtPlayer = state.home.court[0];
            if (benchPlayer && courtPlayer) {
              session.applyCommand({
                teamId: 'H',
                type: 'SUB',
                payload: { subInId: benchPlayer.playerId, subOutId: courtPlayer.playerId },
              });
              subMade = true;
              const newState = session.getState();
              expect(newState.home.court.some(p => p.playerId === benchPlayer.playerId)).toBe(true);
            }
          }
        }
      }

      expect(stepCount).toBeGreaterThan(10);
      expect(timeoutCalled).toBe(true);
      expect(subMade).toBe(true);

      const result = session.getResult();
      expect(result.periods).toBeGreaterThanOrEqual(4);
      expect(result.box.homeScore).not.toBe(result.box.awayScore);
      expect(result.commandLog).toBeDefined();
      expect(result.commandLog!.length).toBe(2);
    });
  });

  describe('Command Determinism and Replay Equivalence', () => {
    it('replay with commands produces identical result, stats, and events as live game', () => {
      const seed = 42;
      const input = makeTestInput(seed);
      const session = new LiveGameSession(input);

      // Apply initial sub at period start
      session.applyCommand({
        teamId: 'H',
        type: 'SUB',
        payload: { subInId: 'H5', subOutId: 'H0' },
      });

      // Apply tactic change
      session.applyCommand({
        teamId: 'H',
        type: 'SET_TACTIC',
        payload: { tempo: 1.12, threePointBias: 0.08 },
      });

      // Simulate to end
      const liveResult = session.simulateToEnd();
      const commandLog = session.getCommandLog();
      expect(commandLog.length).toBe(2);

      // Now replay via simulateGame with sink: 'full' and input.commandLog
      const replayInput: GameSimInput = {
        ...makeTestInput(seed),
        commandLog,
      };
      const replayResult = simulateGame(replayInput, { seed, sink: 'full' });

      // Scores match
      expect(replayResult.box.homeScore).toBe(liveResult.box.homeScore);
      expect(replayResult.box.awayScore).toBe(liveResult.box.awayScore);
      expect(replayResult.periods).toBe(liveResult.periods);
      expect(replayResult.durationDs).toBe(liveResult.durationDs);

      // Player stats match
      for (let i = 0; i < liveResult.playerLogs.length; i++) {
        const liveP = liveResult.playerLogs[i]!;
        const replayP = replayResult.playerLogs[i]!;
        expect(replayP.pts).toBe(liveP.pts);
        expect(replayP.fga).toBe(liveP.fga);
        expect(replayP.courtTimeDs).toBe(liveP.courtTimeDs);
      }

      // Event counts and descriptions match exactly
      expect(replayResult.events!.length).toBe(liveResult.events!.length);
      for (let i = 0; i < liveResult.events!.length; i++) {
        const liveE = liveResult.events![i]!;
        const replayE = replayResult.events![i]!;
        expect(replayE.type).toBe(liveE.type);
        expect(replayE.clockDs).toBe(liveE.clockDs);
        expect(replayE.description).toBe(liveE.description);
      }

      // Stats sink also produces identical non-event box scores
      const statsResult = simulateGame(replayInput, { seed, sink: 'stats' });
      expect(statsResult.box.homeScore).toBe(liveResult.box.homeScore);
      expect(statsResult.box.awayScore).toBe(liveResult.box.awayScore);
      for (let i = 0; i < liveResult.playerLogs.length; i++) {
        expect(statsResult.playerLogs[i]!.pts).toBe(liveResult.playerLogs[i]!.pts);
      }
    });

    it('deterministic replay repeats identically on multiple runs', () => {
      const seed = 77;
      const input = makeTestInput(seed);
      const session = new LiveGameSession(input);

      // Apply mid-game commands
      session.stepToNextDeadBall();
      session.applyCommand({
        teamId: 'H',
        type: 'TIMEOUT',
        payload: { timeoutType: 'FULL' },
      });
      session.applyCommand({
        teamId: 'A',
        type: 'SET_TACTIC',
        payload: { tempo: 0.92, threePointBias: -0.05 },
      });
      const liveResult = session.simulateToEnd();

      const replayInput: GameSimInput = {
        ...makeTestInput(seed),
        commandLog: session.getCommandLog(),
      };

      const run1 = simulateGame(replayInput, { seed, sink: 'full' });
      const run2 = simulateGame(replayInput, { seed, sink: 'full' });

      expect(run1.box.homeScore).toBe(run2.box.homeScore);
      expect(run1.box.awayScore).toBe(run2.box.awayScore);
      expect(run1.events!.map(e => e.description)).toEqual(run2.events!.map(e => e.description));
      expect(run1.box.homeScore).toBe(liveResult.box.homeScore);
    });

    it('reconciles game from events with commands without discrepancies', () => {
      const seed = 99;
      const input = makeTestInput(seed);
      const session = new LiveGameSession(input);

      session.applyCommand({
        teamId: 'H',
        type: 'SUB',
        payload: { subInId: 'H5', subOutId: 'H0' },
      });
      session.applyCommand({
        teamId: 'H',
        type: 'TIMEOUT',
        payload: { timeoutType: 'FULL' },
      });

      const result = session.simulateToEnd();
      const reconciled = reconcileGameFromEvents(result);

      expect(reconciled.finalScore.home).toBe(result.box.homeScore);
      expect(reconciled.finalScore.away).toBe(result.box.awayScore);

      for (const p of result.playerLogs) {
        const recP = reconciled.playerLogs[p.playerId];
        expect(recP).toBeDefined();
        expect(recP!.pts).toBe(p.pts);
        expect(recP!.fgm).toBe(p.fgm);
        expect(recP!.fga).toBe(p.fga);
        expect(recP!.courtTimeDs).toBe(p.courtTimeDs);
      }
    });
  });
});
