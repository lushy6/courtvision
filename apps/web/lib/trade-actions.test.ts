import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acceptanceFixture, acceptanceProposals } from '../../server/src/transactions/acceptanceFixture';
import { registerTradeRoutes } from '../../server/src/transactions/routes';
import { validateTradeProposal } from '../../server/src/transactions/tradeService';
import { commitTradeAction, respondToOfferAction } from './trade-actions';

afterEach(() => vi.unstubAllGlobals());
vi.mock('next/cache', () => ({ refresh: vi.fn() }));

describe('offer decisions relay the real routes', () => {
  it('an unknown or invalid offer returns a readable message and writes nothing', async () => {
    const s = acceptanceFixture(); const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const before = s.sqlite.serialize();
      const urls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        urls.push(new URL(url).pathname);
        const r = await app.inject({ method: 'POST', url: new URL(url).pathname, payload: {} });
        return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
      }));
      expect(await respondToOfferAction('cpuoffer-missing', 'accept')).toEqual({ ok: false, message: 'No CPU trade offer cpuoffer-missing.' });
      expect(await respondToOfferAction('cpuoffer-missing', 'decline')).toEqual({ ok: false, message: 'No CPU trade offer cpuoffer-missing.' });
      expect(urls).toEqual(['/api/trades/offers/cpuoffer-missing/accept', '/api/trades/offers/cpuoffer-missing/decline']);
      expect(await respondToOfferAction('', 'accept')).toEqual({ ok: false, message: 'Invalid decision.' });
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); s.close(); }
  });
});
describe('server action uses the real closed acceptance boundary', () => {
  it.each(acceptanceProposals)('cannot authorize $name', async ({ proposal }) => {
    const s = acceptanceFixture(); const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const before = s.sqlite.serialize();
      const command = { proposal, expectedVersion: validateTradeProposal(s, proposal).version, idempotencyKey: 'action-rejected', accepted: true };
      vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        const r = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: JSON.parse(options.body) });
        return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
      }));
      const action = await commitTradeAction(command);
      // Unvaluable, or valued and refused as a one-sided exchange (V3 values cash-only offers and rejects them).
      expect(action).toMatchObject({ code: 'TRADE_REJECTED', retrySameCommand: false, reasons: expect.arrayContaining([expect.stringMatching(/COUNTERPARTY_(ACCEPTANCE_UNAVAILABLE|REJECTED)/)]) });
      if (proposal.teams.length === 3) expect(action).toMatchObject({ reasons: expect.arrayContaining([expect.stringContaining('TRADE_AUTHORITY_REQUIRED')]) });
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); s.close(); }
  });
});
