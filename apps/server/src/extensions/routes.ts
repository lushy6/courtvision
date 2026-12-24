import type { FastifyInstance } from 'fastify';
import { extensionOffer, person, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { ExtensionReadError, gatherExtensionInputs, readExtensions } from '../contracts/extensionReadService.js';

/** UI snapshot only. Eligibility and clocks remain owned by the extension service. */
export function extensionDesk(save: SaveHandle) {
  return save.sqlite.transaction(() => {
    const read = readExtensions(save);
    return { ...read, contracts: read.contracts.map(row => {
      const g = gatherExtensionInputs(save, row.contractId);
      const p = save.db.select().from(person).where(eq(person.id,row.playerId)).get();
      return { ...row, name: p ? `${p.firstName} ${p.lastName}`.trim() : row.playerId, type: g.c.type, windows: g.context.windows,
        firstSeason: row.originalSeasons.length ? Math.max(...row.originalSeasons) + 1 : null };
    }), offers: save.db.select().from(extensionOffer).where(eq(extensionOffer.teamId, read.teamId)).all() };
  }).deferred();
}
export function registerExtensionDeskRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get('/api/extensions', async (_req, reply) => {
    try { return extensionDesk(save); }
    catch (cause) {
      if (!(cause instanceof ExtensionReadError)) throw cause;
      return reply.code(cause.statusCode).send({message: cause.message});
    }
  });
}
