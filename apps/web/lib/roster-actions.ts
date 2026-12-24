'use server';

import type { WaivePreviewDto, WaiveResultDto } from '@nba/server/api';
import { refresh } from 'next/cache';

/** Roster mutations (work-queue Item 8: waive). The server computes every amount and re-validates everything. */

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
const safeId = (s: unknown): s is string => typeof s === 'string' && /^[\w.:-]{1,200}$/.test(s);
export type RosterActionResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<RosterActionResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${base()}/api${path}`, {
      method, cache: 'no-store',
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    return { ok: false, error: 'The local game service is not reachable. Nothing was changed.' };
  }
  const json = (await response.json().catch(() => null)) as ({ message?: string; code?: string } & T) | null;
  if (method === 'POST') refresh();
  if (!response.ok) return { ok: false, error: json?.message ?? `The request failed (API ${response.status}).`, ...(json?.code ? { code: json.code } : {}) };
  return { ok: true, data: json as T };
}

/** Dead money by season for waiving this contract now, as the server would book it. Read-only. */
export async function waivePreviewAction(contractId: string) {
  if (!safeId(contractId)) return { ok: false, error: 'Invalid contract.' } as const;
  return call<WaivePreviewDto>('GET', `/contracts/${encodeURIComponent(contractId)}/waive-preview`);
}

/** Waive the player (optionally using the stretch provision). */
export async function waivePlayerAction(contractId: string, stretch = false) {
  if (!safeId(contractId) || typeof stretch !== 'boolean') return { ok: false, error: 'Invalid waive request.' } as const;
  return call<WaiveResultDto>('POST', `/contracts/${encodeURIComponent(contractId)}/waive`, { stretch });
}
