'use server';
import type { ExecutiveIdentity, ExecutiveProfileDto } from '@nba/server/api';

type Result = { profile: ExecutiveProfileDto; unlocked?: string[]; claimed?: boolean; completed?: boolean } | { error: string };
const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

async function call(method: 'POST' | 'PUT', path: string, body: unknown, wrap: boolean): Promise<Result> {
  try {
    const response = await fetch(`${base()}/api/executive/${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), cache: 'no-store' });
    const value = await response.json(); if (!response.ok) return { error: value.message ?? 'Executive action unavailable.' };
    return wrap ? { profile: value } : value;
  } catch { return { error: 'Executive profile service unavailable. Try again.' }; }
}

export async function executiveAction(kind: 'sync' | 'claim' | 'reset', id?: string): Promise<Result> {
  if (kind === 'claim') return call('POST', `achievements/${encodeURIComponent(id ?? '')}/claim`, {}, false);
  return call('POST', kind, kind === 'reset' ? { confirmation: 'RESET EXECUTIVE PROFILE' } : {}, kind === 'reset');
}
export async function saveIdentityAction(identity: ExecutiveIdentity) { return call('PUT', 'identity', identity, true); }
export async function onboardingSeenAction() { return call('POST', 'onboarding-seen', {}, true); }
export async function completeLessonAction(id: string) { return call('POST', `academy/${encodeURIComponent(id)}/complete`, {}, false); }
