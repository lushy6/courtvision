import {
  ACTIVE_LIST_MAX, ACTIVE_LIST_MIN, ACTIVE_LIST_TEMPORARY_MIN, TEAM_UNDER15_ALLOWANCE, TEMPORARY_11_MAX_CONSECUTIVE_DAYS, TEMPORARY_11_MAX_TOTAL_DAYS,
  TWO_WAY_FULL_ALLOWANCE, resolveOfficialActiveList, type ActiveListBlocker, type ActiveListPlan, type OfficialPurpose,
} from '@nba/cba';
import type { IsoDate } from '@nba/core';
import { activeListChoice, game, saveMeta, season, type SaveHandle } from '@nba/schema';
import { and, desc, eq } from 'drizzle-orm';
import { canonicalJson } from '../season/replay.js';
import { liveSessionManager } from '../season/liveSession.js';
import { dayFacts, gameLifecycle, loadTeamListContext, officialPurpose, planForChoice, savedChoice, sha256, type TeamListInput } from '../season/activeLists.js';

/**
 * Task 4A active-list API. GET is read-only for any team in the game; PUT saves the OWNER's choice for a
 * PRE_TIPOFF official game (no charges: charges are written only with the FINAL result). The opponent's list
 * stays staff-controlled.
 */

export type ActiveListErrorCode =
  | 'INVALID_REQUEST' | 'GAME_NOT_FOUND' | 'TEAM_NOT_IN_GAME' | 'NOT_USER_TEAM' | 'NO_USER_TEAM' | 'NOT_OFFICIAL_GAME'
  | 'GAME_STARTED' | 'LIVE_GAME_ACTIVE' | 'STALE_VERSION' | 'IDEMPOTENCY_CONFLICT' | 'SAVE_BUSY'
  | ActiveListBlocker['code'];

export class ActiveListError extends Error {
  constructor(readonly statusCode: 400 | 403 | 404 | 409 | 422 | 503, readonly code: ActiveListErrorCode, message: string, readonly blockers: readonly ActiveListBlocker[] = []) {
    super(message);
    this.name = 'ActiveListError';
  }
}

export interface ActiveListDto {
  gameId: string;
  teamId: string;
  date: string;
  purpose: OfficialPurpose;
  lifecycle: 'PRE_TIPOFF' | 'IN_PROGRESS' | 'FINAL';
  isUserTeam: boolean;
  editable: boolean;
  selection: 'STAFF' | 'USER';
  designations: ActiveListPlan['designations'];
  activeIds: string[];
  playingEligibleIds: string[];
  standardContractsAtTipoff: number;
  twoWayCharges: ActiveListPlan['twoWayCharges'];
  teamUnder15: { before: number | null; after: number | null; allowance: number; state: string; source: string };
  twoWayEvidence: { playerId: string; used: number | null; limit: number | null; state: string; source: string }[];
  listReasonCodes: string[];
  committable: boolean;
  blockers: ActiveListBlocker[];
  warnings: ActiveListPlan['warnings'];
  limits: { max: number; min: number; temporaryMin: number; temporaryConsecutiveDays: number; temporaryTotalDays: number; twoWayFull: number; teamUnder15: number };
  expectedVersion: string;
}

const ID = /^[\w.:-]{1,200}$/;

function context(save: SaveHandle, gameId: unknown, teamId: unknown) {
  if (typeof gameId !== 'string' || !ID.test(gameId)) throw new ActiveListError(400, 'INVALID_REQUEST', 'Name a game id.');
  if (typeof teamId !== 'string' || !/^[A-Za-z]{2,4}$/.test(teamId)) throw new ActiveListError(400, 'INVALID_REQUEST', 'teamId must be a single team id.');
  const g = save.db.select().from(game).where(eq(game.id, gameId)).get();
  if (!g) throw new ActiveListError(404, 'GAME_NOT_FOUND', `Game ${gameId} not found.`);
  const team = teamId.toUpperCase();
  if (g.homeTeamId !== team && g.awayTeamId !== team) throw new ActiveListError(404, 'TEAM_NOT_IN_GAME', `${team} does not play in game ${gameId}.`);
  const purpose = officialPurpose(g.seasonType);
  if (!purpose) throw new ActiveListError(409, 'NOT_OFFICIAL_GAME', `Game ${gameId} has no official Active List.`);
  const meta = save.db.select().from(saveMeta).get()!;
  const s = save.db.select({ s: season.season }).from(season).orderBy(desc(season.season)).get()!.s;
  return { g, team, purpose, meta, facts: dayFacts(save, s, g.date as IsoDate) };
}

