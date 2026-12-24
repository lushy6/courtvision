import { type IsoDate } from '@nba/core';
import { applyCoachSuggestion } from './coaching/adjustments/view.js';
import { refreshMoveGrades } from './franchise/moveGrades.js';
import { dismissDeadlineReminder } from './season/deadlineReminders.js';
import { settleCoachContracts } from './coaching/contracts.js';
import { registerMediaRoutes } from './media/routes.js';
import { registerCupViewRoutes } from './cup/routes.js';
import { registerFrontOfficeRoutes } from './frontOffice/routes.js';
import { registerChemistryRoutes } from './chemistry/routes.js';
import { registerPlayerStatsRoutes } from './stats/playerStatsRoutes.js';
import { registerCourtRoutes } from './court/routes.js';
import { registerRivalryRoutes } from './rivalries/routes.js';
import { registerAgencyRoutes } from './agencies/routes.js';
import { gmMovesView } from './franchise/gmMoves.js';
import { registerTradeMarketRoutes } from './trades/routes.js';
import { registerHistoryRoutes } from './history/routes.js';
import { gmProfileView } from './franchise/gmProfile.js';
import { saveMeta, type SaveHandle } from '@nba/schema';
import Fastify, { type FastifyInstance } from 'fastify';
import { SaveReader } from './save/readModel.js';
import { backfillPlayerColleges } from './save/playerCollege.js';
import { ExhibitionError, ExhibitionService } from './save/exhibition.js';
import { GamePlanError } from './save/gamePlan.js';
import { gamePlanDto, updateGamePlan } from './save/gamePlanView.js';
import { initializeSeason } from './season/loop.js';
import { playoffsView } from './season/postseason.js';
import { draftLotteryView } from './season/lottery.js';
import * as views from './season/views.js';
import { hydratePickSource } from './save/pickSource.js';
import { registerDraftRoutes } from './draft/routes.js';
import { draftReadiness } from './draft/service.js';
import type { RookieScaleProvider } from './draft/financials.js';
import { registerOffseasonRoutes } from './offseason/routes.js';
import { listOffseasonOptions, offseasonContext } from './offseason/options.js';
import type { DraftReadinessProvider } from './offseason/types.js';
import { applyUserPickRuling, pickRulingView, PickRulingError } from './season/pickRulings.js';
import { auditLegacyUnfreezes, FrozenPickRepairError, repairLegacyUnfreezes } from './offseason/frozenPickRepair.js';
import { registerTradeRoutes } from './transactions/routes.js';
import { registerRosterRoutes } from './roster/routes.js';
import { registerAllStarWeekendRoutes } from './allStar/weekendRoutes.js';
import { simAllStarGame } from './allStar/game.js';
import { AllStarLiveError, allStarLive } from './allStar/live.js';
import type { LiveCommandInput } from '@nba/engine';
import { registerDevelopmentRoutes } from './development/routes.js';
import { PlayByPlayError, verifyAndReplayGame } from './season/replay.js';
import { LiveSessionError, liveSessionManager } from './season/liveSession.js';
import { registerAdvanceRoute } from './season/advanceRoutes.js';
import { registerWorldRoutes } from './world/routes.js';
import { ensureCoachingProfiles } from './coaching/coachService.js';
import { ensureCoachingEcosystem } from './coaching/ecosystem.js';
import { ensureCoachProgression } from './coaching/progression.js';
import { registerCoachingRoutes } from './coaching/ecosystemRoutes.js';
import { ensureFranchiseOwners } from './franchise/ownerService.js';
import { ensureOwnerProfiles } from './franchise/ownerProfiles.js';
import { ensureOwnerMandates } from './franchise/ownerMandates.js';
import { registerOwnerMandateRoutes } from './franchise/ownerMandateRoutes.js';
import { ensureFranchiseFacilities } from './franchise/facilityService.js';
import { registerExtensionRoutes } from './contracts/extensionRoutes.js';
import { registerExtensionDeskRoutes } from './extensions/routes.js';
import { LEAGUE_STATS_SEASON_TYPES, leagueStatsView, type LeagueStatsSeasonType } from './stats/leagueStats.js';
import { awardRaceView } from './awards/awardRace.js';
import { savedMetaColumns } from './save/settingsMemo.js';

/**
 * M1 read-only API over one open save. Route handlers stay thin: all queries live in SaveReader,
 * all cap math in @nba/cba. Responses are typed by ./api/types.ts.
 */
export interface BuildAppOptions {
  logger?: boolean;
  pickSourcePath?: string;
  draftReadiness?: DraftReadinessProvider;
  /** Sourced rookie scale for C3 signings. Unset until lane B (B1.3) lands: the scale is unknown and signing is blocked. */
  rookieScaleProvider?: RookieScaleProvider;
  /** P11-5 official schedule file used when the save opted in at creation. */
  schedulePath?: string;
}

