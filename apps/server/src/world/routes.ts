import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { person, promise, rosterSlot, type SaveHandle } from '@nba/schema';
import type { PromiseType } from '@nba/schema/enums';
import { worldService, type PlayerMoraleSummaryDto } from './service.js';

export function registerWorldRoutes(app: FastifyInstance, save: SaveHandle): void {
  // GET /api/world/player/:id
  app.get<{ Params: { id: string } }>('/api/world/player/:id', async (req, reply) => {
    const p = worldService.readPlayerMorale(save, req.params.id);
    if (!p) return reply.code(404).send({ statusCode: 404, error: 'Not Found', message: `Player ${req.params.id} not found` });
    return p;
  });

  // GET /api/world/team/:id/promises
  app.get<{ Params: { id: string } }>('/api/world/team/:id/promises', async (req) => {
    const teamId = req.params.id.toUpperCase();
    const rows = save.db
      .select({
        id: promise.id,
        playerId: promise.playerId,
        teamId: promise.teamId,
        type: promise.type,
        params: promise.params,
        madeDate: promise.madeDate,
        deadline: promise.deadline,
        status: promise.status,
        credibility: promise.credibility,
        resolvedDate: promise.resolvedDate,
        firstName: person.firstName,
        lastName: person.lastName,
      })
      .from(promise)
      .innerJoin(person, eq(person.id, promise.playerId))
      .where(eq(promise.teamId, teamId))
      .orderBy(desc(promise.madeDate))
      .all();

    return rows.map((r) => ({
      id: r.id,
      playerId: r.playerId,
      playerName: `${r.firstName} ${r.lastName}`.trim(),
      teamId: r.teamId,
      type: r.type,
      params: r.params,
      madeDate: r.madeDate,
      deadline: r.deadline,
      status: r.status,
      credibility: r.credibility,
      resolvedDate: r.resolvedDate,
    }));
  });

  // POST /api/world/promises
  app.post<{
    Body: {
      playerId: string;
      teamId: string;
      type: PromiseType;
      params: Record<string, unknown>;
      deadline?: string | null;
    };
  }>('/api/world/promises', async (req, reply) => {
    const { playerId, teamId, type, params, deadline } = req.body ?? {};
    if (!playerId || !teamId || !type) {
      return reply.code(400).send({ statusCode: 400, error: 'Bad Request', message: 'playerId, teamId, and type are required' });
    }

    const res = worldService.createPromise(save, {
      playerId,
      teamId: teamId.toUpperCase(),
      type,
      params: params ?? {},
      deadline: deadline ?? null,
    });

    if (!res.success) {
      return reply.code(400).send({ statusCode: 400, error: 'Conflict', message: res.error });
    }

    return reply.code(201).send(res.promise);
  });

  // GET /api/world/team/:id/morale
  app.get<{ Params: { id: string } }>('/api/world/team/:id/morale', async (req) => {
    const teamId = req.params.id.toUpperCase();
    const roster = save.db
      .select({
        playerId: rosterSlot.playerId,
        firstName: person.firstName,
        lastName: person.lastName,
      })
      .from(rosterSlot)
      .innerJoin(person, eq(person.id, rosterSlot.playerId))
      .where(eq(rosterSlot.teamId, teamId))
      .all();

    const playersMorale = roster.map((r) => {
      const summary = worldService.readPlayerMorale(save, r.playerId);
      return {
        playerId: r.playerId,
        name: `${r.firstName} ${r.lastName}`.trim(),
        morale: summary?.morale ?? 60,
        band: summary?.band ?? 'CONTENT',
        reasons: summary?.reasons ?? [],
        tradeRequest: summary?.tradeRequest ?? null,
      };
    });

    const totalMorale = playersMorale.reduce((acc, p) => acc + p.morale, 0);
    const averageMorale = playersMorale.length > 0 ? Math.round(totalMorale / playersMorale.length) : 60;

    return {
      teamId,
      averageMorale,
      playersCount: playersMorale.length,
      players: playersMorale,
    };
  });
}
