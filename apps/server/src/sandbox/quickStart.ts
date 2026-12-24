import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { saveMeta, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { createSaveFromLeague } from '../save/newSave.js';

/**
 * Quick Start sandbox: a throwaway franchise copied from a pre-baked static snapshot.
 *
 * Guardrails (user ruling, 2026-11-18): the snapshot carries `settings.isSandbox = true` inside the file
 * itself, so wherever the file ends up it never writes the executive store, save slots or achievements.
 * It lives outside the saves listing (a `.sandbox/` folder) and is overwritten on every Quick Start.
 */
export const QUICKSTART_TEAM = 'OKC';
export const QUICKSTART_SEED = 20261118;
export const quickStartFixturePath = (leaguePath: string) => join(dirname(leaguePath), 'quickstart-2026-27.sqlite');

export function isSandboxSave(h: SaveHandle): boolean {
  const settings = (h.db.select().from(saveMeta).get()?.settings ?? {}) as Record<string, unknown>;
  return settings.isSandbox === true;
}

/** Bake the static snapshot (slow, ~1 s: run once by `npm run quickstart -w @nba/server` or the desktop build). */
export function buildQuickStartFixture(out: string, league: LeagueFile, startDate?: string) {
  const h = createSaveFromLeague(':memory:', league, { name: 'quick-start', saveSeed: QUICKSTART_SEED, userTeamId: QUICKSTART_TEAM, ...(startDate ? { startDate } : {}) });
  try {
    const settings = (h.db.select().from(saveMeta).get()?.settings ?? {}) as Record<string, unknown>;
    h.db.update(saveMeta).set({ settings: { ...settings, isSandbox: true, franchise: { displayName: 'Quick Start', playtimeMs: 0, lastPlayedAt: null } } }).run();
    mkdirSync(dirname(out), { recursive: true });
    rmSync(out, { force: true });
    h.sqlite.prepare('VACUUM INTO ?').run(out);
  } finally { h.close(); }
}

/** Copy the snapshot into the sandbox folder, replacing any previous sandbox. Pure file copy: well under 100 ms. */
export function materializeSandbox(fixture: string, sandboxDir: string): string {
  if (!existsSync(fixture)) throw new Error('Quick Start snapshot is missing.');
  mkdirSync(sandboxDir, { recursive: true });
  const path = join(sandboxDir, 'quick-start.sqlite');
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(fixture, path);
  return path;
}