export function buildApp(save: SaveHandle, opts: BuildAppOptions = {}): FastifyInstance {
  // Explicit application-open migration boundary; request/snapshot readers never seed rows.
  backfillPlayerColleges(save);
  save.sqlite.transaction(() => { ensureCoachingProfiles(save); ensureFranchiseOwners(save); ensureOwnerProfiles(save); ensureFranchiseFacilities(save); ensureCoachingEcosystem(save); settleCoachContracts(save, savedMetaColumns(save).currentDate); ensureCoachProgression(save); })();
  // Schedules the season and plays games before the save's start date; a no-op once a schedule exists.
  if (opts.pickSourcePath) hydratePickSource(save, opts.pickSourcePath);
  initializeSeason(save, opts.schedulePath ? { schedulePath: opts.schedulePath } : {});
  save.sqlite.transaction(() => ensureOwnerMandates(save))();
  const app = Fastify({ logger: opts.logger ?? false });
  registerOwnerMandateRoutes(app, save);
  registerCoachingRoutes(app, save);
  const reader = new SaveReader(save);
  const exhibition = new ExhibitionService(save);
  registerDraftRoutes(app, save, opts.rookieScaleProvider ? { scaleProvider: opts.rookieScaleProvider } : {});
  registerTradeRoutes(app, save);
  registerTradeMarketRoutes(app, save);
  registerRosterRoutes(app, save);
  const asSeason = () => (save.sqlite.prepare('SELECT max(season) AS s FROM season').get() as { s: number }).s;
  registerAllStarWeekendRoutes(app, save, asSeason);
  // All-Star 3B slice 2: watch/coach the showcase live (event-only; committed through the shared result guard).
  const asLive = async <T>(reply: { code(n: number): { send(b: unknown): unknown } }, fn: () => T) => {
    try { return fn(); } catch (e) { if (e instanceof AllStarLiveError) return reply.code(e.status).send({ code: e.code, message: e.message }); throw e; }
  };
  app.get('/api/all-star/live', async () => allStarLive.state(save, asSeason()));
  app.post<{ Body: { coach?: 'EAST' | 'WEST' } | undefined }>('/api/all-star/live/start', async (req, reply) =>
    asLive(reply, () => allStarLive.start(save, asSeason(), req.body?.coach === 'EAST' || req.body?.coach === 'WEST' ? req.body.coach : undefined)));
  app.post<{ Body: { steps?: number } | undefined }>('/api/all-star/live/step', async (req, reply) =>
    asLive(reply, () => allStarLive.step(save, asSeason(), req.body?.steps === 8 ? 8 : 1)));
  app.post<{ Body: { command: LiveCommandInput } }>('/api/all-star/live/command', async (req, reply) => asLive(reply, () => allStarLive.command(save, asSeason(), req.body.command)));
  app.post<{ Body: { finish?: boolean } | undefined }>('/api/all-star/live/commit', async (req, reply) => asLive(reply, () => allStarLive.commit(save, asSeason(), req.body?.finish === true)));
  app.post('/api/all-star/live/abandon', async (_req, reply) => asLive(reply, () => allStarLive.abandon(save, asSeason())));
  app.post('/api/all-star/sim', async (_req, reply) => {
    const m = save.db.select().from(saveMeta).get()!, s = save.sqlite.prepare('SELECT max(season) AS s FROM season').get() as { s: number };
    const r = simAllStarGame(save, s.s, m.currentDate as IsoDate);
    return r.ok ? r : reply.code(409).send({ message: r.reason });
  });
  registerDevelopmentRoutes(app, save, reader);
  registerWorldRoutes(app, save);
  registerHistoryRoutes(app, save);
  registerMediaRoutes(app, save);
  registerCupViewRoutes(app, save);
  registerFrontOfficeRoutes(app, save);
  registerChemistryRoutes(app, save);
  registerPlayerStatsRoutes(app, save);
  registerCourtRoutes(app, save);
  registerRivalryRoutes(app, save);
  registerAgencyRoutes(app, save);
  registerExtensionRoutes(app, save);
  registerExtensionDeskRoutes(app, save);
  const notFound = (what: string) => ({ statusCode: 404, error: 'Not Found', message: `${what} not found` });

  // The Next.js dev server runs on another port; this is a local single-user app.
  app.addHook('onSend', async (_req, reply) => {
    reply.header('access-control-allow-origin', '*');
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/league', async () => reader.league());
  app.get('/api/gm-profile', async () => gmProfileView(save));
  app.get('/api/gm-moves', async () => gmMovesView(save));
  app.post('/api/gm-moves/grade', async () => refreshMoveGrades(save));
  app.get('/api/teams', async () => reader.teams());

  app.get<{ Querystring: Record<string, unknown> }>('/api/exhibition', async (req, reply) => {
    try {
      const { dto, modelNotes } = exhibition.simulate(req.query);
      reply.header('x-exhibition-model-note', modelNotes.join(' '));
      reply.header('access-control-expose-headers', 'x-exhibition-model-note');
      return dto;
    } catch (error) {
      if (!(error instanceof ExhibitionError)) throw error;
      const label = error.statusCode === 400 ? 'Bad Request' : error.statusCode === 404 ? 'Not Found' : 'Unprocessable Entity';
      return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: label, message: error.message });
    }
  });

  app.get<{ Params: { id: string } }>('/api/teams/:id/roster', async (req, reply) => {
    const r = reader.roster(req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(`Team ${req.params.id}`));
  });

  app.get<{ Params: { id: string } }>('/api/teams/:id/cap-sheet', async (req, reply) => {
    const r = reader.capSheet(req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(`Team ${req.params.id}`));
  });

  app.get<{ Params: { id: string } }>('/api/teams/:id/picks', async (req, reply) => {
    const r = reader.picks(req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(`Team ${req.params.id}`));
  });

  app.get<{ Params: { id: string } }>('/api/players/:id', async (req, reply) => {
    const r = reader.player(req.params.id);
    if (!r) return reply.code(404).send(notFound(`Player ${req.params.id}`));
    if (r.teamId && r.teamId === savedMetaColumns(save).userTeamId && r.contract?.years.some(y => y.option === 'TEAM' || y.option === 'ROOKIE_TEAM_OPTION')) {
      const ctx = offseasonContext(save);
      const options = listOffseasonOptions(save, ctx, r.contract.id).filter(o => o.decider === 'USER');
      return { ...r, contract: { ...r.contract, options } };
    }
    return r;
  });

  // ── Head coach: game plan ──
  app.get<{ Params: { id: string } }>('/api/teams/:id/game-plan', async (req, reply) => {
    const r = gamePlanDto(save, reader, req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(`Team ${req.params.id}`));
  });
  app.put<{ Params: { id: string }; Body: unknown }>('/api/teams/:id/game-plan', async (req, reply) => {
    const id = req.params.id.toUpperCase();
    try {
      updateGamePlan(save, id, req.body);
    } catch (error) {
      if (!(error instanceof GamePlanError)) throw error;
      const label = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found' }[error.statusCode];
      return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: label, message: error.message });
    }
    return gamePlanDto(save, reader, id);
  });
  // COACH-ADAPT: full-GM user team applies the coach's pending weekly suggestion to its saved tactics.
  app.post<{ Params: { id: string } }>('/api/teams/:id/game-plan/apply-suggestion', async (req, reply) => {
    const id = req.params.id.toUpperCase();
    try {
      applyCoachSuggestion(save, id);
    } catch (error) {
      if (!(error instanceof GamePlanError)) throw error;
      const label = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found' }[error.statusCode];
      return reply.code(error.statusCode).send({ statusCode: error.statusCode, error: label, message: error.message });
    }
    return gamePlanDto(save, reader, id);
  });

  // ── Season loop ──
  app.get('/api/standings', async () => views.standings(save));
  // P10-8: live MVP / DPOY ladders (read only; the path avoids 'award', which the accolade guard reserves).
  app.get('/api/mvp-race', async () => awardRaceView(save));
  // P10-7: league-wide player stats (regular season by default; ?type=PLAYOFFS).
  app.get<{ Querystring: { type?: string } }>('/api/stats/players', async (req, reply) => {
    const type = req.query.type ?? 'REGULAR_SEASON';
    if (!(LEAGUE_STATS_SEASON_TYPES as readonly string[]).includes(type)) return reply.code(400).send({ statusCode: 400, error: 'Bad Request', message: `type must be ${LEAGUE_STATS_SEASON_TYPES.join(' or ')}` });
    return leagueStatsView(save, type as LeagueStatsSeasonType);
  });
  app.get('/api/playoffs', async () => playoffsView(save));
  app.get('/api/draft-lottery', async () => draftLotteryView(save));
  app.get('/api/pick-rulings', async () => pickRulingView(save));
  app.post<{ Body: unknown }>('/api/pick-rulings', async (req, reply) => {
    try { return applyUserPickRuling(save, req.body); }
    catch (error) {
      if (!(error instanceof PickRulingError)) throw error;
      return reply.code(error.statusCode).send({ statusCode: error.statusCode, message: error.message });
    }
  });
  // U16 (2H): no-write audit preview, then the canonical append-only repair command (guarded by its version).
  app.get('/api/frozen-picks/legacy-unfreeze-audit', async () => auditLegacyUnfreezes(save));
  app.post<{ Body: unknown }>('/api/frozen-picks/legacy-unfreeze-repair', async (req, reply) => {
    try { return repairLegacyUnfreezes(save, req.body); }
    catch (error) {
      if (!(error instanceof FrozenPickRepairError)) throw error;
      return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
    }
  });
  app.get<{ Params: { id: string } }>('/api/teams/:id/schedule', async (req, reply) => {
    const r = views.teamSchedule(save, req.params.id.toUpperCase());
    return r ?? reply.code(404).send(notFound(`Team ${req.params.id}`));
  });
  app.get<{ Params: { id: string } }>('/api/games/:id', async (req, reply) => {
    const r = views.gameBox(save, req.params.id);
    return r ?? reply.code(404).send(notFound(`Game ${req.params.id}`));
  });
  app.get<{ Params: { id: string } }>('/api/games/:id/play-by-play', async (req, reply) => {
    try {
      return verifyAndReplayGame(save, req.params.id);
    } catch (error) {
      if (error instanceof PlayByPlayError) {
        const labels: Record<number, string> = {
          400: 'Bad Request',
          404: 'Not Found',
          409: 'Conflict',
          422: 'Unprocessable Entity',
          500: 'Internal Server Error',
        };
        return reply.code(error.statusCode).send({
          statusCode: error.statusCode,
          error: labels[error.statusCode] ?? 'Error',
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }
  });
  app.get<{ Querystring: { date?: string } }>('/api/games', async (req) => views.leagueDay(save, req.query.date ?? reader.league().currentDate));
  app.get('/api/inbox', async () => views.inbox(save));
  app.post('/api/inbox/read-all', async () => ({ ok: true, marked: views.markAllRead(save) }));
  app.post<{ Params: { id: string } }>('/api/inbox/:id/dismiss-deadline', async (req, reply) =>
    dismissDeadlineReminder(save, req.params.id) ? { ok: true } : reply.code(404).send(notFound('Contract deadline reminder not found')));
  app.post<{ Params: { id: string } }>('/api/inbox/:id/read', async (req, reply) =>
    views.markRead(save, req.params.id) ? { ok: true } : reply.code(404).send(notFound(`Message ${req.params.id}`)));
  registerAdvanceRoute(app, () => save);

  // ── Live Game Session ──
  app.get('/api/live-game', async () => {
    const active = liveSessionManager.getActiveSession();
    if (active) {
      return { active: true, gameId: active.gameId, state: active.session.getState() };
    }
    const eligible = liveSessionManager.getEligibleGame(save);
    return { active: false, eligibleGameId: eligible?.gameId ?? null };
  });

  app.post<{ Body: { gameId?: string } | undefined }>('/api/live-game/start', async (req, reply) => {
    try {
      const state = liveSessionManager.startSession(save, req.body?.gameId);
      return { ok: true, state };
    } catch (error) {
      if (error instanceof LiveSessionError) {
        return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post<{ Body: { gameId?: string; steps?: number } | undefined }>('/api/live-game/step', async (req, reply) => {
    try {
      return liveSessionManager.stepSession(req.body?.gameId, req.body?.steps === 8 ? 8 : 1);
    } catch (error) {
      if (error instanceof LiveSessionError) {
        return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post<{ Body: { gameId?: string; command: any } }>('/api/live-game/command', async (req, reply) => {
    try {
      if (!req.body || !req.body.command) {
        return reply.code(400).send({ statusCode: 400, code: 'INVALID_COMMAND', message: 'Missing command payload' });
      }
      return liveSessionManager.commandSession(req.body.command, req.body.gameId);
    } catch (error) {
      if (error instanceof LiveSessionError) {
        return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post<{ Body: { gameId?: string } | undefined }>('/api/live-game/commit', async (req, reply) => {
    try {
      return liveSessionManager.commitSession(save, req.body?.gameId);
    } catch (error) {
      if (error instanceof LiveSessionError) {
        return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post<{ Body: { gameId?: string } | undefined }>('/api/live-game/abandon', async (req, reply) => {
    try {
      return liveSessionManager.abandonSession(req.body?.gameId);
    } catch (error) {
      if (error instanceof LiveSessionError) {
        return reply.code(error.statusCode).send({ statusCode: error.statusCode, code: error.code, message: error.message });
      }
      throw error;
    }
  });

  // ── Offseason: readiness and team-option decisions ──
  // The draft owner's read-only readiness is authoritative; tests may inject a provider.
  registerOffseasonRoutes(app, save, { draftReadiness: opts.draftReadiness ?? draftReadiness,
    ...(opts.rookieScaleProvider ? { scaleProvider: opts.rookieScaleProvider } : {}) });

  return app;
}