function dto(save: SaveHandle, c: ReturnType<typeof context>, input: TeamListInput, plan: ActiveListPlan, selection: 'STAFF' | 'USER'): ActiveListDto {
  const lifecycle = gameLifecycle(save, c.g);
  const isUserTeam = c.meta.userTeamId === c.team;
  return {
    gameId: c.g.id, teamId: c.team, date: c.g.date, purpose: c.purpose, lifecycle, isUserTeam,
    editable: isUserTeam && lifecycle === 'PRE_TIPOFF' && c.g.status === 'SCHEDULED' && c.g.date >= c.meta.currentDate,
    selection, designations: plan.designations, activeIds: plan.activeIds, playingEligibleIds: plan.playingEligibleIds,
    standardContractsAtTipoff: plan.standardContractsAtTipoff, twoWayCharges: plan.twoWayCharges,
    teamUnder15: { before: plan.teamUnder15Before, after: plan.teamUnder15After, allowance: TEAM_UNDER15_ALLOWANCE, state: input.ctx.teamUnder15.state, source: input.ctx.teamUnder15.source },
    twoWayEvidence: [...input.usage].map(([playerId, u]) => ({ playerId, used: u.used, limit: u.limit, state: u.state, source: u.source })),
    listReasonCodes: plan.listReasonCodes, committable: plan.committable, blockers: plan.blockers, warnings: plan.warnings,
    limits: { max: ACTIVE_LIST_MAX, min: ACTIVE_LIST_MIN, temporaryMin: ACTIVE_LIST_TEMPORARY_MIN, temporaryConsecutiveDays: TEMPORARY_11_MAX_CONSECUTIVE_DAYS,
      temporaryTotalDays: TEMPORARY_11_MAX_TOTAL_DAYS, twoWayFull: TWO_WAY_FULL_ALLOWANCE, teamUnder15: TEAM_UNDER15_ALLOWANCE },
    expectedVersion: sha256(plan.fingerprint),
  };
}

function current(save: SaveHandle, c: ReturnType<typeof context>) {
  const input = loadTeamListContext(save, c.facts, c.team, c.g.id, c.purpose);
  const choice = savedChoice(save, c.g.id, c.team);
  // Same resolution as tipoff: an invalid saved list shows (and versions) as the staff fallback (4A5).
  const { plan, selection } = planForChoice(input.ctx, choice?.activeIds);
  return { input, choice, plan, selection };
}

/** Read-only: saved choice or staff proposal with counts, limits, evidence, blockers and version. */
export function getActiveList(save: SaveHandle, gameId: unknown, teamId: unknown): ActiveListDto {
  const c = context(save, gameId, teamId);
  const { input, plan, selection } = current(save, c);
  return dto(save, c, input, plan, selection);
}

interface PutBody { teamId: string; activePlayerIds: string[]; expectedVersion: string; idempotencyKey: string }

