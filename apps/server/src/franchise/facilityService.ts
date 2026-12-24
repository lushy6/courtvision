import { and, eq } from 'drizzle-orm';
import { expenseLedger, facility, owner, team, teamFinanceSeason, type SaveHandle } from '@nba/schema';
import type { FacilityType } from '@nba/schema/enums';
import type { IsoDate } from '@nba/core';
import { ensureFranchiseOwners, getOwner } from './ownerService.js';
import type { FacilityUpgradeResult } from './types.js';

export const FACILITY_UPKEEP_TABLE: Record<FacilityType, Record<number, number>> = {
  ARENA: { 1: 8_000_000, 2: 10_000_000, 3: 13_000_000, 4: 17_000_000, 5: 25_000_000 },
  PRACTICE_FACILITY: { 1: 1_500_000, 2: 2_500_000, 3: 4_000_000, 4: 6_000_000, 5: 9_000_000 },
  SPORTS_SCIENCE_MEDICAL: { 1: 1_000_000, 2: 2_000_000, 3: 3_500_000, 4: 5_500_000, 5: 8_000_000 },
  ANALYTICS_DEPT: { 1: 500_000, 2: 1_200_000, 3: 2_500_000, 4: 4_500_000, 5: 7_000_000 },
  SCOUTING_NCAA: { 1: 800_000, 2: 1_500_000, 3: 3_000_000, 4: 5_000_000, 5: 7_500_000 },
  SCOUTING_EUROPE: { 1: 600_000, 2: 1_200_000, 3: 2_500_000, 4: 4_000_000, 5: 6_000_000 },
  SCOUTING_ROW: { 1: 400_000, 2: 800_000, 3: 1_800_000, 4: 3_000_000, 5: 5_000_000 },
  SCOUTING_PRO: { 1: 500_000, 2: 1_000_000, 3: 2_000_000, 4: 3_500_000, 5: 5_500_000 },
  G_LEAGUE_AFFILIATE: { 1: 2_000_000, 2: 3_500_000, 3: 5_500_000, 4: 8_000_000, 5: 12_000_000 },
};

export const FACILITY_UPGRADE_COST_TABLE: Record<FacilityType, Record<number, number>> = {
  ARENA: { 2: 80_000_000, 3: 200_000_000, 4: 400_000_000, 5: 1_200_000_000 },
  PRACTICE_FACILITY: { 2: 15_000_000, 3: 40_000_000, 4: 80_000_000, 5: 150_000_000 },
  SPORTS_SCIENCE_MEDICAL: { 2: 5_000_000, 3: 15_000_000, 4: 35_000_000, 5: 75_000_000 },
  ANALYTICS_DEPT: { 2: 3_000_000, 3: 10_000_000, 4: 25_000_000, 5: 50_000_000 },
  SCOUTING_NCAA: { 2: 4_000_000, 3: 12_000_000, 4: 28_000_000, 5: 60_000_000 },
  SCOUTING_EUROPE: { 2: 3_000_000, 3: 8_000_000, 4: 20_000_000, 5: 45_000_000 },
  SCOUTING_ROW: { 2: 2_000_000, 3: 6_000_000, 4: 15_000_000, 5: 35_000_000 },
  SCOUTING_PRO: { 2: 2_500_000, 3: 7_500_000, 4: 18_000_000, 5: 40_000_000 },
  G_LEAGUE_AFFILIATE: { 2: 10_000_000, 3: 25_000_000, 4: 50_000_000, 5: 100_000_000 },
};

export const STANDARD_FACILITIES: FacilityType[] = [
  'ARENA',
  'PRACTICE_FACILITY',
  'SPORTS_SCIENCE_MEDICAL',
  'ANALYTICS_DEPT',
  'SCOUTING_NCAA',
];

/**
 * Ensures standard facilities exist for all franchises (MASTER_SPEC M5, R1 §3).
 */
export function ensureFranchiseFacilities(save: SaveHandle): void {
  const existing = new Set(
    save.db
      .select({ teamId: facility.teamId, type: facility.type })
      .from(facility)
      .all()
      .map((f) => `${f.teamId}:${f.type}`),
  );

  const teams = save.db.select().from(team).all();

  for (const t of teams) {
    for (const facType of STANDARD_FACILITIES) {
      const id = `fac-${t.id}-${facType}`;
      if (existing.has(`${t.id}:${facType}`)) continue;

      const baseTier = 3;
      const upkeep = FACILITY_UPKEEP_TABLE[facType][baseTier] ?? 2_000_000;

      save.db
        .insert(facility)
        .values({
          id,
          teamId: t.id,
          type: facType,
          tier: baseTier,
          annualUpkeep: upkeep,
          upgradeInProgress: false,
        })
        .run();
    }
  }
}

/**
 * Returns all facilities for a team and the total annual upkeep budget.
 */
export function getFacilities(
  save: SaveHandle,
  teamId: string,
): { facilities: (typeof facility.$inferSelect)[]; totalAnnualUpkeep: number } {
  const list = save.db.select().from(facility).where(eq(facility.teamId, teamId)).all();

  const totalAnnualUpkeep = list.reduce((sum, f) => sum + f.annualUpkeep, 0);
  return { facilities: list, totalAnnualUpkeep };
}

/**
 * GM requests a facility upgrade from the Owner (R1 §3.2 Facility Request).
 * Evaluates cash reserves, owner personality, and patience.
 */
