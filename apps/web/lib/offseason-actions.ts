'use server';

import type { AffordableFaOfferDto, FaOfferPreviewDto, HistoricalOptionInput, OffseasonAdvanceMode, OptionDecisionResponseDto, QualifyingOfferDto } from '@nba/server/api';
import { refresh } from 'next/cache';

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

/** Exercise or decline one of your team options. The server re-validates everything and is the authority. */
export async function decideOptionAction(contractYearId: string, exercise: boolean): Promise<{ ok: true; applied: boolean; exercised: boolean } | { error: string }> {
  if (typeof contractYearId !== 'string' || !contractYearId || typeof exercise !== 'boolean') return { error: 'Invalid decision.' };
  let response: Response;
  try {
    response = await fetch(`${base()}/api/offseason/options/${encodeURIComponent(contractYearId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ exercise }),
      cache: 'no-store',
    });
  } catch {
    return { error: 'The local game service is not reachable. Nothing was changed.' };
  }
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    refresh();
    return { error: msg ?? `The decision could not be saved (API ${response.status}).` };
  }
  const { result } = (await response.json()) as OptionDecisionResponseDto;
  refresh();
  return { ok: true, applied: result.applied, exercised: result.exercised };
}

export type OffseasonActionResult = { ok: true; result: unknown } | { error: string };

/** Shared POST for offseason mutations. The server re-validates everything; this only relays. */
async function post(path: string, body: unknown): Promise<OffseasonActionResult> {
  let response: Response;
  try {
    response = await fetch(`${base()}/api/offseason${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), cache: 'no-store',
    });
  } catch {
    return { error: 'The local game service is not reachable. Nothing was changed.' };
  }
  const json = (await response.json().catch(() => null)) as { message?: string; result?: unknown } | null;
  refresh();
  if (!response.ok) return { error: json?.message ?? `The request failed (API ${response.status}).` };
  return { ok: true, result: json?.result };
}

const safeId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 200;

/** Move the offseason calendar by day, week, or to the next milestone. */
export async function advanceOffseasonAction(mode: OffseasonAdvanceMode, expectedPhase?: string) {
  if (mode !== 'day' && mode !== 'week' && mode !== 'milestone' && mode !== 'phase') return { error: 'Invalid mode.' };
  return post('/advance', { mode, ...(mode === 'phase' ? { expectedPhase } : {}) });
}
export async function qualifyingOfferAction(playerId: string, tender: boolean, expectedOffer: QualifyingOfferDto['offer'] = null) {
  if (!safeId(playerId) || typeof tender !== 'boolean') return { error: 'Invalid decision.' };
  return post(`/qualifying-offers/${encodeURIComponent(playerId)}`, { tender, ...(tender ? { expectedOffer } : {}) });
}
type PromiseInput = { kind: 'ROTATION_MINUTES'; minutes: 15 | 20 | 25 | 30 };
export async function makeOfferAction(input: { playerId: string; mechanism: string; years: number; firstYearSalary: number; raisePct: number; promise?: PromiseInput }) {
  return post('/offers', input);
}
export async function withdrawOfferAction(offerId: string) {
  if (!safeId(offerId)) return { error: 'Invalid offer.' };
  return post(`/offers/${encodeURIComponent(offerId)}/withdraw`, {});
}
/** Offer sheet to another team's restricted free agent: cap room or NT-MLE, two to four seasons, no bonuses. */
export async function makeOfferSheetAction(input: { playerId: string; years: number; firstYearSalary: number; raisePct: number; mechanism?: 'CAP_ROOM' | 'NT_MLE'; salaries?: number[] }) {
  if (!safeId(input?.playerId)) return { error: 'Invalid player.' };
  return post('/offer-sheets', input);
}
export async function withdrawOfferSheetAction(id: string) {
  if (!safeId(id)) return { error: 'Invalid offer sheet.' };
  return post(`/offer-sheets/${encodeURIComponent(id)}/withdraw`, {});
}
/** Match (keep the player) or decline an offer sheet for your restricted free agent. Restates the terms you reviewed. */
export async function decideOfferSheetMatchAction(sheetId: string, match: boolean, expectedSalaries: number[]) {
  if (!safeId(sheetId) || typeof match !== 'boolean' || !Array.isArray(expectedSalaries)) return { error: 'Invalid decision.' };
  return post(`/offer-sheets/${encodeURIComponent(sheetId)}/match`, { match, expectedSalaries });
}
export async function renounceHoldAction(playerId: string) {
  if (!safeId(playerId)) return { error: 'Invalid player.' };
  return post(`/holds/${encodeURIComponent(playerId)}/renounce`, {});
}

export async function startNextSeasonAction(season: number) {
  if (!Number.isInteger(season)) return { error: 'Invalid season.' };
  return post('/rollover', { season });
}

export async function recordHistoricalOptionAction(input: HistoricalOptionInput) {
  return post('/historical-options', input);
}

type OfferCheckInput = { playerId: string; mechanism: string; years: number; firstYearSalary: number; raisePct: number; promise?: PromiseInput };

async function checkOffer<T>(path: 'preview' | 'fit', input: OfferCheckInput): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const response = await fetch(`${base()}/api/offseason/offers/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store' });
    const json = (await response.json().catch(() => null)) as (T & { message?: string }) | null;
    if (response.ok && json) return { ok: true, data: json };
    return { ok: false, error: json?.message ?? `Could not check the offer (API ${response.status}).` };
  } catch {
    return { ok: false, error: 'Could not check the offer. Try again in a moment.' };
  }
}

/** The editor can preview terms and fit them to the current team budget without saving. */
export async function previewOfferAction(input: OfferCheckInput) { return checkOffer<FaOfferPreviewDto>('preview', input); }
export async function fitOfferAction(input: OfferCheckInput) { return checkOffer<AffordableFaOfferDto>('fit', input); }
