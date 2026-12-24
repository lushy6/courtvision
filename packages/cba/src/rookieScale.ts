import type { LeagueFinancials } from './financials.js';
import SECONDARY_2026_ROWS from './rookieScale2026.secondary.json';

/** League CBA 101 (November 2024), Exhibit A, printed p.28; amounts below are dollars.
 * https://cms.nba.com/wp-content/uploads/sites/4/2024/11/2024-25-CBA-101.pdf
 * Columns: years 1–3 at 100%, fourth-year increase in tenths of one percent.
 */
const SCALE_2024 = [
  [10474200, 10998100, 11521700, 261], [9371400, 9840200, 10308900, 262],
  [8415800, 8836300, 9257400, 264], [7587600, 7967100, 8346600, 265],
  [6871100, 7214400, 7558000, 267], [6240600, 6552700, 6864900, 268],
  [5697000, 5982000, 6266600, 270], [5219100, 5480100, 5741100, 272],
  [4797400, 5037500, 5277300, 274], [4557600, 4785400, 5013000, 275],
  [4329600, 4546300, 4762800, 327], [4113300, 4319100, 4524800, 378],
  [3907500, 4103100, 4298400, 429], [3712400, 3898000, 4083800, 481],
  [3526500, 3702800, 3879100, 533], [3350300, 3517800, 3685500, 534],
  [3182600, 3341800, 3500900, 536], [3023700, 3174600, 3326000, 538],
  [2887500, 3031800, 3176500, 540], [2771800, 2910400, 3048800, 542],
  [2661000, 2794200, 2927300, 593], [2554700, 2682300, 2810100, 645],
  [2452600, 2575400, 2697600, 697], [2354600, 2472300, 2590000, 749],
  [2260100, 2373000, 2486400, 801], [2185300, 2294400, 2403700, 803],
  [2122200, 2228400, 2334700, 804], [2109000, 2214800, 2320200, 805],
  [2093900, 2198500, 2303300, 805], [2078600, 2182500, 2286700, 805],
] as const;

/**
 * 100% amounts [pick-1][contract-year-1], or null if no verified table matches.
 * Fourth-year percentages follow CBA Article VIII §1(c)(iii); keep the exact
 * fractional dollar until the caller applies the negotiated percentage and rounds.
 * This is the standard 30-pick scale, before any forfeiture adjustment (§1(b)(ii)).
 *
 * Article I §1(iii) specifies annual adjustments from the preceding scale:
 * https://nbpa.com/cba (2023 agreement, printed pp.8–9, 293).
 * A direct ratio from an old anchor would skip intermediate published rounding.
 * Do not substitute such an approximation for missing data for any other season.
 *
 * Season 2026 is served ONLY from the committed secondary-sourced, user-approved
 * fixture (see `secondaryRookieScaleFor`): NOT an official League/NBPA table.
 * Callers that must show provenance use `secondaryRookieScaleFor` directly.
 */
export function rookieScaleFor(season: number, financials: LeagueFinancials): number[][] | null {
  if (season === 2026) return secondaryRookieScaleFor(season, financials)?.scale ?? null;
  if (season !== 2024 || financials.season !== season || financials.cap !== 140_588_000) return null;
  return SCALE_2024.map(([one, two, three, increase]) => [one, two, three, three * (1000 + increase) / 1000]);
}

/** CBA Article XI §1(e)(ii) / NBA2024 CBA 101 Exhibit A QO increases, tenths of one percent, pick order. */
export const ROOKIE_QO_INCREASE_TENTHS = [
  400, 405, 412, 419, 426, 434, 441, 448, 455, 462, 469, 476, 483, 491, 498,
  505, 512, 519, 526, 533, 541, 548, 555, 562, 569, 576, 583, 590, 600, 600,
] as const;

/** Fourth-year increase, tenths of one percent, pick order (identical to the 2024 anchor's column). */
export const ROOKIE_Y4_INCREASE_TENTHS: readonly number[] = SCALE_2024.map((row) => row[3]);

/** `[pick, y1, y2, y3opt, y4IncreasePct, qoIncreasePct, y1@120, y2@120, y3@120, y4@120, total4yr@120]`. */
export type SecondaryRookieScaleRow = readonly [number, number, number, number, number, number, number, number, number, number, number];

/**
 * SHA-256 of `rookieScale2026.secondary.json` bytes: canonical `JSON.stringify(rows) + "\n"`, LF (see .gitattributes).
 * The JSON is the only source; tests re-hash the committed file and re-check every cell.
 */
