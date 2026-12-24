import Fastify from 'fastify';
import { contract, contractYear, deadMoney, person, player, rosterSlot } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fixture, USER } from '../../server/src/draft/testFixture';
import { registerRosterRoutes } from '../../server/src/roster/routes';
import { waivePlayerAction, waivePreviewAction } from './roster-actions';

afterEach(() => { vi.unstubAllGlobals(); cleanup(); });
vi.mock('next/cache', () => ({ refresh: vi.fn() }));

/** The draft fixture (2027-06-20, before the first pick) plus one two-season user contract. */
function save() {
  const s = fixture({ financials: 'scale', secondRound: 'published' });
  s.db.insert(person).values({ id: 'p1', firstName: 'Known', lastName: 'Player', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'p1', positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: 'c-p1', playerId: 'p1', teamId: USER, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  for (const season of [2026, 2027]) s.db.insert(contractYear).values({ id: `c-p1-${season}`, contractId: 'c-p1', teamId: USER, season, baseSalary: 4_000_000, capHit: 4_000_000,
    taxHit: 4_000_000, guaranteeType: 'FULL', guaranteeAmount: 4_000_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  s.db.insert(rosterSlot).values({ id: 'slot-p1', playerId: 'p1', teamId: USER, slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
  return s;
}

describe('waive actions relay the real routes (work-queue Item 8)', () => {
  it('previews the server\'s dead money, waives, and reports a replay as a readable error', async () => {
    const s = save(); const app = Fastify(); registerRosterRoutes(app, s);
    try {
      const calls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname; calls.push(`${init.method} ${path}`);
        const r = await app.inject({ method: init.method as 'GET' | 'POST', url: path, ...(init.body ? { payload: JSON.parse(String(init.body)) } : {}) });
        return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
      }));
      const preview = await waivePreviewAction('c-p1');
      expect(preview).toMatchObject({ ok: true, data: { totalDeadMoney: 8_000_000, deadMoney: [{ season: 2026, amount: 4_000_000 }, { season: 2027, amount: 4_000_000 }] } });
      const done = await waivePlayerAction('c-p1');
      expect(done).toMatchObject({ ok: true, data: { applied: true, totalDeadMoney: 8_000_000 } });
      expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'p1')).all()).toHaveLength(2);
      expect(await waivePlayerAction('c-p1')).toEqual({ ok: false, code: 'ALREADY_WAIVED', error: 'This contract was already waived; nothing was changed.' });
      expect(await waivePreviewAction('../x')).toEqual({ ok: false, error: 'Invalid contract.' });
      expect(calls).toEqual(['GET /api/contracts/c-p1/waive-preview', 'POST /api/contracts/c-p1/waive', 'POST /api/contracts/c-p1/waive']);
    } finally { await app.close(); }
  });

  it('an unreachable service changes nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    expect(await waivePlayerAction('c-p1')).toEqual({ ok: false, error: 'The local game service is not reachable. Nothing was changed.' });
  });
});
