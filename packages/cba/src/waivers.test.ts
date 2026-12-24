import { Rng } from '@nba/core';
import { describe, expect, it } from 'vitest';
import { buildLeagueCalendar } from './calendar.js';
import { makeContract } from './contracts.js';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import { minSalary } from './minimums.js';
import type { Contract, SigningMechanism } from './types.js';
import {
  guaranteedRemaining,
  setOffAmount,
  validateWaiverClaim,
  waivePlayer,
  waiverPriority,
  type ClaimTeamState,
} from './waivers.js';

const CAL = buildLeagueCalendar(2026);

function contract(salaries: number[], opts: { mechanism?: SigningMechanism; nonGuaranteedFrom?: number } = {}): Contract {
  const c = makeContract({
    id: 'c',
    playerId: 'P',
    teamId: 'TM',
    mechanism: opts.mechanism ?? 'CAP_ROOM',
    startSeason: 2026,
    salaries,
  });
  if (opts.nonGuaranteedFrom === undefined) return c;
  const from = opts.nonGuaranteedFrom;
  return {
    ...c,
    years: c.years.map((y, i) => (i >= from ? { ...y, guarantee: { type: 'NONE' as const, amount: 0 } } : y)),
  };
}

describe('guaranteedRemaining', () => {
  it('fully guaranteed years are all owed', () => {
    expect(guaranteedRemaining(contract([10e6, 11e6, 12e6]), '2026-11-15', CAL)).toEqual([
      { season: 2026, amount: 10e6 },
      { season: 2027, amount: 11e6 },
      { season: 2028, amount: 12e6 },
    ]);
  });

  it('a non-guaranteed deal is free to cut until Jan 7, then fully guaranteed for the season', () => {
    const c = contract([2e6, 2.2e6], { nonGuaranteedFrom: 0 });
    expect(guaranteedRemaining(c, '2027-01-07', CAL)).toEqual([]);
    expect(guaranteedRemaining(c, '2027-01-08', CAL)).toEqual([{ season: 2026, amount: 2e6 }]);
  });
});

describe('waivePlayer', () => {
  const c = contract([20e6, 21e6, 22e6]);

  it('without stretch, owed salary stays on the books season by season', () => {
    const r = waivePlayer(c, '2026-11-15', CAL, LF, { stretch: false, existingDeadMoney: [] });
    expect(r.deadMoney.map((d) => [d.season, d.amount, d.stretched ?? false])).toEqual([
      [2026, 20e6, false],
      [2027, 21e6, false],
      [2028, 22e6, false],
    ]);
    expect(r.totalOwed).toBe(63e6);
  });

  it('stretched by Aug 31: all 3 seasons spread over 2×3+1 = 7', () => {
    const r = waivePlayer(c, '2026-08-31', CAL, LF, { stretch: true, existingDeadMoney: [] });
    expect(r.deadMoney).toHaveLength(7);
    expect(r.deadMoney.every((d) => d.stretched)).toBe(true);
    expect(r.deadMoney[0]!.season).toBe(2026);
    expect(r.deadMoney[6]!.season).toBe(2032);
    expect(r.deadMoney.reduce((a, d) => a + d.amount, 0)).toBe(63e6);
    expect(r.deadMoney[1]!.amount).toBe(9e6);
  });

  it('stretched after Aug 31: current season counts normally, 2 future seasons over 5', () => {
    const r = waivePlayer(c, '2026-09-01', CAL, LF, { stretch: true, existingDeadMoney: [] });
    expect(r.deadMoney[0]).toMatchObject({ season: 2026, amount: 20e6 });
    expect(r.deadMoney[0]!.stretched).toBeUndefined();
    const stretched = r.deadMoney.filter((d) => d.stretched);
    expect(stretched.map((d) => d.season)).toEqual([2027, 2028, 2029, 2030, 2031]);
    expect(stretched.reduce((a, d) => a + d.amount, 0)).toBe(43e6);
  });

  it('stretched dead money in a season may not exceed 15% of the cap', () => {
    const existing = [{ season: 2027, amount: 20e6, stretched: true }];
    const r = waivePlayer(c, '2026-09-01', CAL, LF, { stretch: true, existingDeadMoney: existing });
    // 20M + 8.6M = 28.6M > 24.74M (15% of 164.961M).
    expect(r.legal).toBe(false);
    expect(r.violations[0]!.code).toBe('STRETCH_LIMIT');
  });
});

