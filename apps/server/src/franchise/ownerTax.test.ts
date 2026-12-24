import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openSaveDb, team, season, leagueFinancials, teamApronHistory, type SaveHandle } from '@nba/schema';
import { financialsRowFor } from '../draft/testFixture.js';
import { checkOwnerSpendingConstraint, ensureFranchiseOwners } from './ownerService.js';

let save: SaveHandle;
afterEach(() => save?.close());
function fixture() {
  save = openSaveDb(':memory:');
  save.db.insert(team).values({ id: 'GSW', abbrev: 'GSW', city: 'Golden State', name: 'Fog', conference: 'WEST', division: 'PACIFIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
  save.db.insert(season).values({ season: 2026, phase: 'OFFSEASON_LATE' }).run();
  save.db.insert(leagueFinancials).values({ ...financialsRowFor(2026, []), tax: 200_428_000, taxBracketSize: 6_064_000 }).run();
  ensureFranchiseOwners(save);
}
describe('owner tax uses saved canonical authority', () => {
  it.each([
    [200_428_000, 0, 0], [206_492_000, 6_064_000, 18_192_000],
    [212_556_000, 13_644_000, 37_900_000], [218_620_000, 34_868_000, 71_252_000],
    [224_684_000, 63_672_000, 112_184_000], [224_684_001, 63_672_005, 112_184_007],
  ])('payroll %i has literal standard/repeater bills', (payroll, standard, repeater) => {
    fixture();
    expect(checkOwnerSpendingConstraint(save, 'GSW', payroll, 2026).taxEstimated).toBe(standard);
    for (const year of [2022, 2023, 2025]) save.db.insert(teamApronHistory).values({ teamId: 'GSW', season: year, status: 'TAX', teamSalary: 201_000_000, taxLine: 200_000_000, apron1: 210_000_000, apron2: 220_000_000, measuredDate: `${year + 1}-04-15` }).run();
    expect(checkOwnerSpendingConstraint(save, 'GSW', payroll, 2026).taxEstimated).toBe(repeater);
  });
  it('honors saved rates rather than hardcoded rates and rejects absent authority', () => {
    fixture();
    save.db.update(leagueFinancials).set({ taxRates: { standard: [2, 3, 4, 5], repeater: [4, 5, 6, 7] } }).where(eq(leagueFinancials.season, 2026)).run();
    expect(checkOwnerSpendingConstraint(save, 'GSW', 206_492_000, 2026).taxEstimated).toBe(12_128_000);
    expect(() => checkOwnerSpendingConstraint(save, 'GSW', 1, 2027)).toThrow(/financial/i);
  });
});
