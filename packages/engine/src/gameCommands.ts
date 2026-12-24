import type { CommandType } from '@nba/schema/enums';
import type { StoredCommand } from '@nba/schema';
import { closeStint, openStint } from './gameLineups.js';
import { emit, type GameState, type TeamState } from './gameState.js';
import type { DefenseScheme, FoulTroubleTactic, HelpPolicy, Playbook, PlayEvent, ReboundPolicy, TeamTactics, TransitionPolicy } from './gameTypes.js';
import { DEFENSE_SCHEMES, FOUL_TROUBLE_TACTICS, HELP_POLICIES, PLAYBOOKS, REBOUND_POLICIES, nonNeutralSchemeTactics, resolveSchemeMods, SCHEME_TACTIC_KEYS, TRANSITION_POLICIES } from './schemeTactics.js';

export type CommandRefusalReason =
  | 'NOT_A_DEAD_BALL'
  | 'INVALID_TEAM'
  | 'INVALID_COMMAND_TYPE'
  | 'PLAYER_NOT_FOUND'
  | 'PLAYER_NOT_ON_COURT'
  | 'PLAYER_ALREADY_ON_COURT'
  | 'PLAYER_UNAVAILABLE'
  | 'PLAYER_DISQUALIFIED'
  | 'NO_TIMEOUTS_LEFT'
  | 'INVALID_TACTIC_VALUE';

export class CommandRefusalError extends Error {
  constructor(public readonly reason: CommandRefusalReason, message?: string) {
    super(`[${reason}] ${message ?? reason}`);
    this.name = 'CommandRefusalError';
  }
}

export interface SubCommandPayload {
  subInId: string;
  subOutId: string;
}

export interface TimeoutCommandPayload {
  timeoutType?: 'FULL' | '20SEC';
}

export interface SetTacticCommandPayload {
  tempo?: number;
  threePointBias?: number;
  rotation?: { playerId: string; targetMinutes: number }[];
  defenseScheme?: DefenseScheme;
  helpPolicy?: HelpPolicy;
  playbook?: Playbook;
  isoHunt?: boolean;
  transitionPolicy?: TransitionPolicy;
  reboundPolicy?: ReboundPolicy;
  foulTroublePolicy?: FoulTroubleTactic;
}

export interface LiveCommandInput {
  teamId: string;
  type: CommandType;
  payload: unknown;
  source?: 'USER' | 'AI';
}

export function isDeadBall(type: PlayEvent['type'], details?: Partial<PlayEvent>): boolean {
  if (type === 'PERIOD_START' || type === 'PERIOD_END' || type === 'TIMEOUT' || type === 'SUBSTITUTION' || type === 'TACTIC_CHANGE') {
    return true;
  }
  if (type === 'TURNOVER') {
    return !details?.stolen;
  }
  if (type === 'FOUL') {
    return true;
  }
  if (type === 'FREE_THROW') {
    if (details?.attempt !== undefined && details?.ofAttempts !== undefined && details.attempt < details.ofAttempts) {
      return true;
    }
    if (details?.made && details?.attempt === details?.ofAttempts) {
      return true;
    }
  }
  return false;
}

