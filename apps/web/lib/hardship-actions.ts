'use server';

import { refresh } from 'next/cache';

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

/** Hardship 10-day: one atomic request; the same requestId replays instead of signing twice. */
export async function signHardshipAction(playerId: string, requestId: string): Promise<{ ok: true; replayed: boolean } | { error: string }> {
  if (typeof playerId !== 'string' || typeof requestId !== 'string' || !playerId || !requestId) return { error: 'Invalid request.' };
  let response: Response;
  try {
    response = await fetch(`${base()}/api/roster/hardship/sign`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ playerId, requestId }), cache: 'no-store',
    });
  } catch {
    return { error: 'The local game service is not reachable. Nothing was changed.' };
  }
  const json = (await response.json().catch(() => null)) as { message?: string; replayed?: boolean } | null;
  refresh();
  if (!response.ok) return { error: json?.message ?? `The signing failed (API ${response.status}).` };
  return { ok: true, replayed: json?.replayed === true };
}
