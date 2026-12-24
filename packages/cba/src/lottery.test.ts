import { Rng } from '@nba/core';
import { describe, expect, it } from 'vitest';
import {
  LOTTERY_COMBOS,
  comboIndex,
  firstRoundOrder,
  lotteryOddsTable,
  nonLotteryOrder,
  runDraftLottery,
  seedLottery,
  type StandingsEntry,
} from './lottery.js';

/** 14 lottery teams with distinct records: team T1 is the worst (seed 1). */
function distinctEntries(): StandingsEntry[] {
  return Array.from({ length: 14 }, (_, i) => ({ teamId: `T${i + 1}`, wins: 15 + i * 2, losses: 67 - i * 2 }));
}

describe('combination table', () => {
  it('has 140/140/140/…/5 combos summing to 1000', () => {
    expect(LOTTERY_COMBOS.length).toBe(14);
    expect(LOTTERY_COMBOS.reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it('ranks the 1001 four-ball combinations; 11-12-13-14 is the unassigned last one', () => {
    expect(comboIndex([1, 2, 3, 4])).toBe(0);
    expect(comboIndex([11, 12, 13, 14])).toBe(1000);
    expect(comboIndex([4, 3, 2, 1])).toBe(0);
    const seen = new Set<number>();
    for (let a = 1; a <= 14; a++)
      for (let b = a + 1; b <= 14; b++)
        for (let c = b + 1; c <= 14; c++) for (let d = c + 1; d <= 14; d++) seen.add(comboIndex([a, b, c, d]));
    expect(seen.size).toBe(1001);
  });
});

describe('seeding', () => {
  it('worst record gets seed 1', () => {
    const seeds = seedLottery(distinctEntries(), new Rng(1));
    expect(seeds.map((s) => s.teamId)).toEqual(distinctEntries().map((e) => e.teamId));
    expect(seeds.map((s) => s.combos)).toEqual([...LOTTERY_COMBOS]);
  });

  it('ties split combos evenly; the odd combo goes to the drawing winner', () => {
    const e = distinctEntries();
    // Seeds 4, 5, 6 tied: 125 + 105 + 90 = 320 → 107, 107, 106.
    for (const i of [3, 4, 5]) e[i] = { ...e[i]!, wins: 22, losses: 60 };
    const seeds = seedLottery(e, new Rng(7));
    const tied = seeds.slice(3, 6);
    expect(tied.map((s) => s.combos)).toEqual([107, 107, 106]);
    expect(new Set(tied.map((s) => s.teamId))).toEqual(new Set(['T4', 'T5', 'T6']));
    expect(seeds.reduce((a, s) => a + s.combos, 0)).toBe(1000);
  });

  it('compares records exactly (cross-multiplied), not as rounded percentages', () => {
    const e = distinctEntries();
    // 10-40 and 12-48 are both .200 — tied despite different games played — and still the two worst.
    e[0] = { teamId: 'T1', wins: 10, losses: 40 };
    e[1] = { teamId: 'T2', wins: 12, losses: 48 };
    const seeds = seedLottery(e, new Rng(3));
    expect(seeds[0]!.combos).toBe(140);
    expect(seeds[1]!.combos).toBe(140);
    expect(new Set([seeds[0]!.teamId, seeds[1]!.teamId])).toEqual(new Set(['T1', 'T2']));
  });

  it('rejects anything but 14 teams', () => {
    expect(() => seedLottery(distinctEntries().slice(0, 13), new Rng(1))).toThrow(RangeError);
  });
});

describe('exact odds table', () => {
  const P = lotteryOddsTable(LOTTERY_COMBOS);
  const pct = (p: number) => Math.round(p * 1000) / 10;

  it('#1 pick odds equal combos / 1000', () => {
    LOTTERY_COMBOS.forEach((c, seed) => expect(P[seed]![0]).toBeCloseTo(c / 1000, 12));
  });

  it('matches the official per-pick odds for the worst seed', () => {
    expect(P[0]!.slice(0, 5).map(pct)).toEqual([14.0, 13.4, 12.7, 12.0, 47.9]);
  });

  it('matches the official top-4 odds', () => {
    // Published figures mix "sum of rounded per-pick odds" (seed 7: 31.9) with
    // "rounded exact total" (seed 8: 26.3), so allow just over half a rounding step.
    const official = [52.1, 52.1, 52.1, 48.1, 42.1, 37.2, 31.9, 26.3, 20.3, 13.9, 9.4, 7.1, 4.8, 2.4];
    official.forEach((o, seed) => {
      const top4 = P[seed]!.slice(0, 4).reduce((a, b) => a + b, 0) * 100;
      expect(Math.abs(top4 - o)).toBeLessThanOrEqual(0.06);
    });
  });

  it('worst team falls no lower than 5th (47.9%); seed N no lower than N+4', () => {
    expect(pct(P[0]![4]!)).toBe(47.9);
    for (let seed = 0; seed < 14; seed++) {
      for (let pick = seed + 5; pick < 14; pick++) expect(P[seed]![pick]).toBe(0);
    }
  });

  it('is doubly stochastic', () => {
    for (let i = 0; i < 14; i++) {
      expect(P[i]!.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      expect(P.reduce((a, row) => a + row[i]!, 0)).toBeCloseTo(1, 12);
    }
  });
});

describe('runDraftLottery', () => {
  it('produces a full 14-team order with 4 winners from the draw', () => {
    const r = runDraftLottery(distinctEntries(), new Rng(42));
    expect(r.order).toHaveLength(14);
    expect(new Set(r.order).size).toBe(14);
    const wins = r.draws.filter((d) => d.outcome === 'WIN');
    expect(wins.map((d) => d.teamId)).toEqual(r.order.slice(0, 4));
    // Picks 5–14 are the remaining teams by seed.
    const seedOf = new Map(r.seeds.map((s) => [s.teamId, s.seed]));
    const rest = r.order.slice(4).map((t) => seedOf.get(t)!);
    expect(rest).toEqual([...rest].sort((a, b) => a - b));
    for (const d of r.draws) {
      expect(d.balls).toEqual([...d.balls].sort((a, b) => a - b));
      expect(new Set(d.balls).size).toBe(4);
    }
  });

  it('records redraws for the unassigned combination and repeat winners', () => {
    let sawRedraw = false;
    for (let s = 0; s < 300 && !sawRedraw; s++) {
      const r = runDraftLottery(distinctEntries(), new Rng(s));
      for (const d of r.draws) {
        if (d.outcome === 'UNASSIGNED') expect(d.teamId).toBeNull();
        if (d.outcome === 'ALREADY_WON') {
          sawRedraw = true;
          expect(r.order.slice(0, 4)).toContain(d.teamId);
        }
      }
    }
    expect(sawRedraw).toBe(true);
  });

  it('is deterministic per seed', () => {
    expect(runDraftLottery(distinctEntries(), new Rng(9))).toEqual(runDraftLottery(distinctEntries(), new Rng(9)));
  });

  it('Monte Carlo frequencies converge on the exact table', () => {
    const N = 20000;
    const rng = new Rng(2027);
    const first = new Array<number>(14).fill(0);
    const top4Seed1 = { n: 0 };
    for (let i = 0; i < N; i++) {
      const r = runDraftLottery(distinctEntries(), rng);
      first[Number(r.order[0]!.slice(1)) - 1]!++;
      if (r.order.slice(0, 4).includes('T1')) top4Seed1.n++;
    }
    LOTTERY_COMBOS.forEach((c, i) => expect(Math.abs(first[i]! / N - c / 1000)).toBeLessThan(0.01));
    expect(Math.abs(top4Seed1.n / N - 0.521)).toBeLessThan(0.015);
  });
});

describe('non-lottery order', () => {
  it('orders worst to best and breaks ties by drawing', () => {
    const teams: StandingsEntry[] = [
      { teamId: 'A', wins: 60, losses: 22 },
      { teamId: 'B', wins: 45, losses: 37 },
      { teamId: 'C', wins: 45, losses: 37 },
      { teamId: 'D', wins: 50, losses: 32 },
    ];
    const order = nonLotteryOrder(teams, new Rng(5));
    expect(order[0] === 'B' || order[0] === 'C').toBe(true);
    expect(order.slice(2)).toEqual(['D', 'A']);
  });

  it('firstRoundOrder appends playoff teams after the lottery', () => {
    const lot = runDraftLottery(distinctEntries(), new Rng(1));
    const playoff: StandingsEntry[] = Array.from({ length: 16 }, (_, i) => ({
      teamId: `P${i}`,
      wins: 60 - i,
      losses: 22 + i,
    }));
    const order = firstRoundOrder(lot, playoff, new Rng(1));
    expect(order).toHaveLength(30);
    expect(order.slice(0, 14)).toEqual(lot.order);
    expect(order[14]).toBe('P15');
    expect(order[29]).toBe('P0');
  });
});
