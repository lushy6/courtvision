import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ImportedPlayer } from './build/league.js';
import { deriveRatings } from './ratings/derive.js';
import { applyNba2kRatings, normalizeNba2kName, readNba2kFile } from './ratings/sources/nba2kFile.js';
import { expandPositions } from './parse/roster.js';
import { parseStatsTable, type StatLine } from './parse/stats.js';
import { makeFetcher, REPO_ROOT, urls } from './sources.js';

/**
 * Additive import of unsigned veterans (user approval 2026-11-20). Does not rebuild or re-fetch the league: it appends
 * players to the shipped league file and leaves every existing player, contract and rating untouched.
 *
 * A candidate needs ALL of: League 2K27 lists it as "Free Agency"; it is absent from the league file (so on no 2026-27 roster
 * or contract); it appears in the 2025-26 BBRef per-game table by an unambiguous name; and its BBRef player page gives
 * birth date, height, weight and the seasons played. Anything missing is reported as unavailable, never defaulted.
 *
 * Usage: npx tsx src/unsignedCli.ts --ratings-2k-json <local path> --ratings-2k-sha256 <hex> [--offline]
 * The 2K dump is local-only and is never committed.
 */
const flag = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined; };
const nba2kPath = flag('--ratings-2k-json'), nba2kSha = flag('--ratings-2k-sha256');
if (!nba2kPath || !nba2kSha) throw new Error('--ratings-2k-json and --ratings-2k-sha256 are required');
const LEAGUE_PATH = resolve(REPO_ROOT, 'data/league-2026-27.json');
const league = JSON.parse(readFileSync(LEAGUE_PATH, 'utf8'));
if (league.meta.unsignedImport) throw new Error('league file already has an unsigned-player import; refusing to run twice');
const SEASON: number = league.meta.season; // 2026 = 2026-27
const f = makeFetcher(process.argv.includes('--offline'));
const source = readNba2kFile(nba2kPath, nba2kSha);

const inLeague = new Set((league.players as ImportedPlayer[]).map((p) => normalizeNba2kName(p.name)));
const fa2k = source.dump.players.filter((p) => p.team === 'Free Agency');
const notInLeague = fa2k.filter((p) => !inLeague.has(normalizeNba2kName(p.name)));

// 2025-26 BBRef tables for the candidates (same three seasons and tables the league import uses).
const tables = new Map<number, Record<'perGame' | 'totals' | 'advanced' | 'shooting' | 'pbp', Map<string, StatLine>>>();
for (const statSeason of [SEASON - 2, SEASON - 1, SEASON]) {
  const end = statSeason + 1;
  tables.set(statSeason, {
    perGame: parseStatsTable(await f.get(urls.leagueTable(end, 'per_game'))),
    totals: parseStatsTable(await f.get(urls.leagueTable(end, 'totals'))),
    advanced: parseStatsTable(await f.get(urls.leagueTable(end, 'advanced'))),
    shooting: parseStatsTable(await f.get(urls.leagueTable(end, 'shooting'))),
    pbp: parseStatsTable(await f.get(urls.leagueTable(end, 'play-by-play'))),
  });
}
const lastSeason = tables.get(SEASON - 1)!.perGame; // 2025-26 (the last completed season)
const byName = new Map<string, StatLine[]>();
for (const l of lastSeason.values()) byName.set(normalizeNba2kName(l.name), [...(byName.get(normalizeNba2kName(l.name)) ?? []), l]);

