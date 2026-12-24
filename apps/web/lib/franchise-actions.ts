'use server';

import type { GameSettings, RestorePoint, SaveSummary } from '@nba/server';
import { refresh } from 'next/cache';

/** Save-manager mutations (title screen, New Franchise, Load, pause menu, settings). */

const base = () => (process.env.NBA_API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(method: string, path: string, body?: unknown): Promise<Result<T>> {
  try {
    const res = await fetch(`${base()}/api${path}`, {
      method, cache: 'no-store',
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => null) as { message?: string } | null;
    if (!res.ok) return { ok: false, error: json?.message ?? `The game service answered ${res.status}.` };
    refresh();
    return { ok: true, data: json as T };
  } catch {
    return { ok: false, error: 'The local game service is not reachable.' };
  }
}

export interface NewFranchiseInput { displayName: string; teamId: string; startOption: string; seed?: number; game: Partial<GameSettings> }

export async function createFranchiseAction(input: NewFranchiseInput) { return call<SaveSummary>('POST', '/saves', input); }
export async function loadFranchiseAction(name: string) { return call<SaveSummary>('POST', `/saves/${encodeURIComponent(name)}/load`); }
export async function renameFranchiseAction(name: string, displayName: string) { return call<SaveSummary>('PATCH', `/saves/${encodeURIComponent(name)}`, { displayName }); }
export async function duplicateFranchiseAction(name: string) { return call<SaveSummary>('POST', `/saves/${encodeURIComponent(name)}/duplicate`); }
export async function deleteFranchiseAction(name: string) { return call<{ deleted: string }>('DELETE', `/saves/${encodeURIComponent(name)}`); }
export async function quickStartAction() { return call<SaveSummary>('POST', '/sandbox/quick-start'); }
export async function saveRestorePointAction() { return call<RestorePoint>('POST', '/session/save'); }
export async function listRestorePointsAction(name: string) { return call<RestorePoint[]>('GET', `/saves/${encodeURIComponent(name)}/restore-points`); }
export async function restoreAction(name: string, id: string) {
  return call<SaveSummary>('POST', `/saves/${encodeURIComponent(name)}/restore-points/${encodeURIComponent(id)}/restore`);
}
export async function updateGameSettingsAction(patch: Partial<GameSettings>) { return call<{ game: GameSettings }>('PUT', '/game-settings', patch); }

export interface BackupItemDto {
  id: string;
  saveName: string;
  schemaVersion: number;
  engineVersion: string;
  datasetSha256: string;
  appVersion: string;
  createdAt: string;
  backupSha256: string;
  sizeBytes: number;
  verified: boolean;
  verifyError?: string;
}

// Saves and backups (settings). Export and import move whole files, so they go through the
// `/settings/save-files/...` route handlers instead: server actions cap bodies at 1MB.
export async function createBackupAction(saveName: string) {
  return call<BackupItemDto>('POST', `/saves/${encodeURIComponent(saveName)}/backup`);
}
export async function listBackupsAction(saveName: string) {
  return call<BackupItemDto[]>('GET', `/saves/${encodeURIComponent(saveName)}/backups`);
}
/** Explicit restore; without `backupId` the server picks the newest backup that verifies. */
export async function restoreSaveAction(saveName: string, backupId?: string) {
  return call<SaveSummary>('POST', `/saves/${encodeURIComponent(saveName)}/restore`, backupId ? { backupId } : {});
}
