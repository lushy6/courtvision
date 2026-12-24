import { round1000, type Dollars } from '@nba/core';

/**
 * Per-season league financial parameters (docs/research/02 §1.2).
 *
 * Every 2023-CBA threshold is a fixed ratio of the Salary Cap, rounded to $1,000.
 * The ratios are anchored to the 2023-24 figures and reproduce the official
 * 2023-24 → 2026-27 numbers exactly, so one input (the cap) drives everything.
 */
export interface LeagueFinancials {
  /** Season start year: 2026 = 2026-27. */
  season: number;
  cap: Dollars;
  floor: Dollars;
  tax: Dollars;
  apron1: Dollars;
  apron2: Dollars;
  ntMLE: Dollars;
  tpMLE: Dollars;
  roomMLE: Dollars;
  bae: Dollars;
  taxBracketSize: Dollars;
  /** Rates for the first four brackets; each further bracket adds +0.50. */
  taxRatesStandard: readonly [number, number, number, number];
  taxRatesRepeater: readonly [number, number, number, number];
  /** Trade-matching tier boundaries (expanded matching rules, §4.4). */
  tradeBufferLow: Dollars;
  tradeBreakHigh: Dollars;
  tradeCushion: Dollars;
  roomCushion: Dollars;
  /** Max cash sent or received in trades per season. Approximate [D/?]. */
  cashLimit: Dollars;
  /** Maximum total stretched dead money allowed. */
  stretchCap: Dollars;
  /** Max salary by years of service; not rounded to $1,000. */
  maxSalary: { yos0to6: Dollars; yos7to9: Dollars; yos10plus: Dollars };
  /** Minimum salary by years of service, index 0..10 (10 = 10+). */
  minSalaryByYOS: readonly Dollars[];
  /** 50% of the 0-YOS minimum. */
  twoWaySalary: Dollars;
  /** True when the figures are derived from a projected cap rather than published. */
  isProjection: boolean;
}

/** 2023-24 anchors (official), used as ratio bases. */
const CAP_2023 = 136_021_000;
const ANCHOR_2023 = {
  apron1: 172_346_000,
  apron2: 182_794_000,
  ntMLE: 12_405_000,
  tpMLE: 5_000_000,
  roomMLE: 7_723_000,
  bae: 4_516_000,
  taxBracketSize: 5_000_000,
  tradeBufferLow: 7_500_000,
  tradeBreakHigh: 29_000_000,
} as const;

/** 2026-27 minimum scale (verified, docs/research/02 §3.6); later seasons scale with the cap. */
const CAP_2026 = 164_961_000;
const MIN_SCALE_2026 = [
  1_357_763, 2_185_116, 2_449_421, 2_537_526, 2_625_627, 2_845_883, 3_066_143, 3_286_399, 3_506_659, 3_524_115,
  3_876_529,
] as const;

const FLOOR_PCT = 0.9;
const TAX_PCT = 1.215;
const CASH_LIMIT_PCT = 0.0515; // [D/?] see research §1.2
const STRETCH_CAP_PCT = 0.15;
const MAX_ANNUAL_CAP_GROWTH = 0.1;

/** 2025-26+ luxury tax tables (docs/research/02 §1.7, MASTER_SPEC C18). */
export const TAX_RATES_STANDARD = [1.0, 1.25, 3.5, 4.75] as const;
export const TAX_RATES_REPEATER = [3.0, 3.25, 5.5, 6.75] as const;

/** Thresholds the league publishes; these override the derivation for verified seasons. */
export type PublishedFigures = Partial<
  Pick<LeagueFinancials, 'floor' | 'tax' | 'apron1' | 'apron2' | 'ntMLE' | 'tpMLE' | 'roomMLE' | 'bae' | 'taxBracketSize'>
>;

export interface DeriveOptions {
  /** Two-way salary is 50% of the 0-YOS minimum; pass it when the minimum scale is known. */
  twoWaySalary?: Dollars;
  isProjection?: boolean;
  /**
   * Official figures for a published season. The cap-ratio derivation is within
   * ~$2,000 of the official numbers (the league rounds from unpublished inputs),
   * which is fine for projections but not for a verified season.
   */
  published?: PublishedFigures;
}

/** Derive every threshold for a season from its Salary Cap. */
export function deriveLeagueFinancials(
  season: number,
  cap: Dollars,
  opts: DeriveOptions = {},
): LeagueFinancials {
  const scale = cap / CAP_2023;
  const scaled = (anchor: number) => round1000(anchor * scale);
  const minSalaryByYOS = MIN_SCALE_2026.map((m) => Math.round((m * cap) / CAP_2026));
  return {
    season,
    cap,
    floor: round1000(FLOOR_PCT * cap),
    tax: round1000(TAX_PCT * cap),
    apron1: scaled(ANCHOR_2023.apron1),
    apron2: scaled(ANCHOR_2023.apron2),
    ntMLE: scaled(ANCHOR_2023.ntMLE),
    tpMLE: scaled(ANCHOR_2023.tpMLE),
    roomMLE: scaled(ANCHOR_2023.roomMLE),
    bae: scaled(ANCHOR_2023.bae),
    taxBracketSize: scaled(ANCHOR_2023.taxBracketSize),
    taxRatesStandard: TAX_RATES_STANDARD,
    taxRatesRepeater: TAX_RATES_REPEATER,
    tradeBufferLow: scaled(ANCHOR_2023.tradeBufferLow),
    tradeBreakHigh: scaled(ANCHOR_2023.tradeBreakHigh),
    tradeCushion: 250_000,
    roomCushion: 100_000,
    cashLimit: round1000(CASH_LIMIT_PCT * cap),
    stretchCap: round1000(STRETCH_CAP_PCT * cap),
    maxSalary: {
      yos0to6: Math.round(0.25 * cap),
      yos7to9: Math.round(0.3 * cap),
      yos10plus: Math.round(0.35 * cap),
    },
    minSalaryByYOS,
    twoWaySalary: opts.twoWaySalary ?? Math.round(0.5 * minSalaryByYOS[0]!),
    isProjection: opts.isProjection ?? true,
    ...opts.published,
  };
}

/**
 * Next season's cap from simulated BRI growth, smoothed per the CBA:
 * it never decreases and never rises more than 10% in one year.
 */
export function nextSeasonCap(prevCap: Dollars, briGrowth: number): Dollars {
  const raw = prevCap * (1 + briGrowth);
  const smoothed = Math.min(Math.max(raw, prevCap), prevCap * (1 + MAX_ANNUAL_CAP_GROWTH));
  return round1000(smoothed);
}

/** Official 2026-27 season (League PR, July 2026). Verified, not projected. */
export const LEAGUE_FINANCIALS_2026: LeagueFinancials = deriveLeagueFinancials(2026, 164_961_000, {
  twoWaySalary: 678_882,
  isProjection: false,
  published: {
    floor: 148_465_000,
    tax: 200_428_000,
    apron1: 209_015_000,
    apron2: 221_686_000,
    ntMLE: 15_044_000,
    tpMLE: 6_064_000,
    roomMLE: 9_366_000,
    bae: 5_477_000,
  },
});
