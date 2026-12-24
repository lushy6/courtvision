import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerTradeRoutes } from './routes.js';
import { commitTrade, validateTradeProposal } from './tradeService.js';
import { acceptanceFixture, acceptanceProposals } from './acceptanceFixture.js';

afterEach(() => vi.unstubAllGlobals());
describe('production trade acceptance gate (no acceptance mock)', () => {
  it.each(acceptanceProposals)('rejects $name at service and HTTP boundaries without writes', async ({ proposal }) => {
    const s = acceptanceFixture(); const app = Fastify(); registerTradeRoutes(app, s);
    try {
      const before = s.sqlite.serialize();
      const preview = validateTradeProposal(s, proposal);
      expect(preview.committable).toBe(false);
      // Unvaluable (no evidence / not two teams) or valued and refused as a one-sided exchange.
      const counterparty = expect.objectContaining({ code: expect.stringMatching(/^COUNTERPARTY_(ACCEPTANCE_UNAVAILABLE|REJECTED)$/) });
      expect(preview.blockers).toContainEqual(counterparty);
      if (preview.acceptance) expect(preview.acceptance).toMatchObject({ accepted: false, checks: { exchange: false } });
      if (proposal.teams.length === 3) expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'TRADE_AUTHORITY_REQUIRED' }));
      const command = { proposal, expectedVersion: preview.version, idempotencyKey: 'no-acceptance', accepted: true, counterpartyAccepted: true };
      expect(() => commitTrade(s, command)).toThrow(expect.objectContaining({ code: 'TRADE_REJECTED', statusCode: 422 }));
      const response = await app.inject({ method: 'POST', url: '/api/trades/commit', payload: command });
      expect(response.statusCode).toBe(422);
      expect(response.json().blockers).toContainEqual(counterparty);
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { await app.close(); s.close(); }
  });
});
