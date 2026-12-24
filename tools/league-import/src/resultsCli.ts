import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { addDays, isValidIsoDate } from '@nba/core';
import { buildResultsFile, resultHash, type RealResult, type ResultsFile } from './results.js';
import { parseNbaBoxScore, parseNbaResults } from './nbaResults.js';
import { SCHEDULE_MONTHS, scheduleUrl } from './schedule.js';
import { REPO_ROOT } from './sources.js';
import { CachedFetcher } from './fetch.js';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const season = Number(flag('--season') ?? 2026);
const through = flag('--through') ?? new Date().toLocaleDateString('en-CA');
const out = flag('--out') ?? join(REPO_ROOT, 'data', `results-${season}-${String(season + 1).slice(2)}.json`);
const provider = flag('--source') ?? 'basketball-reference';
if (!['basketball-reference', 'nba.com'].includes(provider) || !Number.isInteger(season) || !isValidIsoDate(through)) throw new Error('Invalid results source, season or date');

const file = provider === 'nba.com' ? await buildNbaFile() : await buildBbrefFile();
if (!file.games.length) throw new Error('No completed League games found; existing result snapshot left unchanged');
await mkdir(dirname(out), { recursive: true });
const staged = `${out}.${process.pid}.tmp`;
await writeFile(staged, `${JSON.stringify(file, null, 1)}\n`, { flag: 'wx' });
await rename(staged, out);
const boxes = file.games.filter(game => game.boxScore).length;
console.log(`Imported ${file.games.length} final scores and ${boxes} player box scores through ${through}; ${file.games.filter(game => game.date === through).length} finals on the cutoff date.`);

async function buildBbrefFile() {
// Snapshot-specific cache: refreshing current results must not reuse the old schedule page cache.
  const fetcher = new CachedFetcher({ cacheDir: join(REPO_ROOT, 'data/raw/results', through), offline: args.includes('--offline'), log: console.error });
  const pages = [];
  for (let i = 0; i < SCHEDULE_MONTHS.length; i++) {
    const year = i < 3 ? season : season + 1;
    const month = i < 3 ? i + 10 : i - 2;
    if (`${year}-${String(month).padStart(2, '0')}-01` > through) continue;
    const url = scheduleUrl(season + 1, SCHEDULE_MONTHS[i]!);
    pages.push({ url, html: await fetcher.get(url) });
  }
  return buildResultsFile(season, through, pages, new Date().toISOString());
}

async function buildNbaFile(): Promise<ResultsFile> {
  const start = `${season}-10-01`;
  if (!isValidIsoDate(start) || !isValidIsoDate(through) || through < start || through > `${season + 1}-06-30`) throw new Error('League results cutoff is outside the season');
  const offline = args.includes('--offline');
  const pages = new CachedFetcher({ cacheDir: join(REPO_ROOT, 'data/raw/results/nba-scoreboards', through), offline, minIntervalMs: 150 });
  const boxes = new CachedFetcher({ cacheDir: join(REPO_ROOT, 'data/raw/results/nba-final-boxes'), offline, minIntervalMs: 150 });
  const urls: string[] = [];
  const games: RealResult[] = [];
  const dates: string[] = [];
  for (let date = start; date <= through; date = addDays(date, 1)) dates.push(date);
  for (let i = 0; i < dates.length; i += 4) {
    const batch = await Promise.all(dates.slice(i, i + 4).map(async date => {
      const url = `https://www.nba.com/games?date=${date}`;
      // Refresh the cutoff day's live scoreboard on every online run. Older pages are reusable.
      const html = await getNbaPage(pages, url, date === through, offline);
      return { url, results: parseNbaResults(html, date, season) };
    }));
    for (const page of batch) { urls.push(page.url); games.push(...page.results); }
  }
  if (new Set(games.map(game => game.boxScoreUrl)).size !== games.length) throw new Error('Duplicate League game in scoreboard data');
  games.sort((a, b) => a.date.localeCompare(b.date) || a.homeTeamId.localeCompare(b.homeTeamId));
  if (args.includes('--boxes')) {
    let unavailable = 0;
    for (let i = 0; i < games.length; i += 4) {
      await Promise.all(games.slice(i, i + 4).map(async game => {
        try {
          game.boxScore = parseNbaBoxScore(await getNbaPage(boxes, game.boxScoreUrl, false, offline), game);
        } catch (error) {
          unavailable++;
          if (unavailable <= 8) console.warn(`${game.boxScoreUrl}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }));
    }
    if (unavailable) console.warn(`Retained the published score without player rows for ${unavailable} games.`);
  }
  return { version: 1, season, through, source: { provider: 'nba.com', urls, retrievedAt: new Date().toISOString() }, gamesSha256: resultHash(games), games };
}

async function getNbaPage(fetcher: CachedFetcher, url: string, refresh: boolean, offline: boolean): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try { return await fetcher.get(url, refresh); }
    catch (error) {
      if (offline || attempt === 3 || !(error instanceof Error) || !/HTTP (408|429|5\d\d)|fetch failed|timeout/i.test(error.message)) throw error;
      await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
}
