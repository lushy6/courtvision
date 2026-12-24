'use server';
import type { CapPlanInput, CapPlanResultDto } from '@nba/server/api';

export async function calculateCapPlanAction(input: CapPlanInput): Promise<{ data: CapPlanResultDto } | { error: string }> {
  try {
    const base = (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
    const response = await fetch(`${base}/api/offseason/cap-plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), cache: 'no-store' });
    const data = await response.json();
    return response.ok ? { data } : { error: data.message ?? 'The scenario could not be calculated.' };
  } catch { return { error: 'The scenario service is unavailable. Your franchise was not changed.' }; }
}
