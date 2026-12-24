import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildScheduleFile, SCHEDULE_MONTHS, scheduleUrl } from './schedule.js';
import { makeFetcher, REPO_ROOT } from './sources.js';

/**
 * Usage: npm run schedule -w @nba/league-import -- [--offline] [--season 2026] [--out <path>]
 * Writes data/schedule-<season>-<yy>.json (gitignored) from cached or fetched BBRef month pages.
 */
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const season = Number(flag('--season') ?? 2026);
const out = flag('--out') ?? join(REPO_ROOT, 'data', `schedule-${season}-${String(season + 1).slice(2)}.json`);
const f = makeFetcher(args.includes('--offline'));

const pages = [];
for (const m of SCHEDULE_MONTHS) {
  const url = scheduleUrl(season + 1, m);
  pages.push({ url, html: await f.get(url) });
}
const file = buildScheduleFile(season, pages, new Date().toISOString());
await mkdir(dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(file, null, 1)}\n`);
const perTeam = new Map<string, number>();
for (const g of file.games) for (const t of [g.homeTeamId, g.awayTeamId]) perTeam.set(t, (perTeam.get(t) ?? 0) + 1);
console.log(`Wrote ${out}: ${file.games.length} games (${file.games.filter((g) => g.cup).length} League Cup), per-team ${Math.min(...perTeam.values())}–${Math.max(...perTeam.values())}, sha256 ${file.gamesSha256.slice(0, 12)}`);
