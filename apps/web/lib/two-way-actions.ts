'use server';

import type { NegotiatedPreviewDto } from '@nba/server/api';
import { refresh } from 'next/cache';

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
type Fail = { error: string };

async function post<T>(path: string, body: unknown, mutate: boolean): Promise<T | Fail> {
  let response: Response;
  try {
    response = await fetch(`${base()}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), cache: 'no-store' });
  } catch {
    return { error: 'The local game service is not reachable. Nothing was changed.' };
  }
  const json = (await response.json().catch(() => null)) as (T & { message?: string }) | null;
  if (mutate) refresh();
  if (!response.ok || !json) return { error: json?.message ?? `The request failed (API ${response.status}).` };
  return json;
}

export interface NegotiatedTermsInput { mechanism: string; years: number; firstYearSalary: number; raisePct: number }

const safeId = (id: string) => typeof id === 'string' && /^[\w.:-]{1,240}$/.test(id);

/** Unilateral conversion: keeps the original term; one idempotency key per attempt. */
export async function convertUnilateralAction(contractId: string, expectedVersion: string, idempotencyKey: string) {
  if (!safeId(contractId)) return { error: 'Invalid contract.' };
  return post<{ applied: true }>(`/contracts/${encodeURIComponent(contractId)}/two-way-conversion`, { contractId, mode: 'UNILATERAL', expectedVersion, idempotencyKey }, true);
}

/** Read-only preview of negotiated terms. */
export async function previewNegotiatedAction(contractId: string, terms: NegotiatedTermsInput) {
  if (!safeId(contractId)) return { error: 'Invalid contract.' };
  return post<NegotiatedPreviewDto>(`/contracts/${encodeURIComponent(contractId)}/two-way-negotiation-preview`, terms, false);
}

export async function offerNegotiatedAction(contractId: string, terms: NegotiatedTermsInput, expectedVersion: string, idempotencyKey: string) {
  if (!safeId(contractId)) return { error: 'Invalid contract.' };
  return post<{ applied: boolean }>(`/contracts/${encodeURIComponent(contractId)}/two-way-negotiation`, { terms, expectedVersion, idempotencyKey }, true);
}

export async function withdrawNegotiatedAction(offerId: string) {
  if (!safeId(offerId)) return { error: 'Invalid offer.' };
  return post<{ applied: boolean }>(`/two-way-negotiations/${encodeURIComponent(offerId)}/withdraw`, {}, true);
}
