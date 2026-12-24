import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { draftRoomView } from './room.js';
import { DraftActionError, MAX_SIMULATED_PICKS, selectProspect, simulateDraft, type SimulateMode } from './select.js';
import { draftRights, renounceDraftRights, resolveCpuRookieRights, retainDraftRights, signRookieScale, stashDraftRights, type RookieOptions, type SignDraftRightInput } from './rookies.js';
import { activeDraftYear, draftBlockers, validDraftYear } from './service.js';
import { registerScoutingRoutes } from './scouting/routes.js';
import { draftBoardView } from './views.js';
import { prepareDraftTradeOffers } from './tradeOffers.js';

const LABELS = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 503: 'Service Unavailable' } as const;
const SIM_MODES: readonly SimulateMode[] = ['to-user', 'round', 'automate'];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID = /^[\w-]{1,128}$/;

function badRequest(reply: FastifyReply, message: string) {
  return reply.code(400).send({ statusCode: 400, error: LABELS[400], message });
}

/** Structured failures: the client gets a stable code and, when relevant, the pick that is actually on the clock. */
function actionError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof DraftActionError)) throw error;
  return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: LABELS[error.statusCode], code: error.code,
    message: error.message, onClockPickId: error.onClockPickId });
}

export function registerDraftRoutes(app: FastifyInstance, save: SaveHandle, opts: RookieOptions = {}): void {
  registerScoutingRoutes(app, save);
  app.get<{ Querystring: { year?: string } }>('/api/draft', async (req, reply) => {
    const raw = req.query.year;
    if (raw !== undefined && (typeof raw !== 'string' || !/^\d{4}$/.test(raw) || !validDraftYear(Number(raw)))) {
      return badRequest(reply, 'year must be a whole calendar year from 1901 to 9999');
    }
    return draftBoardView(save, raw === undefined ? activeDraftYear(save) : Number(raw));
  });

  app.get('/api/draft/room', async () => draftRoomView(save));
  app.post('/api/draft/trade-offers/prepare', async (_req, reply) => {
    try { prepareDraftTradeOffers(save); return draftRoomView(save); }
    catch (error) { if (error instanceof Error && 'statusCode' in error) return reply.code(Number(error.statusCode)).send({ message: error.message }); throw error; }
  });

  app.post<{ Body: unknown }>('/api/draft/select', async (req, reply) => {
    const body = req.body;
    if (!isRecord(body) || typeof body.pickId !== 'string' || typeof body.prospectId !== 'string' || !ID.test(body.pickId) || !ID.test(body.prospectId)) {
      return badRequest(reply, 'Body must be { pickId, prospectId } with valid ids.');
    }
    try {
      const selection = selectProspect(save, { pickId: body.pickId, prospectId: body.prospectId });
      return { selection, room: draftRoomView(save) };
    } catch (error) {
      return actionError(reply, error);
    }
  });

  app.post<{ Body: unknown }>('/api/draft/simulate', async (req, reply) => {
    const body = req.body;
    const mode = isRecord(body) ? body.mode : undefined;
    const limit = isRecord(body) && body.limit !== undefined ? body.limit : MAX_SIMULATED_PICKS;
    if (!SIM_MODES.includes(mode as SimulateMode)) return badRequest(reply, `mode must be one of ${SIM_MODES.join(', ')}`);
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_SIMULATED_PICKS) {
      return badRequest(reply, `limit must be a whole number from 1 to ${MAX_SIMULATED_PICKS}`);
    }
    try {
      const result = simulateDraft(save, mode as SimulateMode, limit);
      return { ...result, room: draftRoomView(save) };
    } catch (error) {
      return actionError(reply, error);
    }
  });

  /** Draft rights (C3): first-round signing terms or blocking reasons, plus the exact draft blockers. */
  app.get<{ Querystring: { year?: string } }>('/api/draft/rights', async (req, reply) => {
    const raw = req.query.year;
    if (raw !== undefined && (typeof raw !== 'string' || !/^\d{4}$/.test(raw) || !validDraftYear(Number(raw)))) {
      return badRequest(reply, 'year must be a whole calendar year from 1901 to 9999');
    }
    const year = raw === undefined ? activeDraftYear(save) : Number(raw);
    return { ...draftRights(save, year, opts), blockers: draftBlockers(save, year) };
  });

  app.post<{ Body: unknown }>('/api/draft/rights/sign', async (req, reply) => {
    const body = req.body;
    if (!isRecord(body) || typeof body.playerId !== 'string' || !ID.test(body.playerId)) return badRequest(reply, 'Body must be { playerId, scalePct?, mechanism?, years? }.');
    const pct = body.scalePct;
    if (pct !== undefined && (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 80 || pct > 120)) {
      return badRequest(reply, 'scalePct must be a whole number from 80 to 120');
    }
    const mech = body.mechanism;
    if (mech !== undefined && mech !== 'SECOND_ROUND_EXCEPTION' && mech !== 'TWO_WAY_SLOT' && mech !== 'TWO_WAY') {
      return badRequest(reply, 'mechanism must be SECOND_ROUND_EXCEPTION or TWO_WAY_SLOT');
    }
    const years = body.years;
    if (years !== undefined && (typeof years !== 'number' || !Number.isInteger(years) || (years !== 3 && years !== 4))) {
      return badRequest(reply, 'years must be 3 or 4, including the final team option');
    }
    try {
      const signInput: SignDraftRightInput = {
        playerId: body.playerId,
        ...(pct !== undefined ? { scalePct: pct } : {}),
        ...(mech !== undefined ? { mechanism: mech === 'TWO_WAY' ? 'TWO_WAY_SLOT' : (mech as any) } : {}),
        ...(years !== undefined ? { years } : {}),
      };
      const signing = signRookieScale(save, signInput, opts);
      return { signing, rights: draftRights(save, signing.terms.season, opts) };
    } catch (error) {
      return actionError(reply, error);
    }
  });

  app.post<{ Body: unknown }>('/api/draft/rights/retain', async (req, reply) => {
    const body = req.body;
    if (!isRecord(body) || typeof body.playerId !== 'string' || !ID.test(body.playerId)) return badRequest(reply, 'Body must be { playerId }.');
    try {
      const right = retainDraftRights(save, { playerId: body.playerId });
      return { right, rights: draftRights(save, right.year, opts) };
    } catch (error) {
      return actionError(reply, error);
    }
  });

  app.post<{ Body: unknown }>('/api/draft/rights/renounce', async (req, reply) => {
    const body = req.body;
    if (!isRecord(body) || typeof body.playerId !== 'string' || !ID.test(body.playerId)) return badRequest(reply, 'Body must be { playerId }.');
    try { return renounceDraftRights(save, { playerId: body.playerId }); }
    catch (error) { return actionError(reply, error); }
  });

  // P10-4: mutual no-sign (stash) election for one of the user's unsigned first-round rights.
  app.post<{ Body: unknown }>('/api/draft/rights/stash', async (req, reply) => {
    const body = req.body;
    if (!isRecord(body) || typeof body.playerId !== 'string' || !ID.test(body.playerId)) return badRequest(reply, 'Body must be { playerId }.');
    try {
      const right = stashDraftRights(save, { playerId: body.playerId });
      return { right, rights: draftRights(save, right.year, opts) };
    } catch (error) {
      return actionError(reply, error);
    }
  });

  /** CPU teams sign (or explicitly retain) their rookie draft rights; never acts for the user. */
  app.post<{ Querystring: { round?: string } }>('/api/draft/rights/cpu', async (req, reply) => {
    try {
      const year = activeDraftYear(save);
      const rawRound = req.query.round;
      const round = rawRound === '2' ? 2 : rawRound === 'all' ? 'all' : 1;
      return { ...resolveCpuRookieRights(save, year, { ...opts, round }), rights: draftRights(save, year, opts) };
    } catch (error) {
      return actionError(reply, error);
    }
  });
}
