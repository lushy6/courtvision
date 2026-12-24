/**
 * Money is always integer dollars (MASTER_SPEC C19). JS numbers are exact to 2^53,
 * far beyond any franchise valuation, so no bigint is needed.
 */
export type Dollars = number;

/** Round to the nearest $1,000, the convention the CBA uses for derived thresholds. */
export function round1000(x: number): Dollars {
  return Math.round(x / 1000) * 1000;
}

/** Compact UI formatting: $164.96M, $678.9K, -$2.50M. */
export function formatMoney(x: Dollars): string {
  const sign = x < 0 ? '-' : '';
  const a = Math.abs(x);
  if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(2)}M`;
  if (a >= 1_000) return `${sign}$${(a / 1_000).toFixed(1)}K`;
  return `${sign}$${a.toFixed(0)}`;
}
