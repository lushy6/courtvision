import { deriveSeed, Rng } from '@nba/core';
import type { Position } from '@nba/schema/enums';
import type { StoredCommand } from '@nba/schema';
import { chance } from './gameActions.js';
import {
  executeCommand,
  isDeadBall,
  type CommandRefusalReason,
  CommandRefusalError,
  type LiveCommandInput,
} from './gameCommands.js';
import { closeStint, openStint, rotate } from './gameLineups.js';
import { foulCaution } from './schemeTactics.js';
import { resolveGameProfile } from './gameProfile.js';
import { startClutchPeriod } from './clutchRuntime.js';
import {
  createTeam,
  emit,
  GAME_ENGINE_VERSION,
  recoverBetweenPeriods,
  validateGame,
  type GameState,
  type PlayerState,
  type TeamState,
} from './gameState.js';
import type { GameResult, GameSimInput, PlayEvent, ShotZone, SimulateGameOptions, TeamTactics } from './gameTypes.js';

export interface LivePlayerView {
  playerId: string;
  name: string;
  positions: readonly Position[];
  pts: number;
  pf: number;
  energy: number;
  courtTimeDs: number;
  available: boolean;
  fouledOut: boolean;
  inFoulTrouble?: boolean;
}

export interface LiveTeamView {
  id: string;
  name: string;
  score: number;
  timeoutsRemaining: number;
  timeoutsUsed: number;
  periodFouls?: number;
  tactics: TeamTactics;
  court: LivePlayerView[];
  bench: LivePlayerView[];
}

type Score = { home: number; away: number };
const COACHING_SAMPLE_POSSESSIONS = 8;

export interface LiveCoachingComparison {
  marker: PlayEvent;
  possessions: number;
  targetPossessions: number;
  before: Score | null;
  after: Score;
  superseded?: boolean;
}
type LiveComparisonRecord = { sample: LiveCoachingComparison; start: Score };

export interface LiveGameStateView {
  gameId: string;
  period: number;
  clockDs: number;
  shotClockDs: number;
  home: LiveTeamView;
  away: LiveTeamView;
  possessionTeamId: string;
  atDeadBall: boolean;
  isGameOver: boolean;
  lastEvent: PlayEvent | null;
  recentEvents: PlayEvent[];
  coachingComparisons?: LiveCoachingComparison[];
  lastShot: {
    period: number;
    clockDs: number;
    teamId: string;
    playerId: string;
    shooterName: string;
    zone: ShotZone;
    made: boolean;
    points: number;
  } | null;
}

export class LiveGameSession {
  public readonly s: GameState;
  public readonly input: GameSimInput;
  public readonly opts: SimulateGameOptions;
  public readonly teams: [TeamState, TeamState];
  public readonly result: GameResult;

  private period = 1;
  private openingTip = 0;
  private offenseIndex = 0;
  private possession = 0;
  private beforePeriodPts: [number, number] = [0, 0];
  private gameOver = false;
  private atDeadBall = true;
  private inRetainedPossession = false;
  private possessionScores: Score[] = [{ home: 0, away: 0 }];
  private comparisons: LiveComparisonRecord[] = [];
  private latestComparison = new Map<string, LiveComparisonRecord>();

