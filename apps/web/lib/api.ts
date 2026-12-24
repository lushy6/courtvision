import { notFound, redirect } from 'next/navigation';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Only called by Server Components. DTO imports must remain type-only. */
export async function api<T>(path: string): Promise<T> {
  const base = process.env.NBA_API_URL ?? 'http://127.0.0.1:4000';
  const response = await fetch(`${base.replace(/\/$/, '')}/api${path}`, { cache: 'no-store' });
  if (response.status === 404) notFound();
  // No franchise loaded (fresh launch, or the save was deleted): back to the title screen.
  if (response.status === 409) redirect('/menu');
  if (!response.ok) throw new Error(`League API returned ${response.status} for ${path}`);
  return response.json() as Promise<T>;
}

/** For optional/forward-compatible endpoints: any failure (404 on an older server, offline) → null. */
export async function tryApi<T>(path: string): Promise<T | null> {
  const base = process.env.NBA_API_URL ?? 'http://127.0.0.1:4000';
  try {
    const response = await fetch(`${base.replace(/\/$/, '')}/api${path}`, { cache: 'no-store' });
    return response.ok ? await response.json() as T : null;
  } catch {
    return null;
  }
}

export const teamPath =(id: string) => `/teams/${encodeURIComponent(id.toUpperCase())}`;
export const playerPath = (id: string) => `/players/${encodeURIComponent(id)}`;
export type EntityPageProps = { params: Promise<{ id: string }> };
