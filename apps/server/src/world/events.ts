import type { IsoDate } from '@nba/core';
import type { PromiseRecord, WorldEvent } from './types.js';

export function createGameCompletedEvent(
  gameId: string,
  season: number,
  date: IsoDate,
  teamIds: [string, string],
  playerMinutes: Array<{ playerId: string; teamId: string; minutesPlayed: number; started: boolean }>,
): WorldEvent<'GAME_COMPLETED', { teamIds: [string, string]; playerMinutes: typeof playerMinutes }> {
  return {
    id: `game:${gameId}`,
    kind: 'GAME_COMPLETED',
    date,
    season,
    payload: {
      teamIds,
      playerMinutes,
    },
  };
}

export function createRoleAssignedEvent(
  roleAssignmentId: string,
  playerId: string,
  teamId: string,
  role: string,
  targetMpg: number,
  season: number,
  date: IsoDate,
): WorldEvent<'ROLE_ASSIGNED', { roleAssignmentId: string; role: string; targetMpg: number }> {
  return {
    id: `role:${roleAssignmentId}`,
    kind: 'ROLE_ASSIGNED',
    date,
    season,
    playerId,
    teamId,
    payload: {
      roleAssignmentId,
      role,
      targetMpg,
    },
  };
}

export function createContractCommittedEvent(
  contractId: string,
  playerId: string,
  teamId: string,
  baseSalary: number,
  yearsCount: number,
  season: number,
  date: IsoDate,
): WorldEvent<'CONTRACT_COMMITTED', { contractId: string; baseSalary: number; yearsCount: number }> {
  return {
    id: `contract:${contractId}`,
    kind: 'CONTRACT_COMMITTED',
    date,
    season,
    playerId,
    teamId,
    payload: {
      contractId,
      baseSalary,
      yearsCount,
    },
  };
}

export function createPromiseMadeEvent(
  promise: PromiseRecord,
  season: number,
): WorldEvent<'PROMISE_MADE', { promise: PromiseRecord }> {
  return {
    id: `promise:made:${promise.id}`,
    kind: 'PROMISE_MADE',
    date: promise.madeDate,
    season,
    playerId: promise.playerId,
    teamId: promise.teamId,
    payload: {
      promise,
    },
  };
}

export function createPromiseEvaluatedEvent(
  promiseId: string,
  playerId: string,
  teamId: string,
  season: number,
  date: IsoDate,
  newStatus: string,
  reason: string,
): WorldEvent<'PROMISE_EVALUATED', { promiseId: string; newStatus: string; reason: string }> {
  return {
    id: `promise:eval:${promiseId}:${date}`,
    kind: 'PROMISE_EVALUATED',
    date,
    season,
    playerId,
    teamId,
    payload: {
      promiseId,
      newStatus,
      reason,
    },
  };
}

export function createDayTickEvent(
  date: IsoDate,
  season: number,
): WorldEvent<'WORLD_DAY_TICK', { date: IsoDate }> {
  return {
    id: `tick:${date}`,
    kind: 'WORLD_DAY_TICK',
    date,
    season,
    payload: {
      date,
    },
  };
}
