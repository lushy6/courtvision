import { describe, expect, it } from 'vitest';
import { makeContract } from './contracts.js';
import { tradeSalaryFigures } from './tradeSalary.js';

const contract = { ...makeContract({ id: 'c', playerId: 'P', teamId: 'A', mechanism: 'CAP_ROOM', startSeason: 2026, salaries: [10_000_000, 20_000_000] }), tradeKickerPct: .15 };
const tradeBonus = { remainingBase: 25_000_000, waivedAmount: 0, earned: false, eligibleSeasons: [2026, 2027], currentMaxSalary: 40_000_000 };
describe('trade salary figures', () => {
  it('allocates kicker by protected percentage, charges sender cash and receiver salary, leaves outgoing matching unchanged', () => {
    const r = tradeSalaryFigures({ contract, tradeBonus }, 2026, '2026-12-01');
    expect(r).toMatchObject({ outgoing: 10_000_000, incoming: 11_875_000, salaryOutgoing: 10_000_000, salaryIncoming: 11_875_000, bonusPayable: 3_750_000, bonusAllocationBySeason: { 2026: 1_875_000, 2027: 1_875_000 } });
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, waivedAmount: 1_750_000 } }, 2026, '2026-12-01')).toMatchObject({ incoming: 11_000_000, bonusPayable: 2_000_000 });
  });
  it('clips the entire bonus to current maximum headroom and rejects missing/invalid term inputs', () => {
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, currentMaxSalary: 11_000_000 } }, 2026, '2026-12-01')).toMatchObject({ incoming: 11_000_000, bonusPayable: 2_000_000 });
    expect(tradeSalaryFigures({ contract }, 2026, '2026-12-01')).toHaveProperty('unavailable');
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, eligibleSeasons: [2027] } }, 2026, '2026-12-01')).toHaveProperty('unavailable');
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, waivedAmount: 4_000_000 } }, 2026, '2026-12-01')).toHaveProperty('unavailable');
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, earned: true } }, 2026, '2026-12-01')).toMatchObject({ incoming: 10_000_000, bonusPayable: 0 });
  });
  it('weights partial guarantees by percentage, excludes unexercised option term, handles zero protection', () => {
    const partial = { ...contract, years: contract.years.map((y, i) => i === 1 ? { ...y, guarantee: { type: 'PARTIAL' as const, amount: 10_000_000 } } : y) };
    expect(tradeSalaryFigures({ contract: partial, tradeBonus }, 2026, '2026-12-01')).toMatchObject({ bonusAllocationBySeason: { 2026: 2_500_000, 2027: 1_250_000 } });
    expect(tradeSalaryFigures({ contract, tradeBonus: { ...tradeBonus, remainingBase: 5_000_000, eligibleSeasons: [2026] } }, 2026, '2026-12-01')).toMatchObject({ bonusAllocationBySeason: { 2026: 750_000 } });
    const none = { ...contract, years: contract.years.map(y => ({ ...y, guarantee: { type: 'NONE' as const, amount: 0 } })) };
    expect(tradeSalaryFigures({ contract: none, tradeBonus }, 2026, '2026-12-01')).toMatchObject({ bonusAllocationBySeason: { 2026: 3_750_000, 2027: 0 } });
  });
  it('uses poison-pill average solely for acquiring matching before extension starts', () => {
    const rookie = makeContract({ id: 'r', playerId: 'P', teamId: 'A', type: 'ROOKIE_EXTENSION', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2026, salaries: [8_000_000, 20_000_000, 22_000_000] });
    const poisonPill = { signedOn: '2026-10-01', originalLastSeason: 2026, extensionSalaries: [{ season: 2027, salary: 20_000_000 }, { season: 2028, salary: 22_000_000 }] };
    expect(tradeSalaryFigures({ contract: rookie, poisonPill }, 2026, '2026-12-01')).toMatchObject({ outgoing: 8_000_000, incoming: 50_000_000 / 3, salaryIncoming: 8_000_000 });
    expect(tradeSalaryFigures({ contract: rookie, poisonPill }, 2027, '2027-07-01')).toMatchObject({ outgoing: 20_000_000, incoming: 20_000_000 });
    expect(tradeSalaryFigures({ contract: rookie, poisonPill }, 2026, '2026-09-30')).toMatchObject({incoming:8_000_000});
    expect(tradeSalaryFigures({ contract: rookie, poisonPill }, 2026, '2027-06-30')).toMatchObject({incoming:50_000_000/3});
    expect(tradeSalaryFigures({ contract: rookie, poisonPill: {...poisonPill,signedOn:'2026-02-30'} }, 2026, '2026-12-01')).toHaveProperty('unavailable');
    expect(tradeSalaryFigures({ contract: rookie }, 2026, '2026-12-01')).toHaveProperty('unavailable');
    expect(tradeSalaryFigures({ contract: rookie, poisonPill: { ...poisonPill, extensionSalaries: [] } }, 2026, '2026-12-01')).toHaveProperty('unavailable');
  });
});