export const ROOKIE_SCALE_2026_SECONDARY_SHA256 = '81b5d1e4b55b7e7b92217ebeca49f2a8684047b6ea1108a7fef8c2bd708fd225';
export const ROOKIE_SCALE_2026_SECONDARY_CAP = 164_961_000;

/** Provenance that must travel with any use of the 2026 table. Never `OFFICIAL`. */
export const ROOKIE_SCALE_2026_SECONDARY_PROVENANCE = {
  kind: 'SECONDARY_USER_APPROVED',
  label: 'secondary-sourced, user-approved',
  official: false,
  season: 2026,
  cap: ROOKIE_SCALE_2026_SECONDARY_CAP,
  issuer: 'Hoops Rumors calculation (secondary)',
  publishedOn: '2026-07-02',
  retrievedOn: '2026-11-06',
  approvedOn: '2026-11-06',
  fixture: 'packages/cba/src/rookieScale2026.secondary.json',
  fixtureSha256: ROOKIE_SCALE_2026_SECONDARY_SHA256,
  sources: [
    { url: 'https://www.hoopsrumors.com/2026/07/rookie-scale-salaries-for-2026-nba-first-round-picks.html',
      role: 'secondary table (Luke Adams; presented as the article\'s own calculations)',
      verification: 'VERIFIED: picks 1, 2, 10, 15, 20, 30 (120% Y1 and 4-year totals) matched exactly on 2026-11-06' },
    { url: 'https://basketball.realgm.com/nba/info/rookie_scale', role: 'secondary table cited by the user',
      verification: 'CITED_NOT_VERIFIED: HTTP 403 to the coordinator on 2026-11-06' },
    { url: 'https://www.nba.com/news/nba-salary-cap-2026-27-season', role: 'official 2026-27 salary cap $164,961,000',
      verification: 'OFFICIAL_CAP' },
    { url: 'https://imgix.cosmicjs.com/25da5eb0-15eb-11ee-b5b3-fbd321202bdf-Final-2023-League-Collective-Bargaining-Agreement-6-28-23.pdf',
      role: '2023 CBA Article VIII / Exhibit B: fourth-year and QO percentage columns',
      verification: 'All 30 Y4 and 30 QO percentages match the signed CBA / NBA2024 CBA 101' },
  ],
  approval: 'User supplied the 2026-27 standard 30-row scale and explicitly approved it on 2026-11-06 as "secondary-sourced, user-approved". '
    + 'It is NOT an official League/NBPA-issued table. Coordinator checks: 0 internal arithmetic discrepancies; every Y1-Y3 cell within +/-$100 '
    + 'of SCALE_2024 x 164961000/140588000 (consistent with annual $100 rounding; not proof of authority).',
} as const;

export interface SecondaryUserApprovedRookieScale {
  kind: 'SECONDARY_USER_APPROVED';
  season: 2026;
  cap: number;
  /** 100% amounts `[pick-1][year-1]`; year 4 unrounded, like the 2024 convention. */
  scale: number[][];
  provenance: typeof ROOKIE_SCALE_2026_SECONDARY_PROVENANCE;
}

const isWhole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** Structural and arithmetic validation of the stored table; any deviation means no scale. */
export function validSecondaryRookieScaleRows(rows: unknown): rows is SecondaryRookieScaleRow[] {
  if (!Array.isArray(rows) || rows.length !== 30) return false;
  return rows.every((row: unknown, i) => {
    if (!Array.isArray(row) || row.length !== 11) return false;
    const [pick, y1, y2, y3, y4Pct, qoPct, a1, a2, a3, a4, total] = row as unknown[];
    if (pick !== i + 1 || ![y1, y2, y3, a1, a2, a3, a4, total].every(isWhole)) return false;
    const y4 = ROOKIE_Y4_INCREASE_TENTHS[i]!, qo = ROOKIE_QO_INCREASE_TENTHS[i]!;
    if (y4Pct !== y4 / 1000 || qoPct !== qo / 1000) return false;
    const [b1, b2, b3] = [y1, y2, y3] as [number, number, number];
    if ([b1, b2, b3].some((n) => n % 100 !== 0) || !(b1 < b2 && b2 < b3)) return false;
    const c120 = [b1, b2, b3].map((n) => n * 12 / 10);
    if (c120[0] !== a1 || c120[1] !== a2 || c120[2] !== a3) return false;
    if (Math.round((a3 as number) * (1000 + y4) / 1000) !== a4) return false;
    if ((a1 as number) + (a2 as number) + (a3 as number) + (a4 as number) !== total) return false;
    const prev = i === 0 ? null : rows[i - 1] as number[];
    return !prev || (b1 < prev[1]! && b2 < prev[2]! && b3 < prev[3]!);
  });
}

