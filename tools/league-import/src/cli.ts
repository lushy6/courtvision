import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { LEAGUE_FINANCIALS_2026 } from '@nba/cba';
import { buildLeague, type LeagueSources } from './build/league.js';
import { parseContractsPage, type BbrefContractRow } from './parse/contracts.js';
import { applyDraftAndRookieExtensions } from './rookieExtensions.js';
import { parseInjuries, parseRoster } from './parse/roster.js';
import { parseHistoricalTeamStats, parseStatsTable } from './parse/stats.js';
import { loadPicks } from './picks.js';
import { BSL_HEADER } from './ratings/sources/boxscorelab.js';
import { readCsv } from './ratings/sources/csv.js';
import { loadReviewMap } from './ratings/reviewMap.js';
import { matchNba2kPlayers, readNba2kAliases, readNba2kFile } from './ratings/sources/nba2kFile.js';
import { makeFetcher, REPO_ROOT, urls } from './sources.js';
import { TEAMS } from './teams.js';

/**
 * Usage: npm run import -w @nba/league-import -- [--offline] [--as-of YYYY-MM-DD]
 *          [--ratings-csv <path> --ratings-csv-sha256 <hex>] [--baseline-season YYYY-YY]
 *          [--ratings-2k-json <local-path> --ratings-2k-sha256 <hex>]
 *          [--ratings-2k-aliases <local-path> --ratings-2k-aliases-sha256 <hex>]
 *          [--out <candidate-path>]
 *          [--ratings-data-through "<Month D, YYYY>"] [--ratings-build <id>]
 *
 * Fetches (or reads cached) BBRef pages and writes data/league-2026-27.json. Supplying the two
 * ratings flags additionally derives 14 of the 32 attributes from a checksummed BoxScore Lab season
 * CSV; omitting them leaves the importer behaving exactly as before.
 */
const args = process.argv.slice(2);
const offline = args.includes('--offline');
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const asOf = flag('--as-of') ?? '2026-11-01';
const SEASON = 2026;

// Both ratings flags or neither. The path is NEVER defaulted: an import that silently picked up a
// stale CSV from a conventional location would be the one failure mode no checksum can catch.
const ratingsCsv = flag('--ratings-csv');
const ratingsCsvSha256 = flag('--ratings-csv-sha256');
if ((ratingsCsv === undefined) !== (ratingsCsvSha256 === undefined)) {
  throw new Error('--ratings-csv and --ratings-csv-sha256 must be supplied together');
}
// The baseline must be a COMPLETED season (spec §4), so it defaults to the one before the in-progress
// season rather than to the season being imported.
const baselineSeason = flag('--baseline-season') ?? `${SEASON - 1}-${String(SEASON).slice(2)}`;
const dataThrough = flag('--ratings-data-through');
const buildId = flag('--ratings-build');
const nba2kPath = flag('--ratings-2k-json');
const nba2kSha256 = flag('--ratings-2k-sha256');
if ((nba2kPath === undefined) !== (nba2kSha256 === undefined)) {
  throw new Error('--ratings-2k-json and --ratings-2k-sha256 must be supplied together');
}
const nba2kAliasesPath = flag('--ratings-2k-aliases');
const nba2kAliasesSha256 = flag('--ratings-2k-aliases-sha256');
if ((nba2kAliasesPath === undefined) !== (nba2kAliasesSha256 === undefined)) {
  throw new Error('--ratings-2k-aliases and --ratings-2k-aliases-sha256 must be supplied together');
}
if (nba2kAliasesPath !== undefined && nba2kPath === undefined) {
  throw new Error('--ratings-2k-aliases requires --ratings-2k-json');
}
if (nba2kPath !== undefined && ratingsCsv !== undefined) {
  throw new Error('League 2K27 and BoxScore Lab rating inputs are mutually exclusive');
}
const nba2kSource = nba2kPath && nba2kSha256 ? readNba2kFile(resolve(REPO_ROOT, nba2kPath), nba2kSha256) : undefined;
const nba2kAliases = nba2kAliasesPath && nba2kAliasesSha256
  ? readNba2kAliases(resolve(REPO_ROOT, nba2kAliasesPath), nba2kAliasesSha256)
  : undefined;

const f = makeFetcher(offline);
const sourceUrls: string[] = [];
const get = async (url: string) => {
  sourceUrls.push(url);
  return f.get(url);
};