  constructor(input: GameSimInput, opts?: Partial<SimulateGameOptions>) {
    const fullOpts: SimulateGameOptions = {
      seed: opts?.seed ?? input.gameSeed,
      sink: opts?.sink ?? 'full',
    };
    validateGame(input, fullOpts);
    this.input = input;
    this.opts = fullOpts;

    const homeTeam = createTeam(input.home);
    const awayTeam = createTeam(input.away);
    this.teams = [homeTeam, awayTeam];

    this.result = {
      gameId: input.gameId,
      engineVersion: GAME_ENGINE_VERSION,
      seed: fullOpts.seed,
      homeTeamId: input.home.id,
      awayTeamId: input.away.id,
      periods: 0,
      durationDs: 0,
      box: { homeScore: 0, awayScore: 0, periodScores: [] },
      teamLogs: [homeTeam.log, awayTeam.log],
      playerLogs: [...homeTeam.players.map(p => p.log), ...awayTeam.players.map(p => p.log)],
      stints: [],
      shots: [],
      energyEnd: [],
      events: [],
      ...(input.commandLog && input.commandLog.length > 0 ? { commandLog: [...input.commandLog] } : {}),
    };

    this.s = {
      input: this.input,
      result: this.result,
      teams: this.teams,
      profile: resolveGameProfile(input.home.gameProfileId),
      period: 1,
      clock: 7200,
      shotClock: 240,
      elapsed: 0,
      eventIndex: 0,
      rng: new Rng(deriveSeed(fullOpts.seed, 'opening-tip')),
      source: 'INBOUND',
    };

    startClutchPeriod(this.s);
    this.openingTip = this.s.rng.nextInt(0, 1);
    this.offenseIndex = this.openingTip;
    this.beforePeriodPts = [0, 0];

    for (const t of this.teams) {
      t.periodFouls = 0;
      t.lastTwoFouls = 0;
      openStint(this.s, t);
    }

    emit(this.s, 'PERIOD_START', this.teams[0], 'Period 1 starts', undefined, 0, undefined, {
      lineup: this.teams[0].court.map(p => p.view.playerId),
      lineupHome: this.teams[0].court.map(p => p.view.playerId),
      lineupAway: this.teams[1].court.map(p => p.view.playerId),
    });

    this.atDeadBall = true;
  }

  public isGameOver(): boolean {
    return this.gameOver;
  }

  public isAtDeadBall(): boolean {
    return this.atDeadBall;
  }

  public getResult(): GameResult {
    return this.result;
  }

  public getCommandLog(): StoredCommand[] {
    return this.input.commandLog ?? [];
  }

  public applyCommand(cmd: LiveCommandInput): StoredCommand {
    if (this.gameOver) {
      throw new CommandRefusalError('NOT_A_DEAD_BALL', 'Game has ended; no further commands allowed');
    }
    if (!this.atDeadBall) {
      throw new CommandRefusalError('NOT_A_DEAD_BALL', 'Commands can only be applied at defined dead-ball points');
    }

    const team = cmd.type === 'SET_TACTIC' ? this.teams.find(t => t.view.id === cmd.teamId) : undefined;
    const beforeTactics = team ? { ...team.view.tactics } : null;
    const beforeMinutes = team?.players.map(p => p.target);
    const stored = executeCommand(this.s, cmd, {
      requireDeadBall: false,
      possession: this.possession,
      recordToInputLog: true,
    });
    const marker = this.result.events?.at(-1);
    if (team && beforeTactics && marker?.type === 'TACTIC_CHANGE'
      && (JSON.stringify(beforeTactics) !== JSON.stringify(team.view.tactics)
        || team.players.some((p, i) => p.target !== beforeMinutes?.[i]))) {
      const prior = this.possessionScores.at(-(COACHING_SAMPLE_POSSESSIONS + 1));
      const recent = this.possessionScores.at(-1)!;
      const previous = this.latestComparison.get(team.view.id);
      if (previous && previous.sample.possessions < COACHING_SAMPLE_POSSESSIONS) {
        previous.sample = { ...previous.sample, superseded: true };
      }
      const comparison = {
        start: this.currentScore(),
        sample: { marker, possessions: 0, targetPossessions: COACHING_SAMPLE_POSSESSIONS,
          before: prior ? this.scoreDelta(recent, prior) : null, after: { home: 0, away: 0 } },
      };
      this.comparisons.push(comparison);
      this.latestComparison.set(team.view.id, comparison);
    }
    this.atDeadBall = true;
    return stored;
  }