/**
 * The secondary-sourced, user-approved 2026-27 standard scale (no forfeiture or starter-criteria adjustment).
 * Served ONLY for season 2026 with the exact published cap and non-projected financials; fails closed otherwise.
 * Never derives any other season (see `projectedRookieScaleFromSecondary2026For` for the labelled GAME policy).
 */
export function secondaryRookieScaleFor(season: number, financials: LeagueFinancials, rows: unknown = SECONDARY_2026_ROWS): SecondaryUserApprovedRookieScale | null {
  if (season !== 2026 || financials.season !== 2026 || financials.cap !== ROOKIE_SCALE_2026_SECONDARY_CAP
    || financials.isProjection !== false || !validSecondaryRookieScaleRows(rows)) return null;
  return { kind: 'SECONDARY_USER_APPROVED', season: 2026, cap: financials.cap, provenance: ROOKIE_SCALE_2026_SECONDARY_PROVENANCE,
    scale: rows.map((r, i) => [r[1], r[2], r[3], r[3] * (1000 + ROOKIE_Y4_INCREASE_TENTHS[i]!) / 1000]) };
}

export interface RookieScaleProjectionOptions {
  franchiseStartSeason: number;
  capChain: readonly { season: number; cap: number }[];
}
export interface Nba2024ProjectionProvenance {
  algorithm: 'NBA2024_ANNUAL_CENTS_V1'; anchorSeason: 2024; anchorCap: 140588000; source: string; rounding: string; capChain: { season: number; cap: number }[];
}
export interface Secondary2026ProjectionProvenance {
  algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1'; anchorSeason: 2026; anchorCap: 164961000;
  anchor: { kind: 'SECONDARY_USER_APPROVED'; label: 'secondary-sourced, user-approved'; official: false; issuer: string;
    fixtureSha256: string; publishedOn: string; approvedOn: string };
  source: string; rounding: string; capChain: { season: number; cap: number }[];
}
export type GameScaleAlgorithm = 'NBA2024_ANNUAL_CENTS_V1' | 'SECONDARY2026_ANNUAL_CENTS_V1';
export interface ProjectedGameRookieScale {
  kind: 'PROJECTED_GAME_SCALE'; season: number; cap: number; scale: number[][];
  provenance: Nba2024ProjectionProvenance | Secondary2026ProjectionProvenance;
}

const roundRatio = (numerator: bigint, denominator: bigint) => (numerator * 2n + denominator) / (denominator * 2n);

/** Shared annual integer-cents chain (half-up each step), then the Y4 increase in cents (half-up). */
function chainCents(anchorCents: bigint[][], increases: readonly number[], capChain: readonly { cap: number }[]): number[][] | null {
  const cents = anchorCents.map((row) => [...row]);
  for (let i = 1; i < capChain.length; i++) {
    const previous = BigInt(capChain[i - 1]!.cap), next = BigInt(capChain[i]!.cap);
    for (const row of cents) for (let j = 0; j < row.length; j++) row[j] = roundRatio(row[j]! * next, previous);
  }
  const scale = cents.map((row, i) => [...row, roundRatio(row[2]! * BigInt(1000 + increases[i]!), 1000n)]);
  if (scale.some((row) => row.some((amount) => amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)))) return null;
  return scale.map((row) => row.map((amount) => Number(amount) / 100));
}

export const SECONDARY2026_ROUNDING = 'Game policy: from the stored 2026 Y1-Y3 100% amounts, each annual cap ratio rounds half-up to integer cents; '
  + 'the fourth-year increase rounds half-up to integer cents; consumers apply their negotiated percentage then round once to whole dollars.';

/**
 * Fictional-future simulation policy approved by the user, 2026-11-07 (option B).
 * Re-anchors the GAME projection on the secondary-sourced, user-approved 2026 table:
 * 2026 amounts x saved cap ratios, chained annually in integer cents exactly like
 * NBA2024_ANNUAL_CENTS_V1. NOT published League salaries and never served by rookieScaleFor.
 * `capChain` must start at {2026, 164961000} and run consecutively to `season`.
 */
