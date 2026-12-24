import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdvanceStreamEvent } from './api/types.js';
import { buildHost } from './host.js';
import { DEFAULT_LEAGUE } from './paths.js';

// O5 on the desktop host: the request queue must not hold reads, writes or Stop behind a day-step job.
describe.skipIf(!existsSync(DEFAULT_LEAGUE))('desktop host advance job', { timeout: 300_000 }, () => {
  let dir: string;
  let host: FastifyInstance;
  let base: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nba-advance-stop-'));
    host = await buildHost({ savesDir: dir, leaguePath: DEFAULT_LEAGUE });
    const created = await host.inject({ method: 'POST', url: '/api/saves', payload: { displayName: 'Stop Test', teamId: 'BOS', startOption: 'opening-night', seed: 42 } });
    expect(created.statusCode).toBe(201);
    base = await host.listen({ host: '127.0.0.1', port: 0 });
  });
  afterAll(async () => { await host.close(); rmSync(dir, { recursive: true, force: true }); });

  it('serves reads, refuses writes and honours Stop while a month advance runs', async () => {
    const response = await fetch(`${base}/api/advance/progress`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'month' }) });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events: AdvanceStreamEvent[] = [];
    let probed = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const event = JSON.parse(buffer.slice(0, nl)) as AdvanceStreamEvent;
        buffer = buffer.slice(nl + 1);
        events.push(event);
        if (!probed && event.type === 'progress' && event.progress.daysCompleted >= 2) {
          probed = true;
          expect((await fetch(`${base}/api/saves`)).status).toBe(200);
          expect((await fetch(`${base}/api/advance/progress`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'day' }) })).status).toBe(409);
          expect(await (await fetch(`${base}/api/advance/stop`, { method: 'POST' })).json()).toEqual({ stopping: true });
        }
      }
    }
    const result = events.at(-1);
    expect(result).toMatchObject({ type: 'result', result: { stoppedByUser: true } });
    expect(result?.type === 'result' && result.result.daysAdvanced).toBeLessThan(30);
  });
});
