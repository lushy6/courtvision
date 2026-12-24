import { capHit, teamSalary, type Contract, type DeadMoneyEntry, type LeagueFinancials } from '@nba/cba';
import type { DataQuality } from '@nba/schema';
import type { BbrefContractsPage } from '../parse/contracts.js';
import { expandPositions, type BbrefInjury, type BbrefRosterEntry, type BasicPosition } from '../parse/roster.js';
import type { StatLine } from '../parse/stats.js';
import {
  QUALIFIED_MINUTES,
  deriveRatings,
  type AttributeRating,
  type CsvDerivation,
  type PlayerRatings,
  type RatingSource,
  type Tendencies,
} from '../ratings/derive.js';
import type { Pooled, SeasonTables, SignalKey } from '../ratings/signals.js';
import { assignBuckets } from '../ratings/buckets.js';
import { attributeCoverage } from '../ratings/coverage.js';
import { BAND_EXEMPTIONS, checkBands, evaluateAttribute } from '../ratings/evaluate.js';
import { buildManifest, type RatingsManifest } from '../ratings/manifest.js';
import { MIN_MATCH_RATE, matchPlayers, type MatchablePlayer, type ReviewEntry } from '../ratings/match.js';
import { rowSignals } from '../ratings/sources/boxscorelab.js';
import type { CsvFile } from '../ratings/sources/csv.js';
import { applyNba2kRatings, type Nba2kAliasFile, type Nba2kFile, type Nba2kValidation } from '../ratings/sources/nba2kFile.js';
import type { AttributeKey } from '@nba/schema';
import { TEAMS, teamByBbref, type TeamMeta } from '../teams.js';
import { buildContract, type ImportedContract } from './contracts.js';
import type { DraftEvidence } from '../rookieExtensions.js';
import { assertLoadedPickFields, type DraftPickRecord, type LoadedPicks, type UnmodelledPick } from '../picks.js';

/** `data/league-YYYY-YY.json` — the real-league seed consumed by new saves (MASTER_SPEC §9.1). */
export interface LeagueFile {
  meta: {
    /**
     * 2 since ratings v2. Spec §10 default A4: the bump is DOCUMENTATION ONLY — no consumer checks
     * it, and adding a check is a separate change. It marks that `ratingSource` and the two ratings
     * members below may be present, not that a reader must handle them.
     */
    formatVersion: 2;
    season: number;
    /** Date the source pages describe (passed in; never the wall clock). */
    asOf: string;
    sources: string[];
    /** Present only for a ratings-v2 import: what was read, under what licence, cited how. */
    ratings?: Pick<RatingsManifest, 'data' | 'licence' | 'attribution'>;
    /** Present only when an explicit local League 2K27 snapshot was supplied. */
    nba2k27?: Nba2kValidation;
  };
  teams: TeamMeta[];
  players: ImportedPlayer[];
  contracts: ImportedContract[];
  deadMoney: (DeadMoneyEntry & { teamId: string })[];
  injuries: (BbrefInjury & { teamId: string })[];
  validation: PayrollCheck[];
  historicalTeamStats?: { season: number; source: string; rows: import('../parse/stats.js').HistoricalTeamStat[] }[];
  /** Present only for a ratings-v2 import: what moved, what fell back, and how matching went. */
  ratingsValidation?: Pick<RatingsManifest, 'coverage' | 'buckets' | 'matching'>;
  /** Curated encumbered picks (tools/league-import/data); unlisted picks are self-owned and unprotected. */
  picks?: {
    asOf: string;
    records: DraftPickRecord[];
    unmodelled: UnmodelledPick[];
  };
}