export function projectedRookieScaleFromSecondary2026For(season: number, financials: LeagueFinancials, opts: RookieScaleProjectionOptions,
  rows: unknown = SECONDARY_2026_ROWS): ProjectedGameRookieScale | null {
  const { capChain, franchiseStartSeason } = opts;
  if (!Number.isInteger(season) || !Number.isInteger(franchiseStartSeason) || season <= franchiseStartSeason
    || season <= 2026 || season > 2123 || financials.season !== season || !financials.isProjection
    || capChain.length !== season - 2026 + 1 || capChain[0]?.cap !== ROOKIE_SCALE_2026_SECONDARY_CAP
    || capChain.at(-1)?.cap !== financials.cap
    || capChain.some((p, i) => p.season !== 2026 + i || !Number.isSafeInteger(p.cap) || p.cap <= 0)
    || !validSecondaryRookieScaleRows(rows)) return null;
  const scale = chainCents(rows.map((r) => [BigInt(r[1]) * 100n, BigInt(r[2]) * 100n, BigInt(r[3]) * 100n]), ROOKIE_Y4_INCREASE_TENTHS, capChain);
  if (!scale) return null;
  const p = ROOKIE_SCALE_2026_SECONDARY_PROVENANCE;
  return { kind: 'PROJECTED_GAME_SCALE', season, cap: financials.cap, scale,
    provenance: { algorithm: 'SECONDARY2026_ANNUAL_CENTS_V1', anchorSeason: 2026, anchorCap: 164961000,
      anchor: { kind: p.kind, label: p.label, official: p.official, issuer: p.issuer, fixtureSha256: p.fixtureSha256,
        publishedOn: p.publishedOn, approvedOn: p.approvedOn },
      source: p.sources[0].url, rounding: SECONDARY2026_ROUNDING,
      capChain: capChain.map(({ season, cap }) => ({ season, cap })) } };
}
/**
 * Fictional-future simulation policy approved by the coordinator, 2026-11-02.
 * NOT a published League scale and never a fallback inside rookieScaleFor.
 * Requires the complete stated annual cap chain from the exact NBA2024 anchor.
 * Annual scaling and the fourth-year increase round half-up to INTEGER CENTS;
 * consumers apply their negotiated percentage then round once to whole dollars.
 * The server must persist this result/provenance once and reuse it unchanged.
 */
export function projectedRookieScaleFor(season: number, financials: LeagueFinancials, opts: RookieScaleProjectionOptions): ProjectedGameRookieScale | null {
  const { capChain, franchiseStartSeason } = opts;
  if (!Number.isInteger(season) || !Number.isInteger(franchiseStartSeason) || season <= franchiseStartSeason
    || season <= 2024 || season > 2123 || financials.season !== season || !financials.isProjection
    || capChain.length !== season - 2024 + 1 || capChain[0]?.cap !== 140_588_000
    || capChain.at(-1)?.cap !== financials.cap
    || capChain.some((p, i) => p.season !== 2024 + i || !Number.isSafeInteger(p.cap) || p.cap <= 0)) return null;
  const roundRatio = (numerator: bigint, denominator: bigint) => (numerator * 2n + denominator) / (denominator * 2n);
  const cents = SCALE_2024.map(([one, two, three]) => [BigInt(one) * 100n, BigInt(two) * 100n, BigInt(three) * 100n]);
  for (let i = 1; i < capChain.length; i++) {
    const previous = BigInt(capChain[i - 1]!.cap), next = BigInt(capChain[i]!.cap);
    for (const row of cents) for (let j = 0; j < row.length; j++) row[j] = roundRatio(row[j]! * next, previous);
  }
  const scale = cents.map((row, i) => [...row, roundRatio(row[2]! * BigInt(1000 + SCALE_2024[i]![3]), 1000n)]);
  if (scale.some((row) => row.some((amount) => amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)))) return null;
  return { kind: 'PROJECTED_GAME_SCALE', season, cap: financials.cap, scale: scale.map((row) => row.map((amount) => Number(amount) / 100)),
    provenance: { algorithm: 'NBA2024_ANNUAL_CENTS_V1', anchorSeason: 2024, anchorCap: 140588000,
      source: 'https://cms.nba.com/wp-content/uploads/sites/4/2024/11/2024-25-CBA-101.pdf#page=32',
      rounding: 'Game policy: annual ratios and fourth-year increase round half-up to integer cents; apply negotiated percentage then round once to dollars.',
      capChain: capChain.map(({ season, cap }) => ({ season, cap })) } };
}