export function validateCommand(
  s: GameState,
  cmd: LiveCommandInput,
  requireDeadBall = true,
): { team: TeamState; validatedPayload: unknown } {
  if (requireDeadBall && (!s.lastEvent || !s.lastEvent.isDeadBall)) {
    throw new CommandRefusalError('NOT_A_DEAD_BALL', 'Commands can only be applied at defined dead-ball points');
  }

  const team = s.teams.find(t => t.view.id === cmd.teamId);
  if (!team) {
    throw new CommandRefusalError('INVALID_TEAM', `Team ${cmd.teamId} not found in game`);
  }

  switch (cmd.type) {
    case 'SUB': {
      const p = cmd.payload as Partial<SubCommandPayload> | null | undefined;
      if (!p || typeof p.subInId !== 'string' || typeof p.subOutId !== 'string') {
        throw new CommandRefusalError('PLAYER_NOT_FOUND', 'subInId and subOutId are required strings');
      }
      const subIn = team.players.find(pl => pl.view.playerId === p.subInId);
      const subOut = team.players.find(pl => pl.view.playerId === p.subOutId);
      if (!subIn || !subOut) {
        throw new CommandRefusalError('PLAYER_NOT_FOUND', `Player ${!subIn ? p.subInId : p.subOutId} not on team roster`);
      }
      if (!subIn.view.available) {
        throw new CommandRefusalError('PLAYER_UNAVAILABLE', `Player ${subIn.view.name} is unavailable`);
      }
      if (subIn.log.fouledOut) {
        throw new CommandRefusalError('PLAYER_DISQUALIFIED', `Player ${subIn.view.name} has fouled out`);
      }
      if (team.court.some(pl => pl.view.playerId === subIn.view.playerId)) {
        throw new CommandRefusalError('PLAYER_ALREADY_ON_COURT', `Player ${subIn.view.name} is already on court`);
      }
      if (!team.court.some(pl => pl.view.playerId === subOut.view.playerId)) {
        throw new CommandRefusalError('PLAYER_NOT_ON_COURT', `Player ${subOut.view.name} is not on court`);
      }
      return { team, validatedPayload: { subInId: p.subInId, subOutId: p.subOutId } };
    }
    case 'TIMEOUT': {
      if (team.timeoutsRemaining <= 0) {
        throw new CommandRefusalError('NO_TIMEOUTS_LEFT', `Team ${team.view.name} has no timeouts remaining`);
      }
      const p = cmd.payload as Partial<TimeoutCommandPayload> | null | undefined;
      const timeoutType = p?.timeoutType === '20SEC' ? '20SEC' : 'FULL';
      return { team, validatedPayload: { timeoutType } };
    }
    case 'SET_TACTIC': {
      const p = cmd.payload as Partial<SetTacticCommandPayload> | null | undefined;
      if (!p || (p.tempo === undefined && p.threePointBias === undefined && !p.rotation && SCHEME_TACTIC_KEYS.every(k => p[k] === undefined))) {
        throw new CommandRefusalError('INVALID_TACTIC_VALUE', 'At least one tactic or rotation parameter must be provided');
      }
      if (p.tempo !== undefined && (!Number.isFinite(p.tempo) || p.tempo < 0.85 || p.tempo > 1.15)) {
        throw new CommandRefusalError('INVALID_TACTIC_VALUE', `Tempo must be in [0.85, 1.15], got ${p.tempo}`);
      }
      if (p.threePointBias !== undefined && (!Number.isFinite(p.threePointBias) || p.threePointBias < -0.2 || p.threePointBias > 0.2)) {
        throw new CommandRefusalError('INVALID_TACTIC_VALUE', `ThreePointBias must be in [-0.2, 0.2], got ${p.threePointBias}`);
      }
      for (const [key, allowed] of [['defenseScheme', DEFENSE_SCHEMES], ['helpPolicy', HELP_POLICIES], ['playbook', PLAYBOOKS],
        ['isoHunt', [true, false]], ['transitionPolicy', TRANSITION_POLICIES], ['reboundPolicy', REBOUND_POLICIES], ['foulTroublePolicy', FOUL_TROUBLE_TACTICS]] as const) {
        if (p[key] !== undefined && !(allowed as readonly unknown[]).includes(p[key])) {
          throw new CommandRefusalError('INVALID_TACTIC_VALUE', `Invalid ${key}: ${String(p[key])}`);
        }
      }
      if (p.rotation !== undefined) {
        if (!Array.isArray(p.rotation) || p.rotation.length === 0) {
          throw new CommandRefusalError('INVALID_TACTIC_VALUE', 'Rotation must be a non-empty array');
        }
        for (const rot of p.rotation) {
          const pl = team.players.find(player => player.view.playerId === rot.playerId);
          if (!pl) {
            throw new CommandRefusalError('PLAYER_NOT_FOUND', `Rotation player ${rot.playerId} not on roster`);
          }
          if (!Number.isFinite(rot.targetMinutes) || rot.targetMinutes < 0 || rot.targetMinutes > 48) {
            throw new CommandRefusalError('INVALID_TACTIC_VALUE', `Target minutes must be in [0, 48], got ${rot.targetMinutes}`);
          }
        }
      }
      return { team, validatedPayload: p };
    }
    default:
      throw new CommandRefusalError('INVALID_COMMAND_TYPE', `Unsupported command type: ${cmd.type}`);
  }
}

