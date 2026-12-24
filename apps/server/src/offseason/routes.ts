import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { RookieOptions } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { advanceOffseason, type OffseasonAdvanceMode } from './calendar.js';
import { createOffer, fitAffordableOffer, previewOffer, renounceHold, withdrawOffer } from './freeAgency.js';
import { createOfferSheet, decideOfferSheetMatch, withdrawOfferSheet } from './offerSheets.js';
import { decideTeamOption } from './options.js';
import { historicalOptionView, recordHistoricalOptionOutcome } from './historicalOptions.js';
import { decideQualifyingOffer } from './qualifyingOffers.js';
import { rolloverReadiness, startNextSeason } from './rollover.js';
import { offseasonView } from './service.js';
import { capPlanView, calculateCapPlan } from './capPlan.js';
import { DraftActionError } from '../draft/select.js';
import { OffseasonError, type DraftReadinessProvider, type OptionDecisionResponseDto } from './types.js';

const LABEL = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Entity', 503: 'Service Unavailable' } as const;

function sendError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof OffseasonError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABEL[error.statusCode], code: error.code, message: error.message });
}

/** Offseason routes. GET writes nothing (its day preflight always rolls back); only POST decisions write. */
export function registerOffseasonRoutes(app: FastifyInstance, save: SaveHandle, opts: { draftReadiness?: DraftReadinessProvider } & RookieOptions = {}): void {
  const draft = opts.draftReadiness ?? draftReadiness;

  app.get('/api/offseason', async () => offseasonView(save, draft, opts));
  app.get('/api/offseason/cap-plan', async (_req, reply) => {
    try { return capPlanView(save); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Body: unknown }>('/api/offseason/cap-plan', async (req, reply) => {
    try { return calculateCapPlan(save, req.body); }
    catch (error) {
      if (error instanceof DraftActionError) return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      return sendError(reply, error);
    }
  });
  app.get('/api/offseason/rollover', async (_req, reply) => {
    try { return rolloverReadiness(save); } catch (error) { return sendError(reply, error); }
  });
  app.get('/api/offseason/historical-options', async () => historicalOptionView(save));
  /** Negotiation-editor preview of a free-agent offer: the same checks as submission; writes nothing. */
  app.post<{ Body: unknown }>('/api/offseason/offers/preview', async (req, reply) => {
    try { return previewOffer(save, req.body); } catch (error) { return sendError(reply, error); }
  });
  app.post<{ Body: unknown }>('/api/offseason/offers/fit', async (req, reply) => {
    try { return fitAffordableOffer(save, req.body); } catch (error) { return sendError(reply, error); }
  });

  app.post<{ Params: { contractYearId: string }; Body: { exercise?: unknown } | undefined }>('/api/offseason/options/:contractYearId', async (req, reply) => {
    try {
      const result = decideTeamOption(save, { contractYearId: req.params.contractYearId, exercise: req.body?.exercise as boolean });
      return { result, offseason: offseasonView(save, draft, opts) } satisfies OptionDecisionResponseDto;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  /** Writes only through these POSTs; each returns the fresh offseason view. */
  const mutate = <B, P>(url: string, fn: (body: B | undefined, params: P) => unknown) =>
    app.post<{ Body: B | undefined; Params: P }>(url, async (req, reply) => {
      try {
        const result = fn(req.body as B | undefined, req.params as P);
        return { result, offseason: offseasonView(save, draft, opts) };
      } catch (error) {
        return sendError(reply, error);
      }
    });

  mutate<{ mode?: unknown; expectedPhase?: string }, object>('/api/offseason/advance', (body) =>
    advanceOffseason(save, draft, (body?.mode ?? 'day') as OffseasonAdvanceMode, opts, body?.expectedPhase));
  mutate<unknown, object>('/api/offseason/rollover', body => startNextSeason(save, body));
  mutate<unknown, object>('/api/offseason/historical-options', body => recordHistoricalOptionOutcome(save, body));
  mutate<unknown, object>('/api/offseason/offers', (body) => {
    const { offer, applied } = createOffer(save, body);
    return { offerId: offer.id, applied };
  });
  mutate<{ tender?: unknown; expectedOffer?: unknown }, { playerId: string }>('/api/offseason/qualifying-offers/:playerId', (b, p) => decideQualifyingOffer(save, { ...b, playerId: p.playerId }));
  mutate<unknown, { id: string }>('/api/offseason/offers/:id/withdraw', (_b, p) => withdrawOffer(save, p.id).applied);
  mutate<unknown, object>('/api/offseason/offer-sheets', (body) => {
    const { proposal, applied } = createOfferSheet(save, body);
    return { offerSheetId: proposal.id, applied };
  });
  mutate<unknown, { id: string }>('/api/offseason/offer-sheets/:id/withdraw', (_b, p) => withdrawOfferSheet(save, p.id).applied);
  /** The user's right of first refusal: { match: boolean, expectedSalaries: number[] }. */
  mutate<unknown, { sheetId: string }>('/api/offseason/offer-sheets/:sheetId/match', (b, p) => decideOfferSheetMatch(save, p.sheetId, b));
  mutate<unknown, { playerId: string }>('/api/offseason/holds/:playerId/renounce', (_b, p) => renounceHold(save, p.playerId).applied);
}
