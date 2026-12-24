import { existsSync, readFileSync } from 'node:fs';
import { addDays, type IsoDate } from '@nba/core';
import type { LeagueFile } from '@nba/league-import';
import { game, inboxMessage, saveMeta, type SaveHandle } from '@nba/schema';
import { and, asc, eq, gte, or } from 'drizzle-orm';
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { initializeSeason } from './loop.js';
import { registerAdvanceRoute } from './advanceRoutes.js';
import type { AdvanceStreamEvent } from '../api/types.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);

describe.skipIf(!hasLeague)('calendar "Sim to this date" (advance mode date)', { timeout: 120_000 }, () => {
  const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
  const saves: SaveHandle[] = [];
  const apps: ReturnType<typeof buildApp>[] = [];
  const make = () => {
    const s = createSaveFromLeague(':memory:', league, { name: 'sim-to', saveSeed: 5, userTeamId: 'GSW' });
    initializeSeason(s);
    const app = buildApp(s);
    saves.push(s); apps.push(app);
    return { s, app };
  };
  afterAll(async () => { for (const a of apps) await a.close(); for (const s of saves) s.close(); });
  const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate as IsoDate;
  const finals = (s: SaveHandle) => s.db.select({ id: game.id, h: game.homeScore, a: game.awayScore }).from(game).where(eq(game.status, 'FINAL')).orderBy(asc(game.id)).all();

  it('stops on the chosen date before its games, exactly like the same number of single days', async () => {
    const a = make(), b = make();
    const until = addDays(date(a.s), 3);
    const r = await a.app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'date', until } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ to: until, daysAdvanced: 3, stoppedReason: 'COMPLETED' });
    expect(date(a.s)).toBe(until);
    for (let i = 0; i < 3; i++) expect((await b.app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'day' } })).statusCode).toBe(200);
    expect(date(b.s)).toBe(until);
    expect(finals(a.s).length).toBeGreaterThan(0);
    expect(finals(a.s)).toEqual(finals(b.s));
  });

  it('rejects a missing, malformed, past or far-future target without moving the calendar', async () => {
    const { s, app } = make();
    const today = date(s);
    for (const until of [undefined, 'soon', '2026-13-45', today, addDays(today, -1), addDays(today, 400)]) {
      const r = await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'date', until } });
      expect(r.statusCode).toBe(400);
    }
    expect(date(s)).toBe(today);
  });

  it('reports only the games and medical reports from the completed week advance', async () => {
    const { s, app } = make();
    const from = date(s);
    const next = s.db.select().from(game).where(and(eq(game.status, 'SCHEDULED'), gte(game.date, from),
      or(eq(game.homeTeamId, 'GSW'), eq(game.awayTeamId, 'GSW')))).orderBy(asc(game.date)).get()!;
    const mail = (id: string, date: string, gameId: string) => s.db.insert(inboxMessage).values({
      id, date, category: 'INJURY', from: 'Medical staff', subject: id, body: '',
      actions: [{ id: 'box', label: 'Box score', kind: 'OPEN_GAME', payload: { gameId } }], read: false, resolved: false,
    }).run();
    mail('previously saved same-game medical report', next.date, next.id);
    mail('prior medical report', addDays(from, -1), next.id);
    mail('outside medical report', addDays(from, 7), next.id);
    mail('other game medical report', next.date, 'not-part-of-advance');
    const result = (await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'week' } })).json();
    expect(result).toMatchObject({ from, daysAdvanced: 7, weekRecap: { rotation: expect.any(Array), coachChanges: expect.any(Array) } });
    expect(result.userGames).toEqual(expect.arrayContaining([expect.objectContaining({ gameId: next.id })]));
    const newReports = s.db.select().from(inboxMessage).where(eq(inboxMessage.category, 'INJURY')).all()
      .filter(m => m.id.startsWith('injury-'));
    expect(result.weekRecap.injuries.map((i: { id: string }) => i.id).sort()).toEqual(newReports.map(m => m.id).sort());
    expect(result.userGames.every((g: { date: string }) => g.date >= from && g.date < result.to)).toBe(true);
  });

  it('streams calendar checkpoints before returning the committed result', async () => {
    const { s } = make();
    const host = Fastify();
    registerAdvanceRoute(host, () => s, true);
    try {
      const base = await host.listen({ host: '127.0.0.1', port: 0 });
      const until = addDays(date(s), 3);
      const response = await fetch(`${base}/api/advance/progress`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'date', until }),
      });
      expect(response.headers.get('content-type')).toBe('application/x-ndjson');
      const events = (await response.text()).trim().split('\n').map((line) => JSON.parse(line) as AdvanceStreamEvent);
      expect(events.slice(0, -1)).toEqual([0, 1, 2, 3].map((daysCompleted) => ({ type: 'progress', progress: { daysCompleted, targetDays: 3 } })));
      expect(events.at(-1)).toMatchObject({ type: 'result', result: { to: until, daysAdvanced: 3, stoppedReason: 'COMPLETED' } });
      expect(date(s)).toBe(until);
    } finally { await host.close(); }
  });
});