describe('set-off', () => {
  it('half the difference between the new salary and the YOS minimum, capped at what is owed', () => {
    const min = minSalary(5, LF);
    expect(setOffAmount(min, 5, LF, 10e6)).toBe(0);
    expect(setOffAmount(min + 2e6, 5, LF, 10e6)).toBe(1e6);
    expect(setOffAmount(40e6, 5, LF, 5e6)).toBe(5e6);
  });
});

describe('waiver priority', () => {
  const prev = [
    { teamId: 'A', wins: 20, losses: 62 },
    { teamId: 'B', wins: 50, losses: 32 },
  ];
  const cur = [
    { teamId: 'A', wins: 12, losses: 4 },
    { teamId: 'B', wins: 3, losses: 13 },
  ];
  it("uses last season's standings until Nov 30", () => {
    expect(waiverPriority(cur, prev, '2026-11-29', CAL, new Rng(1))).toEqual(['A', 'B']);
    expect(waiverPriority(cur, prev, '2026-11-30', CAL, new Rng(1))).toEqual(['B', 'A']);
  });
});

describe('validateWaiverClaim', () => {
  const books = (payroll: number, n = 13) => ({
    contracts: Array.from({ length: n }, (_, i) =>
      makeContract({
        id: `f${i}`,
        playerId: `fp${i}`,
        teamId: 'CL',
        mechanism: 'CAP_ROOM',
        startSeason: 2026,
        salaries: [Math.floor(payroll / n) + (i === 0 ? payroll % n : 0)],
      }),
    ),
    capHolds: [],
    deadMoney: [],
  });
  const claimer = (payroll: number, over: Partial<ClaimTeamState> = {}): ClaimTeamState => ({
    teamId: 'CL',
    books: books(payroll),
    hardCap: 'NONE',
    tpes: [],
    ...over,
  });
  const ctx = { date: '2026-12-01', season: 2026, lf: LF, calendar: CAL };

  it('cap room absorbs the contract', () => {
    expect(validateWaiverClaim(contract([10e6]), claimer(150e6), ctx)).toMatchObject({ legal: true, mechanism: 'CAP_ROOM' });
  });

  it('a minimum contract can always be claimed with the minimum exception', () => {
    const min = contract([minSalary(3, LF)], { mechanism: 'MINIMUM' });
    expect(validateWaiverClaim(min, claimer(200e6), ctx)).toMatchObject({ legal: true, mechanism: 'MINIMUM' });
  });

  it('over the cap, the smallest TPE that fits is used', () => {
    const tpes = [
      { id: 'big', amount: 20e6, createdSeason: 2026, expiresOn: '2027-02-01' },
      { id: 'small', amount: 9.9e6, createdSeason: 2026, expiresOn: '2027-02-01' },
      { id: 'tiny', amount: 5e6, createdSeason: 2026, expiresOn: '2027-02-01' },
    ];
    expect(validateWaiverClaim(contract([10e6]), claimer(180e6, { tpes }), ctx)).toMatchObject({ mechanism: 'TPE', tpeId: 'small' });
  });

  it('above the 1st apron a prior-year TPE cannot be used; above the 2nd none can', () => {
    const old = [{ id: 'old', amount: 20e6, createdSeason: 2025, expiresOn: '2027-02-01' }];
    expect(validateWaiverClaim(contract([10e6]), claimer(205e6, { tpes: old }), ctx).violations[0]!.code).toBe(
      'NO_ABSORPTION_MECHANISM',
    );
    const fresh = [{ id: 'new', amount: 20e6, createdSeason: 2026, expiresOn: '2027-07-01' }];
    expect(validateWaiverClaim(contract([10e6]), claimer(205e6, { tpes: fresh }), ctx).legal).toBe(true);
    expect(validateWaiverClaim(contract([10e6]), claimer(215e6, { tpes: fresh }), ctx).legal).toBe(false);
  });

  it('roster must have room', () => {
    const full = { ...claimer(100e6), books: books(100e6, 15) };
    expect(validateWaiverClaim(contract([5e6]), full, ctx).violations.map((v) => v.code)).toContain('ROSTER_OVER_MAX');
  });
});
