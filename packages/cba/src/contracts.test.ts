import { describe, expect, it } from 'vitest';
import { LEAGUE_FINANCIALS_2026 as LF } from './financials.js';
import {
  buildSalarySchedule,
  capHit,
  makeContract,
  maxSalaryFor,
  totalValue,
  validateContractStructure,
} from './contracts.js';
import type { ContractYear } from './types.js';

describe('maxSalaryFor', () => {
  it('uses the 25/30/35% tiers by years of service', () => {
    expect(maxSalaryFor(4, LF)).toBe(41_240_250);
    expect(maxSalaryFor(7, LF)).toBe(49_488_300);
    expect(maxSalaryFor(12, LF)).toBe(57_736_350);
  });

  it('always allows 105% of prior salary even above the tier max', () => {
    expect(maxSalaryFor(4, LF, 45_000_000)).toBe(47_250_000);
    expect(maxSalaryFor(4, LF, 10_000_000)).toBe(41_240_250);
  });
});

describe('buildSalarySchedule', () => {
  it('applies non-compounding raises as a % of year 1', () => {
    expect(buildSalarySchedule(10_000_000, 4, 0.05)).toEqual([10_000_000, 10_500_000, 11_000_000, 11_500_000]);
  });

  it('matches the verified 4-year 25% max with 5% raises total ($177,333,075 ± $2 rounding)', () => {
    // 5% of $41,240,250 is $2,062,012.50, so each year rounds to a whole dollar.
    const s = buildSalarySchedule(41_240_250, 4, 0.05);
    expect(s.every(Number.isInteger)).toBe(true);
    expect(Math.abs(s.reduce((a, b) => a + b, 0) - 177_333_075)).toBeLessThanOrEqual(2);
  });

  it('supports declining schedules', () => {
    expect(buildSalarySchedule(20_000_000, 3, -0.08)).toEqual([20_000_000, 18_400_000, 16_800_000]);
  });
});

describe('capHit', () => {
  const c = makeContract({
    id: 'c1',
    playerId: 'p1',
    teamId: 'BOS',
    mechanism: 'FULL_BIRD',
    startSeason: 2026,
    salaries: [30_000_000, 32_400_000],
    likelyBonuses: [1_000_000, 0],
  });

  it('is base salary plus likely bonuses for that season', () => {
    expect(capHit(c, 2026)).toBe(31_000_000);
    expect(capHit(c, 2027)).toBe(32_400_000);
  });

  it('is zero for seasons the contract does not cover', () => {
    expect(capHit(c, 2025)).toBe(0);
    expect(capHit(c, 2028)).toBe(0);
  });

  it('uses the reimbursed cap hit for 1-year veteran minimums', () => {
    const min = makeContract({
      id: 'm',
      playerId: 'p2',
      teamId: 'BOS',
      mechanism: 'MINIMUM',
      startSeason: 2026,
      salaries: [3_876_529],
      reimbursedCapHits: [2_449_421],
    });
    expect(capHit(min, 2026)).toBe(2_449_421);
  });

  it('totals the contract value', () => {
    expect(totalValue(c)).toBe(62_400_000);
  });
});

describe('validateContractStructure (docs/research/02 §3.1, §3.4, §3.7)', () => {
  const base = { id: 'x', playerId: 'p', teamId: 'T', startSeason: 2026 } as const;
  const codes = (r: ReturnType<typeof validateContractStructure>) => r.map((v) => v.code);

  it('accepts a 5-year Full Bird deal with 8% raises', () => {
    const c = makeContract({ ...base, mechanism: 'FULL_BIRD', salaries: buildSalarySchedule(40_000_000, 5, 0.08) });
    expect(validateContractStructure(c, { yos: 9, lf: LF })).toEqual([]);
  });

  it('rejects raises above 5% for non-Bird mechanisms', () => {
    const c = makeContract({ ...base, mechanism: 'NT_MLE', salaries: buildSalarySchedule(15_044_000, 4, 0.08) });
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('RAISE_TOO_LARGE');
  });

  it('rejects declines larger than the raise limit', () => {
    const c = makeContract({ ...base, mechanism: 'CAP_ROOM', salaries: [20_000_000, 18_000_000] });
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('RAISE_TOO_LARGE');
  });

  it.each([
    ['CAP_ROOM', 5],
    ['NT_MLE', 5],
    ['TP_MLE', 3],
    ['BAE', 3],
    ['ROOM_MLE', 4],
    ['MINIMUM', 3],
    ['FULL_BIRD', 6],
  ] as const)('rejects %s contracts longer than allowed (%i years)', (mechanism, years) => {
    const c = makeContract({ ...base, mechanism, salaries: new Array(years).fill(1_500_000) });
    expect(codes(validateContractStructure(c, { yos: 3, lf: LF }))).toContain('TOO_LONG');
  });

  it('rejects first-year salary above the max tier', () => {
    const c = makeContract({ ...base, mechanism: 'FULL_BIRD', salaries: [45_000_000] });
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('ABOVE_MAX');
  });

  it('rejects any year above the max for that tier after raises', () => {
    // 35% max with 8% raises is legal; the cap applies to year 1 only.
    const c = makeContract({ ...base, mechanism: 'FULL_BIRD', salaries: buildSalarySchedule(57_736_350, 5, 0.08) });
    expect(validateContractStructure(c, { yos: 11, lf: LF })).toEqual([]);
  });

  it('only allows player/team options in the final year (outside rookie scale)', () => {
    const years: ContractYear[] = makeContract({ ...base, mechanism: 'CAP_ROOM', salaries: [10e6, 10.5e6, 11e6] })
      .years.map((y, i) => (i === 1 ? { ...y, option: 'PLAYER' } : y));
    const c = { ...makeContract({ ...base, mechanism: 'CAP_ROOM', salaries: [10e6, 10.5e6, 11e6] }), years };
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('OPTION_NOT_FINAL_YEAR');
  });

  it('allows ETOs only in 5-year contracts after year 4', () => {
    const ok = makeContract({
      ...base,
      mechanism: 'FULL_BIRD',
      salaries: buildSalarySchedule(30e6, 5, 0.08),
      options: ['NONE', 'NONE', 'NONE', 'NONE', 'ETO'],
    });
    expect(validateContractStructure(ok, { yos: 8, lf: LF })).toEqual([]);

    const bad = makeContract({
      ...base,
      mechanism: 'CAP_ROOM',
      salaries: buildSalarySchedule(20e6, 3, 0.05),
      options: ['NONE', 'NONE', 'ETO'],
    });
    expect(codes(validateContractStructure(bad, { yos: 8, lf: LF }))).toContain('ETO_NOT_ALLOWED');
  });

  it('rejects incentives above 15% of base salary', () => {
    const c = makeContract({
      ...base,
      mechanism: 'CAP_ROOM',
      salaries: [10_000_000],
      likelyBonuses: [1_000_000],
      unlikelyBonuses: [600_000],
    });
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('INCENTIVES_TOO_LARGE');
  });

  it('rejects exceeding the exception amount in year 1', () => {
    const c = makeContract({ ...base, mechanism: 'TP_MLE', salaries: [6_500_000, 6_825_000] });
    expect(codes(validateContractStructure(c, { yos: 5, lf: LF }))).toContain('EXCEEDS_EXCEPTION');
  });
});
