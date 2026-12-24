import { join } from 'node:path';
// Not bundle-safe: the desktop backend is an esbuild CJS bundle where import.meta.dirname is empty.
// Only entry points (main.ts, CLIs, tests) may import this module; pass paths down as options.

export const REPO_ROOT = join(import.meta.dirname, '../../..');
export const DEFAULT_LEAGUE = join(REPO_ROOT, 'data/league-2026-27.json');
export const SAVES_DIR = join(REPO_ROOT, 'saves');
/** P11-5 official schedule (gitignored; built by `npm run schedule -w @nba/league-import`). */
export const DEFAULT_SCHEDULE = join(REPO_ROOT, 'data/schedule-2026-27.json');
