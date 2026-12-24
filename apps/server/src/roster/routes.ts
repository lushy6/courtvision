import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { ActiveListError, getActiveList, putActiveList } from './activeListService.js';
import { conversionPreview, ConversionError, convertTwoWay } from './twoWayConversion.js';
import { buyoutContract, buyoutPreview, teamWaiveOptions, waiveContract, WaiveError, waivePreview } from './waive.js';
import { signWaivedPlayer, WaivedSigningError } from './waivedSigning.js';
import { freeAgentMarketView, FreeAgentSigningError, previewFreeAgentSigning, signFreeAgent } from './freeAgentSigning.js';
import { hardshipView } from './hardshipView.js';
import { playerPromiseView } from '../contracts/contractPromises.js';
import { negotiatedPreview, offerNegotiatedConversion, twoWayConversionView, withdrawNegotiatedConversion } from './twoWayNegotiation.js';
import { hardshipPreview, HardshipError, signHardshipPlayer } from './hardshipSigning.js';

const LABELS: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Entity', 503: 'Service Unavailable' };

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof ActiveListError || error instanceof ConversionError) {
    return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code, message: error.message, blockers: error.blockers });
  }
  if (error instanceof FreeAgentSigningError) {
    return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code, message: error.message });
  }
  if (error instanceof HardshipError) {
    return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code, message: error.message, eligibility: error.eligibility });
  }
  if (!(error instanceof WaiveError) && !(error instanceof WaivedSigningError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code, message: error.message });
}

/** User roster actions (work-queue Item 8: waive; Task 4A: active lists and two-way conversion). Previews are read-only. */
export function registerRosterRoutes(app: FastifyInstance, save: SaveHandle): void {
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/buyout-preview', async (req, reply) => {
    try { return buyoutPreview(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/buyout', async (req, reply) => {
    try { return buyoutContract(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/free-agents/:id/sign-waived', async (req, reply) => {
    try { return signWaivedPlayer(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  /** Free-agent market for the current cap year (players left unsigned by the offseason). Reads write nothing. */
  app.get('/api/free-agent-market', async (_req, reply) => {
    try { return freeAgentMarketView(save); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/free-agent-market/:id/preview', async (req, reply) => {
    try { return previewFreeAgentSigning(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/free-agent-market/:id/sign', async (req, reply) => {
    try { return signFreeAgent(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  // Plan 1A: injury hardship (By-Laws §6.08 model). Eligibility and preview are read-only; sign is one atomic request.
  app.get('/api/roster/hardship', async (_req, reply) => {
    try { return hardshipView(save); } catch (error) { return sendError(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/api/free-agents/:id/hardship-preview', async (req, reply) => {
    try { return hardshipPreview(save, req.params.id); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Body: unknown }>('/api/roster/hardship/sign', async (req, reply) => {
    try { return signHardshipPlayer(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/api/contracts/:id/waive-preview', async (req, reply) => {
    try { return waivePreview(save, req.params.id); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/waive', async (req, reply) => {
    try { return waiveContract(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/api/teams/:id/waive-options', async (req, reply) => {
    const r = teamWaiveOptions(save, req.params.id.toUpperCase());
    return r ?? reply.code(404).send({ statusCode: 404, error: 'Not Found', message: `Team ${req.params.id} not found` });
  });
  app.get<{ Params: { gameId: string }; Querystring: Record<string, unknown> }>('/api/games/:gameId/active-list', async (req, reply) => {
    try {
      const { teamId, ...rest } = req.query;
      if (Object.keys(rest).length) throw new ActiveListError(400, 'INVALID_REQUEST', `Unknown query field(s): ${Object.keys(rest).join(', ')}.`);
      return getActiveList(save, req.params.gameId, teamId);
    } catch (error) { return sendError(reply, error); }
  });
  app.put<{ Params: { gameId: string }; Body: unknown }>('/api/games/:gameId/active-list', async (req, reply) => {
    try { return putActiveList(save, req.params.gameId, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/api/contracts/:id/two-way-conversion-preview', async (req, reply) => {
    try { return conversionPreview(save, req.params.id); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/two-way-conversion', async (req, reply) => {
    try { return convertTwoWay(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  // Plan 2: minutes promises on the player card (terms, window, progress and outcome).
  app.get<{ Params: { id: string } }>('/api/players/:id/promises', async (req, reply) => {
    try { return playerPromiseView(save, req.params.id); } catch (error) { return sendError(reply, error); }
  });
  app.get('/api/roster/two-way-conversions', async (_req, reply) => {
    try { return twoWayConversionView(save); } catch (error) { return sendError(reply, error); }
  });
  // Plan 1B: negotiated replacement (preview is read-only; the player answers on the next processed day).
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/two-way-negotiation-preview', async (req, reply) => {
    try { return negotiatedPreview(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { id: string }; Body: unknown }>('/api/contracts/:id/two-way-negotiation', async (req, reply) => {
    try { return offerNegotiatedConversion(save, req.params.id, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Params: { offerId: string } }>('/api/two-way-negotiations/:offerId/withdraw', async (req, reply) => {
    try { return withdrawNegotiatedConversion(save, req.params.offerId); } catch (error) { return sendError(reply, error); }
  });
}
