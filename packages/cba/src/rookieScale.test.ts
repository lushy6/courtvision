import { describe, expect, it } from 'vitest';
import { deriveLeagueFinancials, LEAGUE_FINANCIALS_2026 } from './financials.js';
import { projectedRookieScaleFor, rookieScaleFor } from './rookieScale.js';

describe('primary-source and user-approved rookie scales', () => {
  it('returns the League published 2024 schedule at 100%, including pick-specific fourth-year raises', () => {
    const scale = rookieScaleFor(2024, deriveLeagueFinancials(2024, 140_588_000))!;
    expect(scale).toHaveLength(30);
    expect(scale[0]).toEqual([10_474_200, 10_998_100, 11_521_700, 14_528_863.7]);
    expect(scale[14]).toEqual([3_526_500, 3_702_800, 3_879_100, 5_946_660.3]);
    expect(scale[29]).toEqual([2_078_600, 2_182_500, 2_286_700, 4_127_493.5]);
  });

  it('fails closed when the published scale or matching cap is unavailable', () => {
    // 2026 is served only from the secondary-sourced, user-approved fixture (rookieScale2026.test.ts).
    expect(rookieScaleFor(2026, { ...LEAGUE_FINANCIALS_2026, isProjection: true })).toBeNull();
    expect(rookieScaleFor(2027, deriveLeagueFinancials(2027, 181_457_000))).toBeNull();
    expect(rookieScaleFor(2024, LEAGUE_FINANCIALS_2026)).toBeNull();
    expect(rookieScaleFor(2024, deriveLeagueFinancials(2024, 140_589_000))).toBeNull();
    expect(rookieScaleFor(NaN, LEAGUE_FINANCIALS_2026)).toBeNull();
  });

  it('returns independent arrays so a caller cannot corrupt subsequent contracts', () => {
    const lf = deriveLeagueFinancials(2024, 140_588_000);
    const first = rookieScaleFor(2024, lf)!;
    first[0]![0] = 1;
    first.pop();
    expect(rookieScaleFor(2024, lf)![0]![0]).toBe(10_474_200);
    expect(rookieScaleFor(2024, lf)).toHaveLength(30);
  });
});

describe('separate fictional future rookie-scale projection', () => {
  const chain = [{ season: 2024, cap: 140_588_000 }, { season: 2025, cap: 154_646_800 }];
  const lf = deriveLeagueFinancials(2025, 154_646_800);
  it('carries game-policy provenance and scales annually in integer cents from the published anchor', () => {
    const result = projectedRookieScaleFor(2025, lf, { franchiseStartSeason: 2024, capChain: chain })!;
    expect(result).toMatchObject({ kind: 'PROJECTED_GAME_SCALE', season: 2025, cap: 154_646_800,
      provenance: { algorithm: 'NBA2024_ANNUAL_CENTS_V1', capChain: chain, anchorSeason: 2024, anchorCap: 140_588_000 } });
    expect(result.scale[0]).toEqual([11_521_620, 12_097_910, 12_673_870, 15_981_750.07]);
    expect(result.scale).toHaveLength(30);
    expect(rookieScaleFor(2025, lf)).toBeNull();
  });
  it('blocks actual/import seasons, mismatched or incomplete chains and unlabelled financials', () => {
    expect(projectedRookieScaleFor(2025, lf, { franchiseStartSeason: 2025, capChain: chain })).toBeNull();
    expect(projectedRookieScaleFor(2025, { ...lf, isProjection: false }, { franchiseStartSeason: 2024, capChain: chain })).toBeNull();
    for (const capChain of [chain.slice(1), [...chain, chain[1]!], [{ season: 2024, cap: 1 }, chain[1]!], [chain[0]!, { season: 2026, cap: lf.cap }]]) {
      expect(projectedRookieScaleFor(2025, lf, { franchiseStartSeason: 2024, capChain })).toBeNull();
    }
    expect(projectedRookieScaleFor(2025, { ...lf, cap: 123 }, { franchiseStartSeason: 2024, capChain: chain })).toBeNull();
  });
  it('is deterministic and does not mutate the supplied chain or share output arrays', () => {
    const before = structuredClone(chain);
    const first = projectedRookieScaleFor(2025, lf, { franchiseStartSeason: 2024, capChain: chain })!;
    const second = projectedRookieScaleFor(2025, lf, { franchiseStartSeason: 2024, capChain: chain })!;
    expect(first).toEqual(second);
    first.scale[0]![0] = 1; first.provenance.capChain[0]!.cap = 1;
    expect(chain).toEqual(before);
    expect(second.scale[0]![0]).toBe(11_521_620);
  });
  it('rounds each annual step in cents rather than silently replacing the cap chain with one ratio', () => {
    const capChain = [2024, 2025, 2026, 2027].map((season, i) => ({ season, cap: 140_588_000 + i }));
    const result = projectedRookieScaleFor(2027, deriveLeagueFinancials(2027, 140_588_003), { franchiseStartSeason: 2026, capChain })!;
    // Each $1 cap step adds 7, 8 and 8 cents respectively after annual cent rounding.
    expect(result.scale[0]).toEqual([10_474_200.21, 10_998_100.24, 11_521_700.24, 14_528_864]);
  });
});