const src: LeagueSources = {
  season: SEASON,
  asOf,
  lf: LEAGUE_FINANCIALS_2026,
  contracts: new Map(),
  rosters: new Map(),
  injuries: new Map(),
  stats: new Map(),
  sourceUrls,
  picks: loadPicks(),
  ...(nba2kSource ? { nba2k27: { source: nba2kSource, ...(nba2kAliases ? { aliases: nba2kAliases } : {}) } } : {}),
};

for (const t of TEAMS) {
  src.contracts.set(t.id, parseContractsPage(await get(urls.contracts(t.bbref))));
  const teamPage = await get(urls.teamSeason(t.bbref, SEASON + 1));
  src.rosters.set(t.id, parseRoster(teamPage));
  src.injuries.set(t.id, parseInjuries(teamPage));
}
// BBRef labels seasons by end year: 2027 = 2026-27 (in progress); ratings use the last 3 seasons.
for (const statSeason of [SEASON - 2, SEASON - 1, SEASON]) {
  const end = statSeason + 1;
  src.stats.set(statSeason, {
    perGame: parseStatsTable(await get(urls.leagueTable(end, 'per_game'))),
    totals: parseStatsTable(await get(urls.leagueTable(end, 'totals'))),
    advanced: parseStatsTable(await get(urls.leagueTable(end, 'advanced'))),
    shooting: parseStatsTable(await get(urls.leagueTable(end, 'shooting'))),
    pbp: parseStatsTable(await get(urls.leagueTable(end, 'play-by-play'))),
  });
}

if (ratingsCsv !== undefined && ratingsCsvSha256 !== undefined) {
  // Checksum, then header, then rows — readCsv aborts before parsing on a hash mismatch.
  const csv = await readCsv({ path: ratingsCsv, expectedSha256: ratingsCsvSha256, expectedHeader: BSL_HEADER });
  src.ratings = {
    csv,
    baselineSeason,
    reviewMap: loadReviewMap(),
    ...(dataThrough !== undefined || buildId !== undefined
      ? { attribution: { ...(dataThrough !== undefined ? { dataThrough } : {}), ...(buildId !== undefined ? { build: buildId } : {}) } }
      : {}),
  };
  console.log(`Ratings v2: ${csv.identity.rowCount} CSV rows, baseline ${baselineSeason}, sha256 ${csv.identity.computedSha256.slice(0, 12)}…`);
  sourceUrls.push('https://www.boxscorelab.com/downloads/');
}
if (nba2kSource) {
  sourceUrls.push(nba2kSource.dump.source.endpoint);
  if (nba2kSource.dump.source.overallOverlay) sourceUrls.push(nba2kSource.dump.source.overallOverlay.url);
}

const league = buildLeague(src);
// This extra completed season feeds display history only. Add it after ratings are built.
async function historicalPage(url: string) {
  try { return await f.get(url); }
  catch (error) { console.warn(`Historical source unavailable: ${String(error)}`); return undefined; }
}
const historicalTotalsUrl = urls.leagueTable(SEASON - 2, 'totals');
const totalsPage = await historicalPage(historicalTotalsUrl);
if (totalsPage) {
  const historicalTotals = parseStatsTable(totalsPage);
  for (const player of league.players) {
    const row = historicalTotals.get(player.id);
    if (row) player.stats[SEASON - 3] = { totals: row.stats };
  }
  league.meta.sources.push(historicalTotalsUrl);
}
const historicalTeamStats: NonNullable<typeof league.historicalTeamStats> = [];
for (const season of [SEASON - 1, SEASON - 2, SEASON - 3]) {
  const source = urls.leagueSeason(season + 1);
  const page = await historicalPage(source);
  if (!page) continue;
  const rows = parseHistoricalTeamStats(page);
  if (new Set(rows.map(row => row.teamId)).size !== league.teams.length || rows.length !== league.teams.length) {
    console.warn(`Historical team standings incomplete: ${source}`);
    continue;
  }
  historicalTeamStats.push({ season, source, rows });
  league.meta.sources.push(source);
}
if (historicalTeamStats.length) league.historicalTeamStats = historicalTeamStats;
// P10-6: sourced draft evidence + rookie scale extension classification (same step as auditRookieExtensions.ts).
const contractRows = new Map<string, BbrefContractRow>();
for (const [teamId, page] of src.contracts) for (const r of page.rows) contractRows.set(`${teamId}:${r.bbrefId}`, r);
const p106 = await applyDraftAndRookieExtensions(league, get, contractRows);
console.log(`P10-6: ${p106.drafted} drafted / ${p106.undrafted} undrafted; ${p106.outcomes.filter(o => o.result === 'RECLASSIFIED').length} rookie scale extensions reclassified, ${p106.outcomes.filter(o => o.result === 'UNKNOWN').length} unknown`);
const outDir = join(REPO_ROOT, 'data');
await mkdir(outDir, { recursive: true });
const standardOutput = join(outDir, `league-${SEASON}-${String(SEASON + 1).slice(2)}.json`);
const candidateOutput = join(outDir, `league-${SEASON}-${String(SEASON + 1).slice(2)}-2k27-candidate.json`);
const requestedOutput = flag('--out');
const file = requestedOutput ? resolve(REPO_ROOT, requestedOutput) : nba2kSource ? candidateOutput : standardOutput;
if (nba2kSource && (file === standardOutput || existsSync(file))) {
  throw new Error(`League 2K27 imports write a new candidate and never overwrite an existing dataset: ${file}`);
}
await writeFile(file, JSON.stringify(league, null, 1) + '\n', 'utf8');

