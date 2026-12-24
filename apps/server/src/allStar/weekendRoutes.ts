import type { IsoDate } from '@nba/core';
import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance } from 'fastify';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { allStarPage } from './selection.js';
import { simAllStarWeekend, WEEKEND_EVENTS } from './weekend.js';

export function registerAllStarWeekendRoutes(app: FastifyInstance, save: SaveHandle, activeSeason: () => number) {
  const currentDate = () => savedMetaColumns(save).currentDate as IsoDate;
  app.get<{ Querystring: { season?: string } }>('/api/all-star', async (req) => {
    const season = activeSeason();
    const asked = Number(req.query.season);
    return allStarPage(save, Number.isInteger(asked) && asked >= 2000 && asked <= season ? asked : season, currentDate());
  });
  for (const event of [...WEEKEND_EVENTS, 'weekend'] as const) {
    app.post(`/api/all-star/${event}/sim`, async (_req, reply) => {
      const result = simAllStarWeekend(save, activeSeason(), currentDate(), event);
      return result.ok ? result : reply.code(409).send({ message: result.reason });
    });
  }
}