const unavailable: { name: string; reason: string }[] = [];
const added: ImportedPlayer[] = [];
for (const c of notInLeague) {
  const hits = byName.get(normalizeNba2kName(c.name)) ?? [];
  if (hits.length !== 1) { unavailable.push({ name: c.name, reason: hits.length ? 'Ambiguous BBRef name match' : 'No 2025-26 BBRef appearance' }); continue; }
  const line = hits[0]!;
  const html = await f.get(`https://www.basketball-reference.com/players/${line.bbrefId[0]}/${line.bbrefId}.html`);
  const birthDate = html.match(/data-birth="(\d{4}-\d{2}-\d{2})"/)?.[1];
  const hw = html.match(/(\d)-(\d{1,2})<\/span>[^<]*<span>(\d+)lb/);
  const years = new Set([...html.matchAll(/data-stat="year_id" csk="(\d{4})"/g)].map((m) => Number(m[1])).filter((y) => y <= SEASON));
  if (!birthDate || !hw || years.size === 0) { unavailable.push({ name: c.name, reason: 'BBRef player page lacks birth date, height/weight or season history' }); continue; }
  const p: ImportedPlayer = {
    id: line.bbrefId, name: line.name, teamId: null, positions: expandPositions(line.pos ?? ''),
    heightIn: Number(hw[1]) * 12 + Number(hw[2]), weightLb: Number(hw[3]), birthDate, yos: years.size,
    stats: {}, quality: {},
  };
  const country = html.match(/class="f-i f-([a-z]{2})"/)?.[1];
  void country; // BBRef shows a flag code, not a name; the import leaves nationality unavailable rather than guessing.
  if (p.positions.length === 0) { unavailable.push({ name: c.name, reason: 'No position label in the BBRef table' }); continue; }
  for (const [statSeason, t] of tables) {
    const pg = t.perGame.get(p.id), tot = t.totals.get(p.id), adv = t.advanced.get(p.id);
    if (!pg && !tot && !adv) continue;
    p.stats[statSeason] = {
      ...(pg ? { perGame: pg.stats } : {}), ...(tot ? { totals: tot.stats } : {}), ...(adv ? { advanced: adv.stats } : {}),
      ...(t.shooting.get(p.id) ? { shooting: t.shooting.get(p.id)!.stats } : {}), ...(t.pbp.get(p.id) ? { pbp: t.pbp.get(p.id)!.stats } : {}),
    };
  }
  const [y, m, d] = birthDate.split('-').map(Number) as [number, number, number];
  const asOf = new Date(league.meta.asOf);
  p.age = asOf.getUTCFullYear() - y - (asOf.getUTCMonth() + 1 < m || (asOf.getUTCMonth() + 1 === m && asOf.getUTCDate() < d) ? 1 : 0);
  added.push(p);
}

// Ratings v1 over the whole league (league-relative scale), keeping only the new players' output; then the existing 2K mapping.
const everyone = [...(league.players as ImportedPlayer[]), ...added];
const currentTotals = tables.get(SEASON)!.totals;
const teamGames: Record<number, number> = {};
for (const s of tables.keys()) teamGames[s] = 82;
teamGames[SEASON] = Math.max(1, ...[...currentTotals.values()].map((l) => l.stats.games ?? 0));
const inputs = everyone.map((p) => ({ id: p.id, yos: p.yos, seasons: p.stats, ...(p.age !== undefined ? { age: p.age } : {}),
  ...(p.heightIn !== undefined ? { heightIn: p.heightIn } : {}), ...(p.weightLb !== undefined ? { weightLb: p.weightLb } : {}) }));
const ratings = deriveRatings(inputs, { currentSeason: SEASON, teamGamesBySeason: teamGames });
const ratingsById = new Map(ratings.map((r) => [r.id, r]));
for (const p of added) {
  const r = ratingsById.get(p.id)!;
  p.attributes = r.attributes; p.tendencies = r.tendencies; p.ratingSampleMinutes = r.sampleMinutes; p.ratingSource = r.ratingSource;
}
const validation = applyNba2kRatings({ source, league: added, baseRatings: ratings, includeFreeAgency: true });

league.players.push(...added);
league.meta.unsignedImport = {
  version: 1, importedOn: new Date().toISOString().slice(0, 10), basis: '2K27 "Free Agency" label, absent from 2026-27 rosters and contracts, 2025-26 BBRef appearance',
  nba2k27: { sourceSha256: validation.sourceSha256, retrievedAt: validation.sourceRetrievedAt, reportedTotal: validation.sourceReportedTotal },
  counts: { candidates2k: fa2k.length, alreadyInLeague: fa2k.length - notInLeague.length, imported: added.length, unavailable: unavailable.length,
    ratedBy2k: added.filter((p) => p.ratingsProvider === 'NBA_2K27').length },
  unavailable,
};
writeFileSync(LEAGUE_PATH, JSON.stringify(league, null, 1) + '\n');
console.log(JSON.stringify(league.meta.unsignedImport.counts), unavailable.map((u) => `${u.name}: ${u.reason}`).join('; '));
