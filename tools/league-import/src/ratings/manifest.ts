import type { Bucket } from './buckets.js';
import type { Coverage } from './coverage.js';
import type { CsvIdentity } from './sources/csv.js';
import type { PositionMismatch } from './match.js';

/**
 * CC BY 4.0 requires retaining attribution AND indicating that changes were made. The derived ratings
 * are an adaptation, so both obligations apply and both are discharged here (spec §7.4).
 *
 * `licenceStatement`, `citationFormat`, `disclaimer` and `statsSource` are quoted VERBATIM from
 * https://www.boxscorelab.com/downloads/ as retrieved 2026-11-06. Do not paraphrase them: the point of
 * holding the publisher's own words is that a reviewer can diff them against the source page. The
 * publisher asks for a citation carrying the date of the specific download, which no column in the CSV
 * records, so the date and build live in the per-run `attribution` member below rather than here.
 */
export const BSL_LICENCE = Object.freeze({
  title: 'BoxScore Lab season statistics',
  creator: 'BoxScore Lab',
  sourceUrl: 'https://www.boxscorelab.com/downloads/',
  licence: 'CC BY 4.0',
  licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
  licenceStatement: 'Published under CC BY 4.0: free to use for anything, including commercially, with attribution.',
  /** The publisher's own citation form. `{dataThrough}` is filled per run; see `attribution`. */
  citationFormat: 'BoxScore Lab, boxscorelab.com, data through {dataThrough}.',
  disclaimer: 'BoxScore Lab is not affiliated with the League. Statistics come from League Stats, the league\u2019s own public data.',
  statsSource: 'League Stats',
  retrievedFrom: 'https://www.boxscorelab.com/downloads/ (2026-11-06)',
  modified: true as const,
  modification: 'Season statistics transformed into position-relative 0-100 attribute ratings.',
} as const);

/**
 * What this particular run can assert about the file it read.
 *
 * The publisher updates the files nightly and labels each set with a "data through" date and a build
 * id. Neither is a column in the CSV, so neither can be derived — the operator reads them off the
 * download page for the file they actually fetched. When they are unknown the citation degrades to the
 * publisher's required minimum (creator and domain) rather than guessing a date, because an attribution
 * naming the wrong day is worse than one naming no day.
 */
export interface Attribution {
  dataThrough: string | null;
  build: string | null;
  /** Rendered citation: the publisher's format with the date filled, or the dateless minimum. */
  citation: string;
}

export function renderAttribution(args?: { dataThrough?: string; build?: string }): Attribution {
  const dataThrough = args?.dataThrough ?? null;
  const build = args?.build ?? null;
  const citation =
    dataThrough === null
      ? 'BoxScore Lab, boxscorelab.com.'
      : BSL_LICENCE.citationFormat.replace('{dataThrough}', dataThrough);
  return { dataThrough, build, citation };
}

export interface MeanSd { mean: number; sd: number }

export interface ManifestArgs {
  csv: CsvIdentity;
  seasonsInFile: readonly string[];
  code: { commit: string; dirty: boolean; node: string };
  coverage: ReadonlyMap<string, Coverage>;
  absentSignals: readonly string[];
  buckets: { sizes: Record<Bucket, number>; collapsed: readonly Bucket[] };
  /** The download's "data through" date and build id, read off the publisher's page. Omit when unknown. */
  attribution?: { dataThrough?: string; build?: string };
  matching: {
    counts: Record<string, number>;
    matchRate: number;
    csvRowsWithoutPlayer: number;
    /** Players claimed by 2+ CSV rows at one precedence level; neither row used, so the player is UNMATCHED. */
    conflictedPlayerIds: readonly string[];
    /** CSV row indexes whose name+team hit 2+ league players; never resolved, reporting only. */
    ambiguousRows: readonly number[];
    /** Spec §6.2 cross-check: CSV position disagrees with the roster bucket. Reporting only, never a gate. */
    positionMismatches: readonly PositionMismatch[];
    /** Matched players whose CSV or roster position fell outside the five-value enum, so nothing compared. */
    positionUnresolved: number;
  };
  repin: {
    datasetSha256: { from: string; to: string };
    tweenerThreshold: { from: number; to: number };
    categoryNorms: Record<string, { from: MeanSd; to: MeanSd }>;
  };
}

export interface RatingsManifest {
  code: ManifestArgs['code'];
  data: CsvIdentity & { seasonsInFile: readonly string[] };
  licence: typeof BSL_LICENCE;
  attribution: Attribution;
  coverage: {
    derived: string[];
    fallback: { attribute: string; lostWeight: number; missing: string[] }[];
    /** Deliberately not updated (spec §5.4), as distinct from falling back for want of data. */
    excluded: string[];
    absentSignals: string[];
  };
  buckets: { sizes: Record<Bucket, number>; collapsed: Bucket[] };
  matching: ManifestArgs['matching'];
  repin: ManifestArgs['repin'];
}

export function buildManifest(args: ManifestArgs): RatingsManifest {
  const derived: string[] = [];
  const excluded: string[] = [];
  const fallback: RatingsManifest['coverage']['fallback'] = [];
  for (const [attribute, c] of args.coverage) {
    // Branch on all three statuses explicitly. An `else` here would sweep EXCLUDED into fallback.
    if (c.status === 'DERIVED') derived.push(attribute);
    else if (c.status === 'EXCLUDED') excluded.push(attribute);
    else if (c.status === 'FALLBACK') fallback.push({ attribute, lostWeight: c.lostWeight, missing: [...c.missing].sort() });
    else {
      const unreachable: never = c.status;
      throw new Error(`Unhandled coverage status: ${String(unreachable)}`);
    }
  }
  derived.sort();
  excluded.sort();
  fallback.sort((a, b) => (a.attribute < b.attribute ? -1 : a.attribute > b.attribute ? 1 : 0));

  return {
    code: args.code,
    data: { ...args.csv, seasonsInFile: [...args.seasonsInFile] },
    licence: BSL_LICENCE,
    attribution: renderAttribution(args.attribution),
    coverage: { derived, fallback, excluded, absentSignals: [...args.absentSignals].sort() },
    buckets: { sizes: args.buckets.sizes, collapsed: [...args.buckets.collapsed] },
    // Array orders are preserved deliberately, NOT sorted. conflictedPlayerIds arrives as review-level
    // conflicts first, then name-and-team conflicts, each in first-claim order over CSV rows; the
    // grouping tells a reviewer whether a conflict came from their review map or from the CSV, so
    // sorting would destroy information. ambiguousRows arrives ascending; collapsed is built in fixed
    // G, F, C order. positionMismatches arrives sorted by player id from match.ts. All are already
    // deterministic.
    matching: {
      ...args.matching,
      conflictedPlayerIds: [...args.matching.conflictedPlayerIds],
      ambiguousRows: [...args.matching.ambiguousRows],
      positionMismatches: [...args.matching.positionMismatches],
    },
    repin: args.repin,
  };
}
