import type { FastifyInstance } from 'fastify';
import type { SaveHandle } from '@nba/schema';
import { TradeError } from '../transactions/tradeService.js';
import { setMarketTag, tradeMarketView } from './market.js';
import { offerDeliveryView, setOfferDelivery } from './offerDelivery.js';
import { findTrades } from './finder.js';

import { warRoomTick, warRoomView } from './warRoom.js';
import { tradeRightsInventory } from '../draft/tradeRights.js';
import { commitCounteroffer, counterofferView, saveCounteroffer } from './counteroffers.js';
import { validateTradeProposal, type TradeCommitCommand } from '../transactions/tradeService.js';

export function registerTradeMarketRoutes(app: FastifyInstance, save: SaveHandle) {
  app.get('/api/trades/rights', async () => ({ rights: tradeRightsInventory(save) }));
  app.get<{ Params: { id: string } }>('/api/trades/offers/:id/counter', async (req, reply) => {
    try { return counterofferView(save, req.params.id); } catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message }); }
  });
  for (const operation of ['draft', 'validate', 'commit'] as const) app.post<{ Params: { id: string }; Body: unknown }>(`/api/trades/offers/:id/counter/${operation}`, async (req, reply) => {
    try {
      if (operation === 'commit') return commitCounteroffer(save, req.params.id, req.body as TradeCommitCommand);
      const draft = saveCounteroffer(save, req.params.id, req.body);
      return operation === 'draft' ? draft : validateTradeProposal(save, draft.proposal);
    } catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message, blockers: e.blockers, validation: e.validation }); }
  });
  app.post('/api/trades/finder', async (req, reply) => {
    try { return findTrades(save, req.body); }
    catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message }); }
  });
  app.get('/api/trades/offer-delivery', async () => offerDeliveryView(save));
  app.post('/api/trades/offer-delivery', async (req, reply) => {
    try { return setOfferDelivery(save, req.body); }
    catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message }); }
  });
  app.get('/api/trades/market', async () => tradeMarketView(save));
  app.post('/api/trades/market', async (req, reply) => {
    try { return setMarketTag(save, req.body); }
    catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message }); }
  });
  app.get('/api/trades/war-room', async () => warRoomView(save));
  app.post('/api/trades/war-room/tick', async (_req, reply) => {
    try { return warRoomTick(save); }
    catch (e) { if (!(e instanceof TradeError)) throw e; return reply.code(e.statusCode).send({ code: e.code, message: e.message }); }
  });
}