export interface ImportedPlayer {
  id: string;
  name: string;
  teamId: string | null;
  positions: BasicPosition[];
  heightIn?: number;
  weightLb?: number;
  birthDate?: string;
  country?: string;
  college?: string;
  jersey?: string;
  yos: number;
  /** Age in whole years at `meta.asOf` (from birth date, else the stat table). */
  age?: number;
  /** Season start year → BBRef tables (per-game, totals, advanced, shooting, play-by-play). */
  stats: Record<number, SeasonTables>;
  /** Ratings v1 (stats-derived, see ratings/derive.ts). */
  attributes?: Record<AttributeKey, AttributeRating>;
  tendencies?: Tendencies;
  ratingSampleMinutes?: number;
  /** Spec §10 default A5: provenance travels with the data, not only with the report. */
  ratingSource?: RatingSource;
  ratingsProvider?: 'NBA_2K27' | 'BBREF_DERIVED';
  nba2k27Match?: 'EXACT' | 'REVIEWED_ALIAS';
  /** Provider OVR copied verbatim; the save derives its persistent engine offset from this seed. */
  sourceOverall?: number;
  quality: Partial<Record<'bio' | 'yos' | 'positions', DataQuality>>;
  /** P10-6: sourced draft facts (BBRef draft pages); absent when not audited. */
  draft?: DraftEvidence;
}

export interface PayrollCheck {
  teamId: string;
  /** BBRef "Team Totals" for the season (salary rows incl. dead money; two-ways excluded). */
  published: number;
  /** `@nba/cba` teamSalary of the imported books, in-season, excluding DERIVED salaries (like for like). */
  computed: number;
  /** Salary the import had to estimate (rows BBRef lists without figures); not part of `published`. */
  derivedSalary: number;
  diffPct: number;
  within1Pct: boolean;
}

export interface StatTables {
  perGame: Map<string, StatLine>;
  totals: Map<string, StatLine>;
  advanced: Map<string, StatLine>;
  shooting?: Map<string, StatLine>;
  pbp?: Map<string, StatLine>;
}

export interface LeagueSources {
  season: number;
  asOf: string;
  lf: LeagueFinancials;
  contracts: Map<string, BbrefContractsPage>;
  rosters: Map<string, BbrefRosterEntry[]>;
  injuries: Map<string, BbrefInjury[]>;
  /** Season start year → table → lines. */
  stats: Map<number, StatTables>;
  sourceUrls: string[];
  picks?: LoadedPicks;
  /**
   * Ratings v2 input. The CLI reads and verifies the CSV (checksum, then header, then rows) before
   * calling in, because `buildLeague` is synchronous and the gate in `readCsv` is async. Absent, the
   * importer behaves exactly as before — which is what keeps this change reversible at the command
   * line (spec §8.3).
   */
  ratings?: {
    csv: CsvFile;
    /** The CSV `season` value to derive from. Must be a COMPLETED season (spec §4). */
    baselineSeason: string;
    reviewMap: readonly ReviewEntry[];
    /** Read off the publisher's download page for the file actually fetched; omit when unknown. */
    attribution?: { dataThrough?: string; build?: string };
  };
  /** Explicit local-only source. Mutually exclusive with the BoxScore Lab CSV option. */
  nba2k27?: { source: Nba2kFile; aliases?: Nba2kAliasFile };
}

/**
 * Below this many baseline-season rows the file is not a league and nothing downstream is meaningful.
 * Checked on the BASELINE SEASON's rows rather than `identity.rowCount`: the published file carries
 * five seasons, so a whole-file count clears 300 even when the baseline season is empty or truncated.
 */
export const MIN_CSV_ROWS = 300;

