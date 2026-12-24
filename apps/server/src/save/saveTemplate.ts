import { writeFileSync } from 'node:fs';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { createSaveFromLeague, type NewSaveOptions } from './newSave.js';

/**
 * Test support: seed a league save once per (league object, options) and hand out byte-identical private clones.
 *
 * Why. Seeding the real League league issues tens of thousands of native SQLite prepares/runs. In one Vitest worker
 * process each seeded save left every later SQLite call measurably slower (measured 2026-11-14: createSave grew
 * 1.2 s -> 3.8 s over 20 saves; the 78-test QO file's per-test time grew 1.4 s -> 15-30 s, so whichever tests
 * crossed the 15 s limit "timed out"). Schema-only opens and raw inserts did not drift; only repeated seeding did.
 * Cloning a serialized image avoids the repeated seeding without changing what any test observes.
 *
 * Exactness. A clone is the `serialize()` image of a save produced by the real `createSaveFromLeague`, reopened
 * through `openSaveDb` (same pragmas and migrations). Each call returns an independent save. The league object
 * must not be mutated after its first use here (it is keyed by identity, like the parsed league the tests share).
 */
const templates = new WeakMap<LeagueFile, Map<string, Buffer>>();

function templateFor(league: LeagueFile, opts: NewSaveOptions): Buffer {
  const key = JSON.stringify([opts.name, opts.saveSeed, opts.startDate ?? null, opts.userTeamId ?? null]);
  let byOpts = templates.get(league);
  if (!byOpts) templates.set(league, byOpts = new Map());
  let bytes = byOpts.get(key);
  if (!bytes) {
    const seeded = createSaveFromLeague(':memory:', league, opts);
    try { bytes = seeded.sqlite.serialize(); } finally { seeded.close(); }
    byOpts.set(key, bytes);
  }
  return bytes;
}

/** Drop-in for `createSaveFromLeague` in tests. A file path must not exist yet; it becomes an ordinary WAL save. */
export function createSaveFromLeagueTemplate(path: string, league: LeagueFile, opts: NewSaveOptions): SaveHandle {
  const bytes = templateFor(league, opts);
  if (path === ':memory:') return openSaveDb(bytes);
  try {
    writeFileSync(path, bytes, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Save file already exists: ${path}`);
    throw error;
  }
  return openSaveDb(path);
}
