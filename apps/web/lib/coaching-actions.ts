'use server';

import { refresh } from 'next/cache';
import type { CoachingMarketDto } from '@nba/server/api';

export async function upgradeCoachPerkAction(perkId: string, staffId: string, expectedTier: number): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/coaching/perks`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ perkId, staffId, expectedTier }) });
    refresh();
    if (!response.ok) return { ok: false, error: (await response.json()).message ?? 'Could not upgrade this perk. Review the refreshed skill tree.' };
    return { ok: true };
  } catch { return { ok: false, error: 'The upgrade response could not be confirmed. Reload the skill tree before retrying.' }; }
}

export async function saveCoachingControlAction(config: NonNullable<import('@nba/server/api').GamePlanDto['coachBoard']>['config']): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/coaching/delegation`, { method: 'PUT', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(config) });
    if (!response.ok) return { ok: false, error: (await response.json()).message ?? 'Could not save coaching controls.' };
    refresh(); return { ok: true };
  } catch { return { ok: false, error: 'Could not confirm coaching controls. Reload the page before retrying.' }; }
}

export async function hireCoachAction(candidateId: string, stateVersion: string, requestId: string): Promise<{ ok: true; market: CoachingMarketDto } | { ok: false; error: string }> {
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/coaching/hire`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ candidateId, stateVersion, requestId }) });
    const body = await response.json();
    if (!response.ok) { refresh(); return { ok: false, error: body.message ?? 'Could not hire coach. Review the current market.' }; }
    refresh();
    return { ok: true, market: body as CoachingMarketDto };
  } catch { return { ok: false, error: 'The response could not be confirmed. Retry this same hire to check its outcome.' }; }
}
