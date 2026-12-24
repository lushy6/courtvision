import type { CpuOfferResponse, TradeCommitCommand, TradeCommitResult, TradePreview, TradeProposalDto } from '@nba/server/api';

export type TradeFailure = { error: string; code: string; retrySameCommand: boolean; reasons: string[] };
export type TradeReply<T> = { data: T } | TradeFailure;

/** No success or rollback assumption after a lost commit response. Keep its exact command for retry. */
export async function tradeRequest<T>(path: string, body: unknown): Promise<TradeReply<T>> {
  // An offer acceptance replays to the same trade id, so it is retry-safe like a commit.
  const committing = path === 'commit' || path.endsWith('/commit') || path.endsWith('/accept');
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/trades/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
    });
    const json = await response.json().catch(() => null);
    if (response.ok && json) return { data: json as T };
    return { error: json?.message ?? `Game service returned ${response.status}.`, code: json?.code ?? 'SERVER_ERROR',
      retrySameCommand: committing && (response.status >= 500 || response.ok || json?.code === 'SAVE_BUSY'),
      reasons: [...(json?.validation?.violations ?? []), ...(json?.blockers ?? [])]
        .map((r: { code: string; detail: string; teamId?: string; assetId?: string }) => `${r.code}${r.teamId ? ` (${r.teamId})` : ''}${r.assetId ? ` [${r.assetId}]` : ''}: ${r.detail}`) };
  } catch {
    return { error: committing ? 'Commit outcome is unknown. Retry the same command to recover its receipt.' : 'The local game service is not reachable. Try validation again.',
      code: 'CONNECTION_ERROR', retrySameCommand: committing, reasons: [] };
  }
}

/**
 * Accept or decline a CPU offer to your team. Accepting re-validates on the server and is idempotent, so
 * a lost response is safe to retry; a stale offer comes back EXPIRED with a readable `reason`.
 */
export const respondToOffer = (offerId: string, decision: 'accept' | 'decline') =>
  tradeRequest<CpuOfferResponse>(`offers/${encodeURIComponent(offerId)}/${decision}`, {});

/** The status line shown after a decision. */
export function offerOutcome(reply: TradeReply<CpuOfferResponse>): string {
  if ('error' in reply) return reply.error;
  const r = reply.data;
  if (r.status === 'ACCEPTED') return `Trade accepted and executed (${r.tradeId}).`;
  if (r.status === 'REJECTED') return 'Offer declined. Nothing was traded.';
  return `This offer can no longer be accepted. ${r.reason ?? 'It expired.'} Nothing was traded.`;
}

export const validateProposal =(proposal: TradeProposalDto) => tradeRequest<TradePreview>('validate', proposal);
export const executeProposal = (command: TradeCommitCommand) => tradeRequest<TradeCommitResult>('commit', command);
