import { LEAGUE_FINANCIALS_2026 as LF, capHit, minSalary, teamSalary } from '@nba/cba';
import { describe, expect, it } from 'vitest';
import type { BbrefContractRow } from '../parse/contracts.js';
import { buildContract, PARTIAL_GUARANTEE_ASSUMED } from './contracts.js';

const ctx = (yos = 5) => ({ teamId: 'BOS', season: 2026, lf: LF, yos });
const row = (over: Partial<BbrefContractRow>): BbrefContractRow => ({
  bbrefId: 'p01',
  name: 'P',
  kind: 'STANDARD',
  years: [],
  notes: [],
  trades: [],
  ...over,
});
const contractOf = (r: ReturnType<typeof buildContract>) => {
  if (r.kind !== 'CONTRACT') throw new Error('expected contract');
  return r.value;
};

describe('buildContract', () => {
  it('maps salaries, guarantees and options; current-season options are settled', () => {
    const c = contractOf(
      buildContract(
        row({
          years: [
            { season: 2026, amount: 10e6, option: 'TEAM', guarantee: 'FULL' },
            { season: 2027, amount: 11e6, option: 'NONE', guarantee: 'PARTIAL' },
            { season: 2028, amount: 12e6, option: 'PLAYER', guarantee: 'NONE' },
          ],
        }),
        ctx(),
      ),
    );
    expect(c.contract.years.map((y) => y.option)).toEqual(['NONE', 'NONE', 'PLAYER']);
    expect(c.contract.years.map((y) => y.guarantee)).toEqual([
      { type: 'FULL', amount: 10e6 },
      { type: 'PARTIAL', amount: 11e6 * PARTIAL_GUARANTEE_ASSUMED },
      { type: 'NONE', amount: 0 },
    ]);
    expect(c.quality.guarantee).toBe('DERIVED');
  });

  it('rookie-scale team options become ROOKIE_TEAM_OPTION', () => {
    const c = contractOf(
      buildContract(
        row({
          kind: 'ROOKIE_SCALE',
          years: [
            { season: 2026, amount: 5e6, option: 'NONE', guarantee: 'FULL' },
            { season: 2027, amount: 5.2e6, option: 'TEAM', guarantee: 'FULL' },
          ],
        }),
        ctx(1),
      ),
    );
    expect(c.contract.mechanism).toBe('ROOKIE_EXCEPTION');
    expect(c.contract.years[1]!.option).toBe('ROOKIE_TEAM_OPTION');
  });

  it('a 1-year veteran minimum at the 2-YOS figure is the reimbursed cap hit', () => {
    const c = contractOf(
      buildContract(row({ kind: 'MINIMUM', years: [{ season: 2026, amount: minSalary(2, LF), option: 'NONE', guarantee: 'FULL' }] }), ctx(19)),
    );
    expect(c.contract.years[0]!.baseSalary).toBe(minSalary(19, LF));
    expect(capHit(c.contract, 2026)).toBe(minSalary(2, LF));
  });

  it('two-way rows without figures get the two-way salary and do not count toward team salary', () => {
    const c = contractOf(buildContract(row({ kind: 'TWO_WAY' }), ctx(0)));
    expect(c.contract.type).toBe('TWO_WAY');
    expect(c.contract.years[0]!.baseSalary).toBe(LF.twoWaySalary);
    expect(c.quality.salary).toBe('DERIVED');
    expect(teamSalary({ contracts: [c.contract], capHolds: [], deadMoney: [] }, 2026, LF, { offseason: false })).toBe(0);
  });

  it('rows without figures default to the YOS minimum, pro-rated for 10-day deals', () => {
    expect(contractOf(buildContract(row({}), ctx(3))).contract.years[0]!.baseSalary).toBe(minSalary(3, LF));
    const ten = contractOf(buildContract(row({ kind: 'TEN_DAY' }), ctx(3))).contract.years[0]!.baseSalary;
    expect(ten).toBeLessThan(minSalary(3, LF) / 10);
  });

  it('recognises an exact exception amount signed this summer', () => {
    const c = contractOf(
      buildContract(
        row({ years: [{ season: 2026, amount: LF.ntMLE, option: 'NONE', guarantee: 'FULL' }], signed: { extension: false, date: '2026-07-06' } }),
        ctx(),
      ),
    );
    expect(c.contract.mechanism).toBe('NT_MLE');
    expect(c.quality.mechanism).toBe('DERIVED');
  });

  it('waived rows become dead money for the remaining seasons', () => {
    const r = buildContract(
      row({
        kind: 'WAIVED',
        years: [
          { season: 2025, amount: 1e6, option: 'NONE', guarantee: 'FULL' },
          { season: 2026, amount: 4e6, option: 'NONE', guarantee: 'FULL' },
          { season: 2027, amount: 4e6, option: 'NONE', guarantee: 'FULL' },
        ],
      }),
      ctx(),
    );
    expect(r).toEqual({
      kind: 'DEAD_MONEY',
      value: [
        { season: 2026, amount: 4e6, playerId: 'p01' },
        { season: 2027, amount: 4e6, playerId: 'p01' },
      ],
    });
  });
});
