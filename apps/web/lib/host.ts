import type { FranchiseInfo, GameSettings, SaveSummary, SetupTeam } from '@nba/server';
import type { BackupItemDto } from './franchise-actions';

/** Reads for the menu screens. Unlike `api()`, these never redirect: the menu works with no save. */
const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

async function get<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${base()}/api${path}`, { cache: 'no-store' });
    return res.ok ? (await res.json()) as T : null;
  } catch {
    return null;
  }
}

export type Session = { loaded: string | null; last: string | null; sandbox?: boolean; quickStart?: boolean };
export type Setup = { teams: SetupTeam[]; startOptions: { id: string; label: string; date: string; simulateFrom?: string }[] };

export const getSession = () => get<Session>('/session');
export const getSaves = () => get<SaveSummary[]>('/saves');
export const getSetup = () => get<Setup>('/setup');
export const getGameSettings = () => get<{ game: GameSettings; franchise: FranchiseInfo }>('/game-settings');
export const getBackups = (saveName: string) => get<BackupItemDto[]>(`/saves/${encodeURIComponent(saveName)}/backups`);

/** Everything the settings page's Saves and backups section starts from. */
export async function getSavesAndBackups() {
  const [session, saves] = await Promise.all([getSession(), getSaves()]);
  const saveName = session?.loaded ?? null;
  const backups = saveName ? await getBackups(saveName) : null;
  const damaged = (saves ?? []).filter((s) => s.errorCode)
    .map(({ name, displayName, error, errorCode, availableBackup }) => ({ name, displayName, error, errorCode, availableBackup }));
  return { saveName, backups: backups ?? [], damaged };
}
