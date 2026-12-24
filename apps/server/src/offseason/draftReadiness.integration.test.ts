import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { contract, draftPick, player, type SaveHandle } from '@nba/schema';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { draftBlockers as draftOwnerBlockers, draftReadiness, ensureDraftClass } from '../draft/service.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import type { OffseasonDto } from './types.js';
import { registerOffseasonRoutes } from './routes.js';

/**
 * Integration of the draft owner's read-only `draftReadiness` with the offseason checklist through
 * `buildApp`: the next season stays blocked until every pick of the next draft is resolved to a
 * committed player, and the stand-in DRAFT_UNAVAILABLE blocker never appears in the application.
 */
describe.skipIf(!existsSync(DEFAULT_LEAGUE))('offseason readiness × draft readiness', { timeout: 60_000 }, () => {
  let save: SaveHandle;
  let app: FastifyInstance;
  const draftBlockers = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/offseason' });
    expect(res.statusCode).toBe(200);
    const dto = res.json<OffseasonDto>();
    expect(dto.nextSeason).toBe(2027);
    return dto.readiness.blockers.filter((b) => b.code.startsWith('DRAFT_'));
  };
  const picks2027 = () => save.db.select().from(draftPick)
    .where(and(eq(draftPick.draftYear, 2027), eq(draftPick.extinguished, false))).orderBy(asc(draftPick.id)).all();

  beforeAll(async () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    save = createSaveFromLeague(':memory:', league, { name: 'offseason-draft', saveSeed: 41, userTeamId: 'CHI' });
    app = buildApp(save);
    await app.ready();
  });
  afterAll(async () => { await app?.close(); save?.close(); });

  it('without a persisted class the draft is incomplete, never "unavailable"', async () => {
    const blockers = await draftBlockers();
    expect(blockers.map((b) => b.code)).toEqual(['DRAFT_INCOMPLETE']);
    expect(blockers[0]!.detail).toContain(`${picks2027().length} pick(s)`);
    expect(draftReadiness(save, 2027).complete).toBe(false);
  });

  it('standalone routes also default to the authoritative draft service without view writes', async () => {
    const standalone = Fastify();
    registerOffseasonRoutes(standalone, save);
    const before = save.sqlite.prepare('SELECT total_changes() AS n').get();
    try {
      const dto = (await standalone.inject({ method: 'GET', url: '/api/offseason' })).json<OffseasonDto>();
      expect(dto.readiness.blockers.filter(b => b.code.startsWith('DRAFT_')).map(b => b.code)).toEqual(['DRAFT_INCOMPLETE']);
      expect(save.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(before);
    } finally { await standalone.close(); }
  });

  it('a published class with unresolved picks still blocks the next season', async () => {
    expect(ensureDraftClass(save, 2027).created).toBe(true);
    expect((await draftBlockers()).map((b) => b.code)).toEqual(['DRAFT_INCOMPLETE']);
  });

  it('resolving every pick to a committed player clears the draft blocker; one open pick restores it', async () => {
    // On the bundled dataset the real draft stops at the first pending swap (owner B scope), so a
    // fully made draft cannot be reached through selections yet. Write the resolution columns the
    // draft authority model reads; host.franchise.test.ts covers real selections through the host.
    // Stand-ins are players under an active contract, so C3 counts their first-round rights as signed.
    const players = save.db.selectDistinct({ id: player.personId }).from(player)
      .innerJoin(contract, and(eq(contract.playerId, player.personId), isNull(contract.terminatedDate))).orderBy(asc(player.personId)).all();
    const picks = picks2027();
    expect(players.length).toBeGreaterThanOrEqual(picks.length);
    picks.forEach((p, i) => save.db.update(draftPick)
      .set({ resolvedPlayerId: players[i]!.id, resolvedPickNumber: p.resolvedPickNumber ?? i + 1, conveyed: p.conveyed ?? p.currentOwnerId !== p.originalOwnerId })
      .where(eq(draftPick.id, p.id)).run());
    expect(draftOwnerBlockers(save, 2027)).toEqual([]);
    expect(draftReadiness(save, 2027)).toEqual({ year: 2027, complete: true, unresolvedPickIds: [] });
    expect(await draftBlockers()).toEqual([]);

    const open = picks[0]!;
    save.db.update(draftPick).set({ resolvedPlayerId: null }).where(eq(draftPick.id, open.id)).run();
    const blockers = await draftBlockers();
    expect(blockers.map((b) => b.code)).toEqual(['DRAFT_INCOMPLETE']);
    expect(blockers[0]!.detail).toContain('1 pick(s)');
    expect(draftReadiness(save, 2027).unresolvedPickIds).toEqual([open.id]);
  });
});
