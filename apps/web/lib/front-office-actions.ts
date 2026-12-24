'use server';

import { refresh } from 'next/cache';

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

/** "Confirm current rotation": the server rechecks the next game and the exact reviewed injury set. */
export async function confirmRotationReviewAction(gameId: string, eventKey: string): Promise<{ ok: true } | { error: string; stale: boolean }> {
  if (typeof gameId !== 'string' || typeof eventKey !== 'string' || !gameId || !eventKey) return { error: 'Invalid review.', stale: false };
  let response: Response;
  try {
    response = await fetch(`${base()}/api/front-office/tasks/rotation-review/confirm`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gameId, eventKey }), cache: 'no-store',
    });
  } catch {
    return { error: 'The local game service is not reachable. Nothing was changed.', stale: false };
  }
  const json = (await response.json().catch(() => null)) as { message?: string } | null;
  refresh();
  if (!response.ok) return { error: json?.message ?? `The confirmation failed (API ${response.status}).`, stale: response.status === 409 };
  return { ok: true };
}