export function executeCommand(
  s: GameState,
  cmd: LiveCommandInput,
  options?: {
    requireDeadBall?: boolean;
    possession?: number;
    recordToInputLog?: boolean;
  },
): StoredCommand {
  const { team, validatedPayload } = validateCommand(s, cmd, options?.requireDeadBall ?? true);
  const issuedAtEventSeq = s.lastEvent ? s.lastEvent.index : 0;
  const currentPossession = options?.possession ?? (team.log.possessions + s.teams[1 - s.teams.indexOf(team)]!.log.possessions);

  switch (cmd.type) {
    case 'SUB': {
      const payload = validatedPayload as SubCommandPayload;
      const subIn = team.players.find(p => p.view.playerId === payload.subInId)!;
      const subOut = team.court.find(p => p.view.playerId === payload.subOutId)!;

      closeStint(s, team);
      team.court = team.court.map(p => p === subOut ? subIn : p);
      subIn.enteredAtDs = s.elapsed;
      openStint(s, team);

      emit(s, 'SUBSTITUTION', team, `${subIn.view.name} enters for ${subOut.view.name}`, subIn, 0, subOut, {
        subInId: subIn.view.playerId,
        subOutId: subOut.view.playerId,
        lineup: team.court.map(p => p.view.playerId),
      });
      break;
    }
    case 'TIMEOUT': {
      const payload = validatedPayload as TimeoutCommandPayload;
      team.timeoutsRemaining--;
      team.timeoutsUsed++;
      emit(s, 'TIMEOUT', team, `${team.view.name} timeout`, undefined, 0, undefined, {
        timeoutType: payload.timeoutType,
      });
      break;
    }
    case 'SET_TACTIC': {
      const payload = validatedPayload as SetTacticCommandPayload;
      if (payload.tempo !== undefined) {
        team.view.tactics.tempo = payload.tempo;
      }
      if (payload.threePointBias !== undefined) {
        team.view.tactics.threePointBias = payload.threePointBias;
      }
      if (payload.rotation !== undefined) {
        for (const rot of payload.rotation) {
          const pl = team.players.find(p => p.view.playerId === rot.playerId);
          if (pl) pl.target = rot.targetMinutes;
        }
      }
      let schemeChanged = false;
      for (const key of SCHEME_TACTIC_KEYS) {
        if (payload[key] === undefined) continue;
        Object.assign(team.view.tactics, { [key]: payload[key] });
        schemeChanged = true;
      }
      if (schemeChanged) {
        team.scheme = resolveSchemeMods(team.view.tactics);
        if (!team.scheme.tracksExposure) team.exposure = 0;
      }
      emit(s, 'TACTIC_CHANGE', team, `${team.view.name} updates tactics`, undefined, 0, undefined, {
        tactics: { tempo: team.view.tactics.tempo, threePointBias: team.view.tactics.threePointBias,
          ...nonNeutralSchemeTactics(team.view.tactics) },
      });
      break;
    }
  }

  const stored: StoredCommand = {
    commandSeq: s.input.commandLog?.length ?? 0,
    teamId: team.view.id,
    type: cmd.type,
    payload: validatedPayload,
    issuedAtEventSeq,
    appliedAtPossession: currentPossession,
    appliedAtBoundary: 'DBW',
    source: cmd.source ?? 'USER',
  };

  const shouldRecord = options?.recordToInputLog ?? true;
  if (shouldRecord) {
    if (!s.input.commandLog) {
      s.input.commandLog = [];
    }
    s.input.commandLog.push(stored);
    s.result.commandLog = s.input.commandLog;
  }

  return stored;
}

export function checkScheduledCommands(s: GameState, afterEventIndex: number): void {
  if (!s.input.commandLog || s.input.commandLog.length === 0) return;
  if (s.commandReplayIndex === undefined) {
    s.commandReplayIndex = 0;
  }
  while (s.commandReplayIndex < s.input.commandLog.length) {
    const nextCmd = s.input.commandLog[s.commandReplayIndex]!;
    const currentIndex = s.lastEvent ? s.lastEvent.index : afterEventIndex;
    if (nextCmd.issuedAtEventSeq === currentIndex) {
      s.commandReplayIndex++;
      executeCommand(
        s,
        {
          teamId: nextCmd.teamId,
          type: nextCmd.type,
          payload: nextCmd.payload,
          source: nextCmd.source,
        },
        {
          requireDeadBall: false,
          possession: nextCmd.appliedAtPossession,
          recordToInputLog: false,
        },
      );
    } else {
      break;
    }
  }
}