const bad = league.validation.filter((v) => !v.within1Pct);
console.log(`Wrote ${file}`);
console.log(`${league.teams.length} teams, ${league.players.length} players, ${league.contracts.length} contracts, ${league.deadMoney.length} dead-money rows, ${league.injuries.length} injuries`);
console.log(`Payroll check: ${league.validation.length - bad.length}/${league.validation.length} teams within 1% of BBRef totals`);
const rv = league.ratingsValidation;
if (rv) {
  console.log(
    `Ratings v2: ${rv.coverage.derived.length} derived, ${rv.coverage.fallback.length} fallback, ${rv.coverage.excluded.length} excluded; ` +
      `match rate ${(rv.matching.matchRate * 100).toFixed(1)}%; buckets G/F/C = ${rv.buckets.sizes.G}/${rv.buckets.sizes.F}/${rv.buckets.sizes.C}` +
      (rv.buckets.collapsed.length > 0 ? ` (collapsed: ${rv.buckets.collapsed.join(', ')})` : ''),
  );
  if (league.meta.ratings) console.log(`Attribution: ${league.meta.ratings.attribution.citation}`);
}
if (league.meta.nba2k27) {
  const v = league.meta.nba2k27;
  console.log(`League 2K27: ${v.matched}/${v.sourceRostered} rostered players matched (${v.exact} exact, ${v.reviewedAlias} reviewed aliases)`);
  console.log(`  unmatched source ${v.unmatchedSource}; ambiguous ${v.ambiguousSource}; league fallback ${v.unmatchedLeaguePlayerIds.length}; team mismatches ${v.teamMismatchCount}`);
  console.log(`  attributes ${v.mappedAttributes.length} mapped, ${v.fallbackAttributes.length} fallback; source overall missing ${v.sourceOverallMissing}`);
  console.log(`  input sha256 ${v.sourceSha256}; adapter ${v.adapterVersion}`);
  const sourceMatches = matchNba2kPlayers({
    source: nba2kSource!.dump.players,
    league: league.players,
    ...(nba2kAliases ? { aliases: nba2kAliases.entries } : {}),
  });
  if (sourceMatches.unmatchedSource.length > 0) {
    console.log(`  source players retaining no league match: ${sourceMatches.unmatchedSource.map((p) => `${p.name} (${p.team ?? 'unknown team'})`).join(', ')}`);
  }
  const sourceById = new Map(league.players.map((p) => [p.id, p]));
  if (v.unmatchedLeaguePlayerIds.length > 0) {
    console.log(`  league players retaining BBRef ratings: ${v.unmatchedLeaguePlayerIds.map((id) => sourceById.get(id)?.name ?? id).join(', ')}`);
  }
}
for (const v of bad) console.log(`  ${v.teamId}: published ${v.published} computed ${v.computed} (${(v.diffPct * 100).toFixed(2)}%)`);
if (bad.length) process.exitCode = 1;
