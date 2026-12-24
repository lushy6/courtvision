'use server';
import { refresh } from 'next/cache';
import type { OwnerOfficeDto } from '@nba/server/api';

export async function ownerAction(action: string, body: Record<string, unknown>): Promise<{ data?: OwnerOfficeDto; error?: string }> {
  if (!['commit', 'relief', 'sandbox'].includes(action)) return { error: 'Unknown ownership action.' };
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const res = await fetch(`${base}/api/owner-office/${action}`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) return { error: data.message ?? 'The ownership action could not be completed.' };
    refresh(); return { data };
  } catch { return { error: 'The local game service is unavailable. Your commitment has not been confirmed.' }; }
}