function parsePut(raw: unknown): PutBody {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ActiveListError(400, 'INVALID_REQUEST', 'The body must be a JSON object.');
  const { teamId, activePlayerIds, expectedVersion, idempotencyKey, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) throw new ActiveListError(400, 'INVALID_REQUEST', `Unknown field(s): ${Object.keys(rest).join(', ')}.`);
  if (typeof teamId !== 'string') throw new ActiveListError(400, 'INVALID_REQUEST', 'teamId is required.');
  if (!Array.isArray(activePlayerIds) || activePlayerIds.length > 30 || !activePlayerIds.every((id) => typeof id === 'string' && ID.test(id))) {
    throw new ActiveListError(400, 'INVALID_REQUEST', 'activePlayerIds must be an array of player ids.');
  }
  if (typeof expectedVersion !== 'string' || !/^[0-9a-f]{64}$/.test(expectedVersion)) throw new ActiveListError(400, 'INVALID_REQUEST', 'expectedVersion must be the version returned by GET.');
  if (typeof idempotencyKey !== 'string' || !/^[\w.:-]{8,128}$/.test(idempotencyKey)) throw new ActiveListError(400, 'INVALID_REQUEST', 'idempotencyKey must be 8–128 safe characters.');
  return { teamId, activePlayerIds: activePlayerIds as string[], expectedVersion, idempotencyKey };
}

/**
 * Save the owner's list choice in ONE immediate transaction. Replay holds only while the stored row
 * is unchanged: same key + body replays, a different body conflicts. There is no historical key ledger;
 * after overwrite/clear the request goes through the ordinary optimistic version check again.
 */
export function putActiveList(save: SaveHandle, gameId: unknown, raw: unknown): ActiveListDto {
  const body = parsePut(raw);
  try {
    return save.sqlite.transaction((): ActiveListDto => {
      const c = context(save, gameId, body.teamId);
      if (!c.meta.userTeamId) throw new ActiveListError(409, 'NO_USER_TEAM', 'This save has no managed team.');
      if (c.team !== c.meta.userTeamId) throw new ActiveListError(403, 'NOT_USER_TEAM', 'Only your own team\'s list can be set; the opponent\'s list is staff-controlled.');
      const requestHash = sha256(canonicalJson({ gameId: c.g.id, teamId: c.team, activePlayerIds: [...body.activePlayerIds].sort(), expectedVersion: body.expectedVersion }));
      const existing = current(save, c);
      if (existing.choice && existing.choice.idempotencyKey === body.idempotencyKey) {
        if (existing.choice.requestHash !== requestHash) throw new ActiveListError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was already used with a different list.');
        return dto(save, c, existing.input, existing.plan, existing.selection);
      }
      if (liveSessionManager.getActiveSession(c.g.id)) throw new ActiveListError(409, 'LIVE_GAME_ACTIVE', 'This game is being played live; its lists are locked.');
      if (c.g.status !== 'SCHEDULED' || gameLifecycle(save, c.g) !== 'PRE_TIPOFF' || c.g.date < c.meta.currentDate) {
        throw new ActiveListError(409, 'GAME_STARTED', `Game ${c.g.id} has tipped off or is final; its list can no longer change.`);
      }
      if (sha256(existing.plan.fingerprint) !== body.expectedVersion) {
        throw new ActiveListError(409, 'STALE_VERSION', 'The roster, usage or saved list changed since you loaded it. PUT replay holds only while the stored row is unchanged; after overwrite or clear, the expectedVersion must match the current list. Reload and try again.');
      }
      const plan = resolveOfficialActiveList(existing.input.ctx, body.activePlayerIds);
      if (!plan.committable) {
        const first = plan.blockers[0]!;
        throw new ActiveListError(422, first.code, plan.blockers.map((b) => b.detail).join(' '), plan.blockers);
      }
      const values = { activeIds: plan.activeIds, planHash: sha256(plan.fingerprint), idempotencyKey: body.idempotencyKey, requestHash, savedOn: c.meta.currentDate };
      if (existing.choice) save.db.update(activeListChoice).set(values).where(and(eq(activeListChoice.gameId, c.g.id), eq(activeListChoice.teamId, c.team))).run();
      else save.db.insert(activeListChoice).values({ gameId: c.g.id, teamId: c.team, ...values }).run();
      return dto(save, c, existing.input, plan, 'USER');
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new ActiveListError(503, 'SAVE_BUSY', 'The save is busy with another change. Nothing was changed; try again.');
    throw error;
  }
}