export function buildLeague(src: LeagueSources): LeagueFile {
  if (src.picks) assertLoadedPickFields(src.picks);
  const { season, lf } = src;
  if (src.ratings && src.nba2k27) throw new Error('Choose either BoxScore Lab CSV ratings or League 2K27 ratings for one import');
  const players = new Map<string, ImportedPlayer>();
  const contracts: ImportedContract[] = [];
  const deadMoney: LeagueFile['deadMoney'] = [];
  const injuries: LeagueFile['injuries'] = [];
  const validation: PayrollCheck[] = [];

  const bio = new Map<string, { entry: BbrefRosterEntry; teamId: string }>();
  for (const [teamId, roster] of src.rosters) for (const e of roster) bio.set(e.bbrefId, { entry: e, teamId });

  for (const team of TEAMS) {
    const page = src.contracts.get(team.id);
    if (!page) continue;
    const teamContracts: Contract[] = [];
    const teamDead: DeadMoneyEntry[] = [];
    let derivedSalary = 0;

    for (const row of page.rows) {
      const b = bio.get(row.bbrefId)?.entry;
      const yos = b?.yearsExperience ?? 0;
      const built = buildContract(row, { teamId: team.id, season, lf, yos });
      if (built.kind === 'DEAD_MONEY') {
        teamDead.push(...built.value);
        deadMoney.push(...built.value.map((d) => ({ ...d, teamId: team.id })));
        continue;
      }
      contracts.push(built.value);
      if (built.value.quality.salary === 'DERIVED') {
        if (built.value.contract.type !== 'TWO_WAY') derivedSalary += capHit(built.value.contract, season);
      } else {
        teamContracts.push(built.value.contract);
      }

      if (!players.has(row.bbrefId)) {
        const p: ImportedPlayer = {
          id: row.bbrefId,
          name: row.name,
          teamId: team.id,
          positions: b?.positions ?? [],
          yos,
          stats: {},
          quality: b ? {} : { bio: 'DERIVED', yos: 'DERIVED', positions: 'DERIVED' },
        };
        if (b?.heightIn !== undefined) p.heightIn = b.heightIn;
        if (b?.weightLb !== undefined) p.weightLb = b.weightLb;
        if (b?.birthDate) p.birthDate = b.birthDate;
        if (b?.country) p.country = b.country;
        if (b?.college) p.college = b.college;
        if (b?.jersey) p.jersey = b.jersey;
        players.set(row.bbrefId, p);
      }
    }

    for (const inj of src.injuries.get(team.id) ?? []) injuries.push({ ...inj, teamId: team.id });

    const published = page.totals[season];
    if (published !== undefined) {
      const computed = teamSalary({ contracts: teamContracts, capHolds: [], deadMoney: teamDead }, season, lf, { offseason: false });
      const diffPct = published === 0 ? 0 : (computed - published) / published;
      validation.push({ teamId: team.id, published, computed, derivedSalary, diffPct, within1Pct: Math.abs(diffPct) <= 0.01 });
    }
  }

  // Stats: attach every season we have for rostered players; positions fall back to the stat-table label.
  for (const [statSeason, tables] of src.stats) {
    for (const p of players.values()) {
      const pg = tables.perGame.get(p.id);
      const tot = tables.totals.get(p.id);
      const adv = tables.advanced.get(p.id);
      if (!pg && !tot && !adv) continue;
      const entry: SeasonTables = {};
      if (pg) entry.perGame = pg.stats;
      if (tot) entry.totals = tot.stats;
      if (adv) entry.advanced = adv.stats;
      const shoot = tables.shooting?.get(p.id);
      if (shoot) entry.shooting = shoot.stats;
      const pbp = tables.pbp?.get(p.id);
      if (pbp) entry.pbp = pbp.stats;
      p.stats[statSeason] = entry;
      const label = (pg ?? tot ?? adv)?.pos;
      if (p.positions.length === 0 && label) p.positions = expandPositions(label);
      if (p.age === undefined && statSeason === season && (pg ?? tot)?.age !== undefined) p.age = (pg ?? tot)!.age!;
    }
  }

  // Ages from birth dates where known.
  for (const p of players.values()) if (p.birthDate) p.age = ageAt(p.birthDate, src.asOf);

  // Ratings v1 over the whole imported league (league-relative scale).
  const current = src.stats.get(season);
  const teamGames: Record<number, number> = {};
  for (const s of src.stats.keys()) teamGames[s] = 82;
  if (current) teamGames[season] = Math.max(1, ...[...current.totals.values()].map((l) => l.stats.games ?? 0));
  const list = [...players.values()];
  const inputs = list.map((p) => {
    const input: Parameters<typeof deriveRatings>[0][number] = { id: p.id, yos: p.yos, seasons: p.stats };
    if (p.age !== undefined) input.age = p.age;
    if (p.heightIn !== undefined) input.heightIn = p.heightIn;
    if (p.weightLb !== undefined) input.weightLb = p.weightLb;
    return input;
  });
  const deriveOpts = { currentSeason: season, teamGamesBySeason: teamGames };

  const built = src.ratings ? buildCsvDerivation(src.ratings, list, src.stats) : undefined;
  // Derived twice when a CSV is supplied: once without it for the before-distribution the §9.2 bands
  // compare against, once with it. Same seed and same inputs, so the two line up by index. The
  // baseline is the SAME RUN's generator output rather than the committed dataset, which isolates the
  // CSV's effect from every other change since that dataset was written.
  const baseline = built ? deriveRatings(inputs, deriveOpts) : undefined;
  const ratings = deriveRatings(inputs, built ? { ...deriveOpts, csv: built.derivation } : deriveOpts);
  ratings.forEach((r, i) => {
    const p = list[i]!;
    p.attributes = r.attributes;
    p.tendencies = r.tendencies;
    p.ratingSampleMinutes = r.sampleMinutes;
    p.ratingSource = r.ratingSource;
  });
  if (built && baseline) gateRatings(built, ratings, baseline);
  const nba2k27 = src.nba2k27
    ? applyNba2kRatings({ source: src.nba2k27.source, ...(src.nba2k27.aliases ? { aliases: src.nba2k27.aliases } : {}), league: list, baseRatings: ratings })
    : undefined;

  return {
    meta: {
      formatVersion: 2,
      season,
      asOf: src.asOf,
      sources: src.sourceUrls,
      ...(built ? { ratings: { data: built.manifest.data, licence: built.manifest.licence, attribution: built.manifest.attribution } } : {}),
      ...(nba2k27 ? { nba2k27 } : {}),
    },
    teams: [...TEAMS],
    players: [...players.values()].sort((a, b) => a.id.localeCompare(b.id)),
    contracts,
    deadMoney,
    injuries,
    validation,
    ...(built
      ? {
          ratingsValidation: {
            coverage: built.manifest.coverage,
            buckets: built.manifest.buckets,
            matching: built.manifest.matching,
          },
        }
      : {}),
    ...(nba2k27 ? { nba2k27Validation: nba2k27 } : {}),
    ...(src.picks ? { picks: { asOf: src.picks.asOf, records: src.picks.records, unmodelled: src.picks.unmodelled } } : {}),
  };
}

