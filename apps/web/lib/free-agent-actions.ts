'use server';

import type { FreeAgentSigningPreviewDto } from '@nba/server/api';
import { refresh } from 'next/cache';

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
export interface MarketTerms { mechanism: string; years: number; firstYearSalary: number; raisePct: number }

async function call(path: 'preview' | 'sign', playerId: string, terms: MarketTerms) {
  if (!playerId || playerId.length > 200) return { ok: false as const, error: 'Invalid player.' };
  try {
    const response = await fetch(`${base()}/api/free-agent-market/${encodeURIComponent(playerId)}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(terms), cache: 'no-store',
    });
    const json = (await response.json().catch(() => null)) as (Record<string, unknown> & { message?: string }) | null;
    if (path === 'sign') refresh();
    if (response.ok && json) return { ok: true as const, data: json };
    return { ok: false as const, error: json?.message ?? `The request failed (API ${response.status}).` };
  } catch {
    return { ok: false as const, error: 'The local game service is not reachable. Nothing was changed.' };
  }
}

/** Read-only legality and willingness check; the server is the authority for every blocker. */
export async function previewMarketSigningAction(playerId: string, terms: MarketTerms) {
  const r = await call('preview', playerId, terms);
  return r.ok ? { ok: true as const, data: r.data as unknown as FreeAgentSigningPreviewDto } : r;
}
/** One atomic signing request. Repeats the full server validation. */
export async function signMarketPlayerAction(playerId: string, terms: MarketTerms) {
  const r = await call('sign', playerId, terms);
  return r.ok ? { ok: true as const } : r;
}
