import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { listCpuOffers, respondToCpuOffer } from './cpuTrades.js';
import { commitTrade, TradeError, validateTradeProposal } from './tradeService.js';
import { transactionHistory } from './history.js';
import { commitSignAndTrade, previewSignAndTrade } from './signAndTrade.js';

function sendError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof TradeError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code,
    message: error.message, ...(error.validation ? { validation: error.validation } : {}),
    ...(error.blockers ? { blockers: error.blockers } : {}) });
}

/** Validation is a read-only POST because the proposal is a structured body. */
export function registerTradeRoutes(app: FastifyInstance, save: SaveHandle): void {
  app.get('/api/transactions', async () => transactionHistory(save));
  app.post<{ Body: unknown }>('/api/trades/validate', async (req, reply) => {
    try { return validateTradeProposal(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Body: unknown }>('/api/trades/commit', async (req, reply) => {
    try { return commitTrade(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  // Task 3: sign-and-trade (preview always rolls back; commit signs and trades in one transaction).
  app.post<{ Body: unknown }>('/api/trades/sign-and-trade/preview', async (req, reply) => {
    try { return previewSignAndTrade(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Body: unknown }>('/api/trades/sign-and-trade/commit', async (req, reply) => {
    try { return commitSignAndTrade(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  // CPU-initiated offers to the managed team (trade AI slice 2): pending until accepted, declined or expired.
  app.get('/api/trades/offers', async () => ({ offers: listCpuOffers(save) }));
  app.post<{ Params: { id: string } }>('/api/trades/offers/:id/accept', async (req, reply) => {
    try { return respondToCpuOffer(save, req.params.id, 'ACCEPT'); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string } }>('/api/trades/offers/:id/decline', async (req, reply) => {
    try { return respondToCpuOffer(save, req.params.id, 'DECLINE'); } catch (error) { return sendError(reply, error); }
  });
}