export interface BuiltRatings {
  derivation: CsvDerivation;
  manifest: RatingsManifest;
}

/**
 * Exported for direct testing: this function and `gateRatings` hold every fail-closed gate on the
 * ratings path, and an untested gate is worse than no gate because it looks like protection.
 *
 * Layer A through Layer B assembly for the CSV path: read rows into signals, match them to league
 * players, bucket the league, classify coverage, and build the provenance manifest.
 *
 * Everything here is pure bookkeeping over already-verified bytes; `readCsv` did the checksum and
 * header gates before this was called.
 */
export function buildCsvDerivation(
  opts: NonNullable<LeagueSources['ratings']>,
  list: readonly ImportedPlayer[],
  stats: Map<number, StatTables>,
): BuiltRatings {
  const { csv, baselineSeason, reviewMap } = opts;
  const seasonsInFile = [...new Set(csv.rows.map((r) => r.get('season') ?? ''))].sort();
  const rows = csv.rows.filter((r) => (r.get('season') ?? '') === baselineSeason);
  if (rows.length === 0) {
    throw new Error(
      `BoxScore Lab CSV has no rows for baseline season "${baselineSeason}"; seasons present: ${seasonsInFile.join(', ')}`,
    );
  }
  if (rows.length < MIN_CSV_ROWS) {
    throw new Error(`BoxScore Lab CSV has only ${rows.length} rows for ${baselineSeason}; at least ${MIN_CSV_ROWS} required`);
  }

  // Baseline-season minutes from the REPO's own tables, not the CSV: the match rate must be measured
  // over players we independently know were rotation players, or an absent CSV row would also remove
  // that player from the denominator and the rate could never fall.
  const baselineStartYear = Number(baselineSeason.slice(0, 4));
  const baselineTotals = stats.get(baselineStartYear)?.totals;
  const matchable: MatchablePlayer[] = list.map((p) => ({
    id: p.id,
    name: p.name,
    teamId: p.teamId ?? '',
    qualifiedMinutes: baselineTotals?.get(p.id)?.stats.mp ?? 0,
    // Same field assignBuckets ranks on, so the cross-check and the bucket can never disagree about
    // what the roster says (spec §6.2).
    positions: p.positions,
  }));

  const match = matchPlayers({ rows, players: matchable, reviewMap });
  const qualifiedLeague = matchable.filter((p) => p.qualifiedMinutes >= QUALIFIED_MINUTES);
  // match.ts returns 1, not NaN, for an empty qualified set, so the 0.9 floor cannot catch a league
  // where nobody cleared the bar. Assert the cohort EXISTS before trusting the rate.
  if (qualifiedLeague.length === 0) {
    throw new Error(
      `No league player has ${QUALIFIED_MINUTES}+ minutes in ${baselineSeason}; the match rate would report a vacuous 1.0`,
    );
  }
  if (match.matchRate < MIN_MATCH_RATE) {
    throw new Error(
      `BoxScore Lab match rate ${(match.matchRate * 100).toFixed(1)}% is below the ${(MIN_MATCH_RATE * 100).toFixed(0)}% floor ` +
        `(${match.unmatchedPlayerIds.length} unmatched of ${list.length}; ${match.ambiguousRows.length} ambiguous rows, ` +
        `${match.conflictedPlayerIds.length} conflicts). Resolve them in data/ratings-name-map.json and re-run.`,
    );
  }

  const signalsByPlayerId = new Map<string, Partial<Record<SignalKey, Pooled>>>();
  const minutesByPlayerId = new Map<string, number>();
  const matchOf = new Map<string, { match: 'NAME_TEAM' | 'REVIEW_MAP'; csvRow: number }>();
  for (const [id, hit] of match.byPlayerId) {
    const { pooled, minutes } = rowSignals(rows[hit.rowIndex]!);
    signalsByPlayerId.set(id, pooled);
    minutesByPlayerId.set(id, minutes);
    matchOf.set(id, { match: hit.match, csvRow: hit.rowIndex });
  }

  // Buckets come from the roster-sourced positions field over the whole league, never from the CSV.
  const buckets = assignBuckets({
    ids: list.map((p) => p.id),
    positions: new Map(list.map((p) => [p.id, p.positions])),
    qualified: new Set([...minutesByPlayerId].filter(([, m]) => m >= QUALIFIED_MINUTES).map(([id]) => id)),
  });

  // What the file ACTUALLY supplied, league-wide — not what its header declared.
  //
  // Deciding coverage from the adapter's static key list would mark an attribute DERIVED whenever the
  // column merely EXISTS. A column present in the header but blank in every row then leaves the
  // attribute "derived" while every one of its composite terms silently scores the league mean, which
  // is the exact failure the degradation rule exists to prevent. This is also the set `derive.ts`
  // resolves substitutions against, so the two cannot disagree about what the file carries.
  const available = new Set<string>();
  for (const pooled of signalsByPlayerId.values()) for (const k of Object.keys(pooled)) available.add(k);
  const coverage = attributeCoverage(available);
  // Recipe signals this file cannot supply, directly or through a permitted substitute. Taken from
  // coverage's own `missing` lists rather than recomputed, so the substitution rules live in one place.
  const absentSignals = [...new Set([...coverage.values()].flatMap((c) => c.missing))];

  const counts: Record<string, number> = { NAME_TEAM: 0, REVIEW_MAP: 0, UNMATCHED: match.unmatchedPlayerIds.length };
  for (const hit of match.byPlayerId.values()) counts[hit.match] = (counts[hit.match] ?? 0) + 1;

  const manifest = buildManifest({
    csv: csv.identity,
    seasonsInFile,
    code: { commit: process.env.GIT_COMMIT ?? 'unknown', dirty: process.env.GIT_DIRTY === '1', node: process.version },
    coverage,
    absentSignals,
    buckets: { sizes: buckets.sizes, collapsed: buckets.collapsed },
    ...(opts.attribution ? { attribution: opts.attribution } : {}),
    matching: {
      counts,
      matchRate: match.matchRate,
      csvRowsWithoutPlayer: match.csvRowsWithoutPlayer.length,
      conflictedPlayerIds: match.conflictedPlayerIds,
      ambiguousRows: match.ambiguousRows,
      positionMismatches: match.positionMismatches,
      positionUnresolved: match.positionUnresolved,
    },
    // Task 12 fills the real values once it has measured them; a run that re-pins nothing records the
    // current constants on both sides rather than inventing a movement it did not make.
    repin: { datasetSha256: { from: '', to: '' }, tweenerThreshold: { from: 0, to: 0 }, categoryNorms: {} },
  });

  return {
    derivation: { signalsByPlayerId, minutesByPlayerId, bucketOf: buckets.bucketOf, coverage, matchOf },
    manifest,
  };
}

