import { setImmediate } from 'node:timers/promises';
import { diffDays, type IsoDate } from '@nba/core';
import type { SaveHandle } from '@nba/schema';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AdvanceProgressDto, AdvanceStreamEvent } from '../api/types.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { ActiveListBlockedError } from './activeLists.js';
import { advance, type AdvanceMode } from './loop.js';
import { AdvanceBusyError, advanceJobRunning, requestAdvanceStop, runAdvanceJob } from './advanceJob.js';

const MODES: readonly AdvanceMode[] = ['day', 'week', 'next-game', 'month', 'next-event', 'date'];

/**
 * `releaseTurn` (desktop host): hands the request queue back once a day-step job is registered, so reads and
 * Stop are served between days; the onRequest guard below refuses writes while the job runs.
 */
export function registerAdvanceRoute(app: FastifyInstance, loadedSave: () => SaveHandle | undefined, stream = false, releaseTurn?: (req: FastifyRequest) => void) {
  if (stream) {
    // O5: while a day-step job runs, other requests are served between days; only reads may run then.
    app.addHook('onRequest', async (req, reply) => {
      const save = loadedSave();
      if (req.method === 'GET' || req.method === 'HEAD' || req.url.startsWith('/api/advance/stop') || !save || !advanceJobRunning(save)) return;
      return reply.code(409).send({ statusCode: 409, error: 'Conflict', code: 'ADVANCE_IN_PROGRESS', message: new AdvanceBusyError().message });
    });
    app.post('/api/advance/stop', async () => {
      const save = loadedSave();
      return { stopping: save ? requestAdvanceStop(save) : false };
    });
  }
  app.post<{ Body: { mode?: string; until?: string } }>('/api/advance' + (stream ? '/progress' : ''), async (req, reply) => {
    const save = loadedSave();
    if (!save) return reply.code(409).send({ statusCode: 409, error: 'NO_SAVE', message: 'No franchise loaded' });
    const mode = (req.body?.mode ?? 'day') as AdvanceMode;
    const until = req.body?.until;
    if (!MODES.includes(mode)) {
      return reply.code(400).send({ statusCode: 400, error: 'Bad Request', message: `mode must be one of ${MODES.join(', ')}` });
    }
    if (mode === 'date') {
      const current = savedMetaColumns(save).currentDate as IsoDate;
      if (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(`${until}T00:00:00Z`)) || until <= current || diffDays(current, until as IsoDate) > 366) {
        return reply.code(400).send({ statusCode: 400, error: 'Bad Request', message: 'until must be a calendar date after the current date (within one year)' });
      }
    }
    const target = mode === 'date' ? until as IsoDate : undefined;
    if (!stream) {
      try {
        return advance(save, mode, target);
      } catch (error) {
        if (error instanceof ActiveListBlockedError) {
          return reply.code(422).send({ statusCode: 422, error: 'Unprocessable Entity', code: error.code, gameId: error.gameId, teamId: error.teamId, blockers: error.blockers, message: error.message });
        }
        throw error;
      }
    }

    // The host owns the save for the entire request. Inject would buffer all chunks until the sim finished.
    reply.hijack();
    const output = reply.raw;
    output.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    output.flushHeaders();
    await setImmediate();
    const emit = (event: AdvanceStreamEvent) => {
      if (output.destroyed) return;
      output.write(JSON.stringify(event) + '\n');
      // Node normally uncorks on the next tick, which the synchronous transaction blocks.
      output.socket?.uncork();
    };
    try {
      const onProgress = (progress: AdvanceProgressDto) => emit({ type: 'progress', progress });
      let result;
      if (target) result = advance(save, mode, target, onProgress);
      else {
        const job = runAdvanceJob(save, mode as Exclude<AdvanceMode, 'date'>, onProgress);
        if (advanceJobRunning(save)) releaseTurn?.(req);
        result = await job;
      }
      emit({ type: 'result', result });
    } catch (error) {
      req.log.error({ err: error }, 'Simulation could not advance');
      emit({ type: 'error', message: error instanceof ActiveListBlockedError || error instanceof AdvanceBusyError ? error.message : 'The simulation could not advance.' });
    } finally {
      output.end();
    }
  });
}
