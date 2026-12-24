import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { compareRuns, runSoak } from '../soak/fiveSeasonSoak.js';
import { reportingSummary } from '../soak/reporting.js';

/**
 * Five-season soak (measurement only). Drives a fresh save through the public host routes.
 *
 *   npx tsx apps/server/src/cli/soak.ts --seed 41 [--seasons 5] [--rerun-seasons 1] [--out result.json] [--work dir]
 *
 * The save is kept under --work (default: <tmp>/nba-soak-<seed>) so a blocked run can be reopened.
 * --rerun-seasons N replays the first N seasons from a fresh save and compares every shared
 * boundary's outcomes hash (0 disables the determinism check).
 */
const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: '41' },
    seasons: { type: 'string', default: '5' },
    'rerun-seasons': { type: 'string', default: '1' },
    out: { type: 'string' },
    work: { type: 'string' },
    'no-trades': { type: 'boolean', default: false },
  },
});
const seed = Number(values.seed);
const seasons = Number(values.seasons);
const rerun = Number(values['rerun-seasons']);
const work = values.work ?? join(tmpdir(), `nba-soak-${seed}`);
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

const main = await runSoak({ seed, seasons, workDir: join(work, 'main'), trades: !values['no-trades'], log });
if (main.diagnostics) for (const line of reportingSummary(main.seasons, main.diagnostics)) log(line);
let determinism = null;
if (main.blocker || main.seasonsCompleted < seasons) {
  const out = values.out ?? join(work, `soak-${seed}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ ...main, determinism: null }, null, 2));
  const failed = main.boundaries.reduce((n, b) => n + b.checks.filter(c => !c.pass).length, 0);
  const total = main.boundaries.reduce((n, b) => n + b.checks.length, 0);
  log(`[seed ${seed}] HALTED ON BLOCKER: ${main.blocker ? `${main.blocker.code} @ ${main.blocker.date}` : 'incomplete'} (${main.seasonsCompleted}/${seasons} seasons); invariant checks ${total - failed}/${total} pass; ${(main.wallMs / 1000).toFixed(0)} s; peak rss ${((main.peakRssBytes ?? 0) / 1e6).toFixed(0)} MB; wrote ${out}`);
  process.exit(1);
}
if (rerun > 0) {
  const replay = await runSoak({ seed, seasons: Math.min(rerun, seasons), workDir: join(work, 'rerun'), trades: !values['no-trades'], log: l => log(`(rerun) ${l}`) });
  determinism = compareRuns(main, replay);
  log(`[seed ${seed}] determinism: ${determinism.matched}/${determinism.compared} boundaries match${determinism.firstMismatch ? `; first mismatch ${determinism.firstMismatch}` : ''}`);
}
const out = values.out ?? join(work, `soak-${seed}.json`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ ...main, determinism }, null, 2));
const failed = main.boundaries.reduce((n, b) => n + b.checks.filter(c => !c.pass).length, 0);
const total = main.boundaries.reduce((n, b) => n + b.checks.length, 0);
log(`[seed ${seed}] ${main.seasonsCompleted}/${seasons} seasons; blocker none; invariant checks ${total - failed}/${total} pass; ${(main.wallMs / 1000).toFixed(0)} s; peak rss ${((main.peakRssBytes ?? 0) / 1e6).toFixed(0)} MB; wrote ${out}`);
