import { describe, expect, it } from 'vitest';
import { distributeTaxProceeds, splitFloorShortfall, TAX_DISTRIBUTION_SHARE } from './seasonSettlement.js';

describe('distributeTaxProceeds (docs/research/02 §1.7)', () => {
  it('declares 50% of proceeds and splits it evenly among non-taxpayers above the floor', () => {
    const d = distributeTaxProceeds([
      { teamId: 'TAX1', taxBill: 10_000_001, belowFloor: false },
      { teamId: 'TAX2', taxBill: 5_000_000, belowFloor: false },
      { teamId: 'B', taxBill: 0, belowFloor: false },
      { teamId: 'A', taxBill: 0, belowFloor: false },
      { teamId: 'C', taxBill: 0, belowFloor: false },
      { teamId: 'LOW', taxBill: 0, belowFloor: true },
    ]);
    expect(TAX_DISTRIBUTION_SHARE).toBe(0.5);
    expect(d.totalProceeds).toBe(15_000_001);
    expect(d.declaredPool).toBe(7_500_000); // floor(15,000,001 / 2)
    expect(d.recipients).toEqual(['A', 'B', 'C']);
    expect(d.perTeam).toBe(2_500_000);
    expect(d.shares).toEqual({ A: 2_500_000, B: 2_500_000, C: 2_500_000 });
    expect(d.distributed + d.roundingRetained).toBe(d.declaredPool);
    expect(d.distributed + d.leagueRetained).toBe(d.totalProceeds);
    expect(d.shares).not.toHaveProperty('TAX1');
    expect(d.shares).not.toHaveProperty('LOW');
  });

  it('accounts for indivisible rounding instead of losing or inventing dollars', () => {
    const d = distributeTaxProceeds([
      { teamId: 'T', taxBill: 20, belowFloor: false },
      ...['X', 'Y', 'Z'].map((teamId) => ({ teamId, taxBill: 0, belowFloor: false })),
    ]);
    expect(d).toMatchObject({ declaredPool: 10, perTeam: 3, distributed: 9, roundingRetained: 1, leagueRetained: 11 });
    expect(Object.values(d.shares).reduce((a, b) => a + b, 0)).toBe(d.distributed);
  });

  it('distributes nothing without proceeds or without an eligible recipient', () => {
    expect(distributeTaxProceeds([{ teamId: 'A', taxBill: 0, belowFloor: false }])).toMatchObject({ totalProceeds: 0, distributed: 0, shares: {} });
    const none = distributeTaxProceeds([{ teamId: 'T', taxBill: 9, belowFloor: false }, { teamId: 'L', taxBill: 0, belowFloor: true }]);
    expect(none).toMatchObject({ declaredPool: 4, recipients: [], distributed: 0, roundingRetained: 4, leagueRetained: 9 });
  });

  it('rejects unsourced shares and invalid bills', () => {
    expect(() => distributeTaxProceeds([], 0.6)).toThrow(RangeError);
    expect(() => distributeTaxProceeds([{ teamId: 'T', taxBill: -1, belowFloor: false }])).toThrow(RangeError);
    expect(() => distributeTaxProceeds([{ teamId: 'T', taxBill: 1.5, belowFloor: false }])).toThrow(RangeError);
  });
});

describe('splitFloorShortfall (GAME approximation: pro rata by roster days)', () => {
  it('splits by days and sums exactly with deterministic largest remainders', () => {
    const split = splitFloorShortfall(100, [{ playerId: 'b', days: 1 }, { playerId: 'a', days: 1 }, { playerId: 'c', days: 1 }]);
    expect(split).toEqual({ a: 34, b: 33, c: 33 });
    const weighted = splitFloorShortfall(1_000_001, [{ playerId: 'full', days: 170 }, { playerId: 'half', days: 85 }, { playerId: 'none', days: 0 }]);
    expect(weighted).toEqual({ full: 666_667, half: 333_334 });
    expect(Object.values(weighted).reduce((a, b) => a + b, 0)).toBe(1_000_001);
  });

  it('pays nobody when there is no shortfall or no eligible roster day', () => {
    expect(splitFloorShortfall(0, [{ playerId: 'a', days: 10 }])).toEqual({});
    expect(splitFloorShortfall(5, [{ playerId: 'a', days: 0 }])).toEqual({});
    expect(() => splitFloorShortfall(-1, [])).toThrow(RangeError);
    expect(() => splitFloorShortfall(1, [{ playerId: 'a', days: -2 }])).toThrow(RangeError);
  });
});
