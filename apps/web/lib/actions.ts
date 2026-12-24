'use server';

import type { AdvanceResultDto, AllStarViewDto } from '@nba/server/api';
import { refresh } from 'next/cache';

const MODES = ['day', 'week', 'next-game', 'month', 'next-event', 'date'] as const;
export type AdvanceMode = (typeof MODES)[number];

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

/** Advance the franchise calendar, then re-render the current route with the new state. */
export async function advanceAction(mode: AdvanceMode, until?: string): Promise<AdvanceResultDto | { error: string }> {
  if (!MODES.includes(mode)) return { error: 'Unknown advance mode.' };
  if (mode === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(until ?? '')) return { error: 'Choose a calendar date to simulate to.' };
  const response = await fetch(`${base()}/api/advance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(mode === 'date' ? { mode, until } : { mode }),
    cache: 'no-store',
  });
  if (!response.ok) return { error: `The simulation could not advance (API ${response.status}).` };
  const result = (await response.json()) as AdvanceResultDto;
  refresh();
  return result;
}

export async function markReadAction(id: string): Promise<void> {
  await fetch(`${base()}/api/inbox/${encodeURIComponent(id)}/read`, { method: 'POST', cache: 'no-store' });
  refresh();
}

export async function dismissDeadlineReminderAction(id: string): Promise<{ error?: string }> {
  try {
    const response = await fetch(`${base()}/api/inbox/${encodeURIComponent(id)}/dismiss-deadline`, { method: 'POST', cache: 'no-store' });
    if (!response.ok) return { error: 'The deadline could not be dismissed. Reload Inbox and try again.' };
    refresh();
    return {};
  } catch { return { error: 'The deadline service is unavailable. Continue remains blocked.' }; }
}

/** Mark every inbox message read in one call. */
export async function markAllReadAction(): Promise<void> {
  await fetch(`${base()}/api/inbox/read-all`, { method: 'POST', cache: 'no-store' });
  refresh();
}

/** Full GM control: apply the head coach's pending weekly suggestion to your saved tactics. */
export async function applyCoachSuggestionAction(teamId: string): Promise<{ error: string } | { ok: true }> {
  const response = await fetch(`${base()}/api/teams/${encodeURIComponent(teamId)}/game-plan/apply-suggestion`, { method: 'POST', cache: 'no-store' });
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    return { error: msg ?? `The suggestion could not be applied (API ${response.status}).` };
  }
  refresh();
  return { ok: true };
}

/** Save the head coach's game plan (tactics and/or rotation; rotation null = back to the staff). */
export async function saveGamePlanAction(teamId: string, body: { tactics?: unknown; rotation?: unknown }): Promise<{ error: string } | { ok: true }> {
  const response = await fetch(`${base()}/api/teams/${encodeURIComponent(teamId)}/game-plan`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    return { error: msg ?? `The game plan could not be saved (API ${response.status}).` };
  }
  refresh();
  return { ok: true };
}

async function teamWrite(teamId: string, path: string, method: 'PUT' | 'POST', body: unknown, fallback: string): Promise<{ error: string } | { ok: true }> {
  const response = await fetch(`${base()}/api/teams/${encodeURIComponent(teamId)}/${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  });
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    return { error: msg ?? `${fallback} (API ${response.status}).` };
  }
  refresh();
  return { ok: true };
}

/** Practice load, camp picks and mentor pairs (null = back to the staff default). The server rechecks capacity. */
export async function saveDevelopmentPlanAction(teamId: string, body: { practice?: string; camps?: unknown; mentorships?: unknown }): Promise<{ error: string } | { ok: true }> {
  return teamWrite(teamId, 'development', 'PUT', body, 'The development plan could not be saved');
}

/** Send a player to the Development League affiliate or recall him. */
export async function gLeagueAction(teamId: string, playerId: string, action: 'ASSIGN' | 'RECALL', rehab = false): Promise<{ error: string } | { ok: true }> {
  return teamWrite(teamId, 'g-league', 'POST', { playerId, action, ...(rehab ? { rehab: true } : {}) }, action === 'ASSIGN' ? 'The assignment failed' : 'The recall failed');
}

/** P10-9: assign, change or clear (null) one player's training program. */
export async function trainingAction(teamId: string, playerId: string, program: string | null): Promise<{ error: string } | { ok: true }> {
  return teamWrite(teamId, 'training', 'POST', { playerId, program }, 'The training program could not be saved');
}

