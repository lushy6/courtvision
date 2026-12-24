import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeProposal, validateProposal } from './trade-api';

afterEach(() => vi.unstubAllGlobals());
const proposal = { teams: ['A', 'B'], assets: [{ kind: 'CASH' as const, amount: 5, from: 'A', to: 'B' }] };
const command = { proposal, expectedVersion: 'snapshot', idempotencyKey: 'stable-request' };
describe('trade API relay', () => {
  it('POSTs validation read-only without commit metadata', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ committable: false })); vi.stubGlobal('fetch', fetch);
    expect(await validateProposal(proposal)).toEqual({ data: { committable: false } });
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/trades/validate'), expect.objectContaining({ method: 'POST', cache: 'no-store', body: JSON.stringify(proposal) }));
  });
  it('relays exact version and request identity on a repeated commit and preserves replay receipt', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ tradeId: 'trade-stable-request', applied: false })); vi.stubGlobal('fetch', fetch);
    expect(await executeProposal(command)).toEqual({ data: { tradeId: 'trade-stable-request', applied: false } });
    await executeProposal(command);
    expect(fetch.mock.calls[0]![1].body).toBe(JSON.stringify(command));
    expect(fetch.mock.calls[1]![1].body).toBe(fetch.mock.calls[0]![1].body);
  });
  it.each(['STALE_TRADE', 'IDEMPOTENCY_CONFLICT', 'SAVE_NOT_READY'])('preserves %s without redirect or retry authorization', async code => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code, message: 'Validate again.' }, { status: 409 })));
    expect(await executeProposal(command)).toMatchObject({ code, error: 'Validate again.', retrySameCommand: false });
  });
  it('keeps validation violations and persistence blockers on rejection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: 'TRADE_REJECTED', message: 'Rejected', validation: { violations: [{ code: 'PLAYER_CONSENT_REQUIRED', teamId: 'A', assetId: 'p', detail: 'Obtain consent' }] }, blockers: [{ code: 'CONDITIONAL_PICK_UNSUPPORTED', detail: 'Cannot assign' }] }, { status: 422 })));
    expect(await executeProposal(command)).toMatchObject({ retrySameCommand: false, reasons: ['PLAYER_CONSENT_REQUIRED (A) [p]: Obtain consent', 'CONDITIONAL_PICK_UNSUPPORTED: Cannot assign'] });
  });
  it.each([409, 500, 503])('keeps exact-command retry available for busy/uncertain commit (%s)', async status => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: status === 409 ? 'SAVE_BUSY' : 'SERVER_ERROR' }, { status })));
    expect(await executeProposal(command)).toMatchObject({ retrySameCommand: true });
  });
  it('never calls a lost commit response a rollback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('lost response')));
    expect(await executeProposal(command)).toMatchObject({ code: 'CONNECTION_ERROR', retrySameCommand: true, error: expect.stringContaining('unknown') });
    expect(await validateProposal(proposal)).toMatchObject({ retrySameCommand: false });
  });
  it('handles unreadable success and error responses conservatively', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })));
    expect(await executeProposal(command)).toMatchObject({ retrySameCommand: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 502 })));
    expect(await validateProposal(proposal)).toMatchObject({ code: 'SERVER_ERROR', retrySameCommand: false });
  });
});