/**
 * Fail-closed gate on the §9.2 bands (spec §8.2: abort without writing, never a partial result).
 *
 * Measured over the QUALIFIED, CSV-MATCHED cohort — the population the percentiles ranked within.
 * Feeding the whole league in would mix generator-produced values into a check on what the CSV
 * produced, and the absolute mean and sd targets would be diluted by players the transform never saw.
 */
export function gateRatings(built: BuiltRatings, after: readonly PlayerRatings[], before: readonly PlayerRatings[]): void {
  const cohort = after
    .map((r, i) => ({ after: r, before: before[i]! }))
    .filter((c) => (built.derivation.minutesByPlayerId.get(c.after.id) ?? 0) >= QUALIFIED_MINUTES);
  if (cohort.length === 0) {
    throw new Error('No qualified, CSV-matched player survived derivation; the evaluation bands would gate on nothing');
  }
  const failures: string[] = [];
  const exempted: string[] = [];
  for (const [attr, cov] of built.derivation.coverage) {
    if (cov.status !== 'DERIVED') continue;
    const e = evaluateAttribute({
      before: cohort.map((c) => c.before.attributes[attr]!.current),
      after: cohort.map((c) => c.after.attributes[attr]!.current),
    });
    for (const b of checkBands(e, BAND_EXEMPTIONS[attr])) {
      if (!b.pass) failures.push(`${attr}.${b.metric}=${b.actual.toFixed(3)}`);
      // An exempted pass is announced on every run. A relaxation nobody is reminded of is how a
      // one-off, measured exemption turns into a permanently weaker gate.
      else if (b.exempt !== undefined) exempted.push(`${attr}.${b.metric}=${b.actual.toFixed(3)} (exempt)`);
    }
  }
  if (exempted.length > 0) console.warn(`Ratings §9.2 band exemptions applied: ${exempted.join(', ')}`);
  if (failures.length > 0) {
    throw new Error(
      `Ratings evaluation bands failed over ${cohort.length} qualified players (spec §9.2): ${failures.join(', ')}. ` +
        'Nothing was written and no constant was touched.',
    );
  }
}

/** Sum of cap hits per team, for quick reports. */
export function payrollByTeam(file: LeagueFile, season: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const { contract } of file.contracts) {
    if (contract.type === 'TWO_WAY') continue;
    out.set(contract.teamId, (out.get(contract.teamId) ?? 0) + capHit(contract, season));
  }
  return out;
}

export function bbrefToTeamId(code: string): string | undefined {
  return teamByBbref(code)?.id;
}

/** Whole years between an ISO birth date and an ISO date. */
export function ageAt(birthDate: string, on: string): number {
  const [by, bm, bd] = birthDate.split('-').map(Number) as [number, number, number];
  const [y, m, d] = on.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}