async function draftPost<T>(path: string, body: unknown, fallback: string): Promise<T | { error: string }> {
  const response = await fetch(`${base()}/api/draft/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    refresh();
    return { error: msg ?? `${fallback} (API ${response.status}).` };
  }
  const result = (await response.json()) as T;
  refresh();
  return result;
}

/** Make the user's selection for the pick on the clock; the server rechecks everything. */
export async function draftSelectAction(pickId: string, prospectId: string): Promise<{ ok: true } | { error: string }> {
  const result = await draftPost<unknown>('select', { pickId, prospectId }, 'The selection could not be made');
  return 'error' in (result as object) ? (result as { error: string }) : { ok: true };
}

/** Advance one CPU pick, to the user's turn, or to the end of the round. */
export async function draftSimulateAction(mode: 'next-pick' | 'to-user' | 'round'): Promise<{ made: number; stoppedReason: string; reason: string | null; selections: { playerName: string }[] } | { error: string }> {
  if (mode === 'next-pick') return draftPost('simulate', { mode: 'to-user', limit: 1 }, 'The next pick could not be simulated');
  if (mode !== 'to-user' && mode !== 'round') return { error: 'Unknown simulation mode.' };
  return draftPost('simulate', { mode }, 'The draft could not be simulated');
}

/** Sign held draft rights; all terms, roster limits and cap rules are validated by the server. */
export async function draftSignRookieAction(playerId: string, choice?: { mechanism: 'SECOND_ROUND_EXCEPTION'; years: 3 | 4 } | { mechanism: 'TWO_WAY_SLOT' }): Promise<{ ok: true } | { error: string }> {
  const result = await draftPost<unknown>('rights/sign', { playerId, ...choice }, 'The rookie contract could not be signed');
  return 'error' in (result as object) ? (result as { error: string }) : { ok: true };
}

/** Keep one of the user's first-round picks unsigned while holding his rights. */
export async function draftRetainRightsAction(playerId: string): Promise<{ ok: true } | { error: string }> {
  const result = await draftPost<unknown>('rights/retain', { playerId }, 'The rights could not be retained');
  return 'error' in (result as object) ? (result as { error: string }) : { ok: true };
}

/** Permanently surrender exclusive draft rights and the associated cap hold. */
export async function draftRenounceRightsAction(playerId: string): Promise<{ ok: true } | { error: string }> {
  const result = await draftPost<unknown>('rights/renounce', { playerId }, 'The draft rights could not be renounced');
  return 'error' in (result as object) ? (result as { error: string }) : { ok: true };
}

/** P10-4: stash a first-round pick (no-sign election): no cap hold, no signing until next July 1. */
export async function draftStashRightsAction(playerId: string): Promise<{ ok: true } | { error: string }> {
  const result = await draftPost<unknown>('rights/stash', { playerId }, 'The stash election could not be made');
  return 'error' in (result as object) ? (result as { error: string }) : { ok: true };
}

/** Let CPU front offices sign or explicitly retain their first-round picks. */
export async function draftCpuRookiesAction(): Promise<{ signed: unknown[]; retained: unknown[] } | { error: string }> {
  return draftPost('rights/cpu', {}, 'CPU rookie contracts could not be processed');
}

async function scoutingPost(path: string, body: unknown, fallback: string): Promise<{ ok: true } | { error: string }> {
  const response = await fetch(`${base()}/api/scouting/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
  });
  refresh();
  if (!response.ok) {
    const msg = ((await response.json().catch(() => null)) as { message?: string } | null)?.message;
    return { error: msg ?? `${fallback} (API ${response.status}).` };
  }
  return { ok: true };
}

/** P10-3: spend one of the user's private medical exams on a prospect. */
export async function medicalExamAction(prospectId: string): Promise<{ ok: true } | { error: string }> {
  return scoutingPost('medical', { prospectId }, 'The medical exam could not be done');
}

/** Run one scouting day for every team (creates departments the first time). */
export async function scoutingPassAction(): Promise<{ ok: true } | { error: string }> {
  return scoutingPost('pass', {}, 'The scouting day could not run');
}

/** Send one of the user's scouts to a prospect, a region or the combine. */
export async function scoutingAssignAction(scoutId: string, targetType: 'PROSPECT' | 'REGION' | 'EVENT', targetId: string): Promise<{ ok: true } | { error: string }> {
  return scoutingPost('assign', { scoutId, targetType, targetId }, 'The assignment could not be made');
}

export async function scoutingCancelAction(assignmentId: string): Promise<{ ok: true } | { error: string }> {
  return scoutingPost('cancel', { assignmentId }, 'The assignment could not be cancelled');
}

export async function scoutingBoardAction(input: import('@nba/server/api').SaveBoardInput): Promise<{ ok: true } | { error: string }> {
  return scoutingPost('board', input, 'Your board ranking could not be saved');
}

/** Submit only the user's reviewed awards; the server rechecks authority and expected state. */
export async function applyPickRulingAction(input: import('@nba/server/api').UserPickRulingInput): Promise<{ ok: true } | { error: string }> {
  const response = await fetch(`${base()}/api/pick-rulings`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { message?: string } | null;
    return { error: result?.message ?? `The ruling could not be submitted (API ${response.status}). Reload the evidence before retrying.` };
  }
  refresh();
  return { ok: true };
}

/** All-Star 3B: play the season's seeded showcase now (same game the calendar would play on game day). */
export async function simAllStarGameAction(): Promise<{ ok: true } | { error: string }> {
  const response = await fetch(`${base()}/api/all-star/sim`, { method: 'POST', cache: 'no-store' });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    return { error: body?.message ?? `The All-Star Game could not be played (API ${response.status}).` };
  }
  refresh();
  return { ok: true };
}

export async function simAllStarWeekendAction(event: keyof AllStarViewDto['weekend']['results'] | 'weekend'): Promise<{ ok: true } | { error: string }> {
  const response = await fetch(`${base()}/api/all-star/${encodeURIComponent(event)}/sim`, { method: 'POST', cache: 'no-store' });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    return { error: body?.message ?? `The event could not be played (API ${response.status}).` };
  }
  refresh();
  return { ok: true };
}