  public stepToNextDeadBall(): { event: PlayEvent | null; isGameOver: boolean; newEvents: PlayEvent[] } {
    if (this.gameOver) {
      return { event: null, isGameOver: true, newEvents: [] };
    }

    const startEventCount = this.result.events?.length ?? 0;
    this.atDeadBall = false;

    while (!this.atDeadBall && !this.gameOver) {
      if (this.s.clock <= 0) {
        emit(this.s, 'PERIOD_END', this.teams[0], `Period ${this.period} ends`);
        for (const t of this.teams) closeStint(this.s, t);
        this.result.box.periodScores.push({
          period: this.period,
          home: this.teams[0].log.pts - this.beforePeriodPts[0],
          away: this.teams[1].log.pts - this.beforePeriodPts[1],
        });
        this.result.periods = this.period;

        if (this.period >= 4 && this.teams[0].log.pts !== this.teams[1].log.pts) {
          this.finishGame();
          break;
        }

        // Advance to next period (regulation or overtime)
        this.period++;
        this.s.period = this.period;
        this.s.clock = this.period <= 4 ? 7200 : 3000;
        this.s.shotClock = 240;
        this.s.source = 'INBOUND';
        startClutchPeriod(this.s);
        this.beforePeriodPts = [this.teams[0].log.pts, this.teams[1].log.pts];

        for (const t of this.teams) {
          t.periodFouls = 0;
          t.lastTwoFouls = 0;
          openStint(this.s, t);
        }
        recoverBetweenPeriods(this.s);
        rotate(this.s);

        if (this.period > 4) {
          for (const t of this.teams) t.timeoutsRemaining = 2;
        }

        emit(this.s, 'PERIOD_START', this.teams[0], `Period ${this.period} starts`, undefined, 0, undefined, {
          lineup: this.teams[0].court.map(p => p.view.playerId),
          lineupHome: this.teams[0].court.map(p => p.view.playerId),
          lineupAway: this.teams[1].court.map(p => p.view.playerId),
        });

        this.offenseIndex =
          this.period === 1 || this.period === 4
            ? this.openingTip
            : this.period <= 4
              ? 1 - this.openingTip
              : new Rng(deriveSeed(this.opts.seed, 'overtime-tip', this.period)).nextInt(0, 1);

        this.atDeadBall = true;
        break;
      }

      const offense = this.teams[this.offenseIndex]!;
      this.s.activeOffense = offense;
      const defense = this.teams[1 - this.offenseIndex]!;

      if (!this.inRetainedPossession) {
        this.s.rng = new Rng(deriveSeed(this.opts.seed, 'possession', this.possession++));
        this.s.shotClock = 240;
      }

      const retained = chance(this.s, offense, defense);

      if (retained && this.s.clock > 0) {
        this.inRetainedPossession = true;
      } else {
        this.inRetainedPossession = false;
        offense.log.possessions++;
        this.recordCompletedPossession();
        this.offenseIndex = 1 - this.offenseIndex;
      }

      if (this.s.lastEvent && this.s.lastEvent.isDeadBall) {
        this.atDeadBall = true;
        break;
      }
    }

    const endEvents = this.result.events ?? [];
    const newEvents = endEvents.slice(startEventCount);
    const lastEvent = newEvents.length > 0 ? newEvents[newEvents.length - 1]! : null;

    return {
      event: lastEvent,
      isGameOver: this.gameOver,
      newEvents,
    };
  }

  public stepDeadBalls(count: number): { steps: number; event: PlayEvent | null; isGameOver: boolean; newEvents: PlayEvent[] } {
    const events: PlayEvent[] = [];
    let steps = 0;
    for (; steps < count && !this.gameOver; steps++) events.push(...this.stepToNextDeadBall().newEvents);
    return { steps, event: events.at(-1) ?? null, isGameOver: this.gameOver, newEvents: events };
  }

  private currentScore(): Score {
    return { home: this.teams[0].log.pts, away: this.teams[1].log.pts };
  }

  private scoreDelta(end: Score, start: Score): Score {
    return { home: end.home - start.home, away: end.away - start.away };
  }