export function requestFacilityUpgrade(
  save: SaveHandle,
  teamId: string,
  facilityType: FacilityType,
  date: IsoDate,
): FacilityUpgradeResult {
  ensureFranchiseOwners(save);
  ensureFranchiseFacilities(save);
  const o = getOwner(save, teamId);
  const { facilities } = getFacilities(save, teamId);
  const target = facilities.find((f) => f.type === facilityType);

  if (!target) {
    throw new Error(`Facility ${facilityType} not found for team ${teamId}`);
  }

  if (target.tier >= 5) {
    return {
      approved: false,
      reason: `${facilityType} is already at the maximum tier (5).`,
      previousTier: target.tier,
      newTier: target.tier,
      cost: 0,
      remainingCashReserves: o.cashReserves,
    };
  }

  const nextTier = target.tier + 1;
  const cost = FACILITY_UPGRADE_COST_TABLE[facilityType][nextTier] ?? 20_000_000;

  if (o.cashReserves < cost) {
    return {
      approved: false,
      reason: `Insufficient cash reserves ($${(o.cashReserves / 1e6).toFixed(1)}M) for upgrade cost ($${(cost / 1e6).toFixed(1)}M).`,
      previousTier: target.tier,
      newTier: target.tier,
      cost,
      remainingCashReserves: o.cashReserves,
    };
  }

  // Evaluate Owner Approval based on personality and patience
  let approvalScore = 50;

  // Personality modifiers
  switch (o.personality) {
    case 'WIN_NOW_SPENDER':
      if (facilityType === 'ARENA' || facilityType === 'PRACTICE_FACILITY') approvalScore += 25;
      break;
    case 'BRAND_BUILDER':
      if (facilityType === 'ARENA') approvalScore += 30;
      break;
    case 'PATIENT_BUILDER':
      if (facilityType === 'PRACTICE_FACILITY' || facilityType === 'SCOUTING_NCAA' || facilityType === 'SPORTS_SCIENCE_MEDICAL') approvalScore += 25;
      break;
    case 'PENNY_PINCHER':
      approvalScore -= 30;
      break;
  }

  // Frugality penalty
  approvalScore -= (o.frugality - 50) * 0.4;
  // Patience bonus (patient owners are willing to invest long term)
  approvalScore += (o.patience - 50) * 0.2;

  if (approvalScore < 50) {
    return {
      approved: false,
      reason: `Ownership declined the request based on current financial prudence and organizational priorities (approval score: ${approvalScore.toFixed(0)}/100).`,
      previousTier: target.tier,
      newTier: target.tier,
      cost,
      remainingCashReserves: o.cashReserves,
    };
  }

  // Approved! Deduct cash and upgrade
  const newCash = o.cashReserves - cost;
  const newUpkeep = FACILITY_UPKEEP_TABLE[facilityType][nextTier] ?? target.annualUpkeep;

  save.db
    .update(owner)
    .set({ cashReserves: newCash })
    .where(eq(owner.teamId, teamId))
    .run();

  save.db
    .update(facility)
    .set({
      tier: nextTier,
      annualUpkeep: newUpkeep,
      targetTier: null,
      upgradeInProgress: false,
    })
    .where(eq(facility.id, target.id))
    .run();

  return {
    approved: true,
    reason: `Ownership approved the ${facilityType} upgrade to Tier ${nextTier}.`,
    previousTier: target.tier,
    newTier: nextTier,
    cost,
    remainingCashReserves: newCash,
  };
}

/**
 * Deducts annual facility upkeep from the owner's cash reserves at season rollover.
 */
export function deductAnnualFacilityUpkeep(save: SaveHandle, teamId: string, endingSeason: number, date: IsoDate): number {
  if (!save.sqlite.inTransaction) throw new Error('Facility upkeep requires the rollover transaction.');
  const id = `facility-upkeep-${endingSeason}-${teamId}`;
  const prior = save.db.select().from(expenseLedger).where(eq(expenseLedger.id, id)).get();
  if (prior) return prior.amount;
  const { facilities, totalAnnualUpkeep } = getFacilities(save, teamId);
  // Legacy saves without committed facilities have no maintenance bill to invent.
  if (!facilities.length) return 0;
  ensureFranchiseOwners(save);
  const o = getOwner(save, teamId);

  const newCash = Math.max(0, o.cashReserves - totalAnnualUpkeep);
  save.db
    .update(owner)
    .set({ cashReserves: newCash })
    .where(eq(owner.teamId, teamId))
    .run();
  save.db.insert(expenseLedger).values({ id, teamId, season: endingSeason, category: 'FACILITY_UPKEEP', amount: totalAnnualUpkeep, date,
    note: `Annual saved facility upkeep: ${facilities.map(f => `${f.id}=${f.annualUpkeep}`).sort().join(', ')}` }).run();
  const finance = save.db.select().from(teamFinanceSeason).where(and(eq(teamFinanceSeason.teamId, teamId), eq(teamFinanceSeason.season, endingSeason))).get();
  if (finance) save.db.update(teamFinanceSeason).set({ expenseTotal: finance.expenseTotal + totalAnnualUpkeep, operatingProfit: finance.operatingProfit - totalAnnualUpkeep })
    .where(and(eq(teamFinanceSeason.teamId, teamId), eq(teamFinanceSeason.season, endingSeason))).run();
  else save.db.insert(teamFinanceSeason).values({ teamId, season: endingSeason, revenueTotal: 0, expenseTotal: totalAnnualUpkeep, operatingProfit: -totalAnnualUpkeep,
    taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: 0, cashReceivedInTrades: 0 }).run();

  return totalAnnualUpkeep;
}
