'use server';
import { refresh } from 'next/cache';
import type { JerseyOptionsDto } from '@nba/server/api';
export async function changeJerseyAction(playerId: string, number: string): Promise<{ data?: JerseyOptionsDto; error?: string }> {
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/players/${encodeURIComponent(playerId)}/jersey`, { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ number }) });
    const data = await response.json();
    if (!response.ok) return { error: data.error ?? 'The number could not be changed.' };
    refresh(); return { data };
  } catch { return { error: 'The game service could not confirm this change. Please try again.' }; }
}