  private recordCompletedPossession() {
    const score = this.currentScore();
    this.possessionScores.push(score);
    if (this.possessionScores.length > COACHING_SAMPLE_POSSESSIONS + 1) this.possessionScores.shift();
    for (const comparison of this.latestComparison.values()) {
      const sample = comparison.sample;
      if (sample.possessions >= COACHING_SAMPLE_POSSESSIONS) continue;
      comparison.sample = { ...sample, possessions: sample.possessions + 1, after: this.scoreDelta(score, comparison.start) };
    }
  }

  public simulateToEnd(): GameResult {
    while (!this.gameOver) {
      this.stepToNextDeadBall();
    }
    return this.result;
  }

  private finishGame(): void {
    if (this.gameOver) return;
    this.s.result.durationDs = this.s.elapsed;
    this.s.result.box.homeScore = this.teams[0].log.pts;
    this.s.result.box.awayScore = this.teams[1].log.pts;
    this.s.result.energyEnd = this.teams.flatMap(t =>
      t.players.map(p => ({ playerId: p.view.playerId, energy: p.energy })),
    );
    emit(this.s, 'GAME_END', this.teams[0], 'Game final');
    this.gameOver = true;
    this.atDeadBall = false;
  }

  public getState(): LiveGameStateView {
    const formatTeam = (t: TeamState): LiveTeamView => {
      const courtIds = new Set(t.court.map(p => p.view.playerId));
      const mapPlayer = (p: PlayerState): LivePlayerView => ({
        playerId: p.view.playerId,
        name: p.view.name,
        positions: p.view.positions,
        pts: p.log.pts,
        pf: p.log.pf,
        energy: Math.round(p.energy),
        courtTimeDs: p.log.courtTimeDs,
        available: p.view.available,
        fouledOut: p.log.fouledOut,
        inFoulTrouble: foulCaution(t.scheme.foulTrouble, p.log.pf, this.s.period, this.s.clock) > 0,
      });

      return {
        id: t.view.id,
        name: t.view.name,
        score: t.log.pts,
        timeoutsRemaining: t.timeoutsRemaining,
        timeoutsUsed: t.timeoutsUsed,
        periodFouls: t.periodFouls,
        tactics: { ...t.view.tactics },
        court: t.court.map(mapPlayer),
        bench: t.players.filter(p => !courtIds.has(p.view.playerId)).map(mapPlayer),
      };
    };

    const events = this.result.events ?? [];
    const lastEvent = events.length > 0 ? events[events.length - 1]! : null;
    const recentEvents = events.slice(Math.max(0, events.length - 8));

    const shots = this.result.shots;
    const lastShotRecord = shots.length > 0 ? shots[shots.length - 1]! : null;
    let lastShotView: LiveGameStateView['lastShot'] = null;
    if (lastShotRecord) {
      const shooter = this.teams.flatMap(t => t.players).find(p => p.view.playerId === lastShotRecord.playerId);
      lastShotView = {
        period: lastShotRecord.period,
        clockDs: lastShotRecord.clockDs,
        teamId: lastShotRecord.teamId,
        playerId: lastShotRecord.playerId,
        shooterName: shooter?.view.name ?? lastShotRecord.playerId,
        zone: lastShotRecord.zone,
        made: lastShotRecord.made,
        points: lastShotRecord.points,
      };
    }

    return {
      gameId: this.input.gameId,
      period: this.s.period,
      clockDs: this.s.clock,
      shotClockDs: this.s.shotClock,
      home: formatTeam(this.teams[0]),
      away: formatTeam(this.teams[1]),
      possessionTeamId: this.teams[this.offenseIndex]!.view.id,
      atDeadBall: this.atDeadBall,
      isGameOver: this.gameOver,
      lastEvent,
      recentEvents,
      ...(this.comparisons.length ? { coachingComparisons: this.comparisons.map(v => v.sample) } : {}),
      lastShot: lastShotView,
    };
  }
}
