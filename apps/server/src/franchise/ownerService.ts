import { isRepeaterTaxpayer, luxuryTax, taxHistoryFromApronHistory, type LeagueFinancials } from '@nba/cba';
import { seasonFinancials } from '../save/financials.js';
import { savedApronHistory } from '../offseason/apronHistory.js';
import { eq } from 'drizzle-orm';
import {
  boardConfidence,
  confidenceEvent,
  owner,
  team,
  type SaveHandle,
} from '@nba/schema';
import type { IsoDate } from '@nba/core';
import type { OwnerPersonality, SpendingAuthority } from '@nba/schema/enums';
import type { OwnerProfile, SpendingConstraintCheck } from './types.js';

interface SeedOwnerTemplate {
  personality: OwnerPersonality;
  spendingAuthority: SpendingAuthority;
  patience: number;
  meddling: number;
  winNowPressure: number;
  frugality: number;
  budgetTolerance: number;
  cashReserves: number;
}

const TEMPLATES: Record<string, SeedOwnerTemplate> = {
  // Win-now spenders
  GSW: { personality: 'WIN_NOW_SPENDER', spendingAuthority: 'NO_LIMIT', patience: 45, meddling: 50, winNowPressure: 90, frugality: 20, budgetTolerance: 120_000_000, cashReserves: 200_000_000 },
  LAC: { personality: 'WIN_NOW_SPENDER', spendingAuthority: 'NO_LIMIT', patience: 60, meddling: 40, winNowPressure: 95, frugality: 10, budgetTolerance: 150_000_000, cashReserves: 300_000_000 },
  PHX: { personality: 'WIN_NOW_SPENDER', spendingAuthority: 'BELOW_SECOND_APRON', patience: 35, meddling: 85, winNowPressure: 95, frugality: 15, budgetTolerance: 90_000_000, cashReserves: 140_000_000 },
  BOS: { personality: 'WIN_NOW_SPENDER', spendingAuthority: 'BELOW_SECOND_APRON', patience: 65, meddling: 30, winNowPressure: 90, frugality: 30, budgetTolerance: 80_000_000, cashReserves: 160_000_000 },
  NYK: { personality: 'BRAND_BUILDER', spendingAuthority: 'BELOW_SECOND_APRON', patience: 45, meddling: 75, winNowPressure: 85, frugality: 30, budgetTolerance: 70_000_000, cashReserves: 180_000_000 },
  LAL: { personality: 'BRAND_BUILDER', spendingAuthority: 'BELOW_FIRST_APRON', patience: 50, meddling: 60, winNowPressure: 90, frugality: 40, budgetTolerance: 50_000_000, cashReserves: 170_000_000 },
  MIA: { personality: 'BRAND_BUILDER', spendingAuthority: 'BELOW_FIRST_APRON', patience: 60, meddling: 45, winNowPressure: 85, frugality: 45, budgetTolerance: 40_000_000, cashReserves: 120_000_000 },

  // Patient builders
  OKC: { personality: 'PATIENT_BUILDER', spendingAuthority: 'BELOW_FIRST_APRON', patience: 90, meddling: 20, winNowPressure: 70, frugality: 50, budgetTolerance: 30_000_000, cashReserves: 100_000_000 },
  SAS: { personality: 'PATIENT_BUILDER', spendingAuthority: 'BELOW_TAX', patience: 95, meddling: 15, winNowPressure: 60, frugality: 60, budgetTolerance: 15_000_000, cashReserves: 90_000_000 },
  ORL: { personality: 'PATIENT_BUILDER', spendingAuthority: 'BELOW_TAX', patience: 85, meddling: 25, winNowPressure: 65, frugality: 65, budgetTolerance: 15_000_000, cashReserves: 80_000_000 },
  UTA: { personality: 'PATIENT_BUILDER', spendingAuthority: 'BELOW_CAP', patience: 85, meddling: 30, winNowPressure: 50, frugality: 70, budgetTolerance: 5_000_000, cashReserves: 70_000_000 },

  // Penny pinchers
  CHA: { personality: 'PENNY_PINCHER', spendingAuthority: 'BELOW_TAX', patience: 40, meddling: 40, winNowPressure: 45, frugality: 95, budgetTolerance: 0, cashReserves: 40_000_000 },
  WAS: { personality: 'PENNY_PINCHER', spendingAuthority: 'BELOW_CAP', patience: 50, meddling: 50, winNowPressure: 40, frugality: 90, budgetTolerance: 0, cashReserves: 45_000_000 },
  POR: { personality: 'PENNY_PINCHER', spendingAuthority: 'BELOW_TAX', patience: 45, meddling: 35, winNowPressure: 50, frugality: 85, budgetTolerance: 0, cashReserves: 50_000_000 },

  // Meddlers
  DAL: { personality: 'MEDDLER', spendingAuthority: 'BELOW_FIRST_APRON', patience: 35, meddling: 90, winNowPressure: 85, frugality: 40, budgetTolerance: 45_000_000, cashReserves: 110_000_000 },
};

const DEFAULT_TEMPLATE: SeedOwnerTemplate = {
  personality: 'BRAND_BUILDER',
  spendingAuthority: 'BELOW_FIRST_APRON',
  patience: 60,
  meddling: 50,
  winNowPressure: 70,
  frugality: 50,
  budgetTolerance: 30_000_000,
  cashReserves: 80_000_000,
};

function defaultOwner(t: Pick<typeof team.$inferSelect, 'id' | 'city'>): OwnerProfile {
  const tpl = TEMPLATES[t.id] ?? DEFAULT_TEMPLATE;
  const weights =
    tpl.personality === 'WIN_NOW_SPENDER'
      ? { win: 0.45, objectives: 0.25, finances: 0.05, fans: 0.15, development: 0.1 }
      : tpl.personality === 'PENNY_PINCHER'
      ? { win: 0.2, objectives: 0.25, finances: 0.4, fans: 0.1, development: 0.05 }
      : tpl.personality === 'PATIENT_BUILDER'
      ? { win: 0.25, objectives: 0.25, finances: 0.15, fans: 0.1, development: 0.25 }
      : { win: 0.35, objectives: 0.2, finances: 0.15, fans: 0.2, development: 0.1 };

  return {
      id: `owner-${t.id}`,
      teamId: t.id,
      name: `${t.city} Ownership Group`,
      personality: tpl.personality,
      spendingAuthority: tpl.spendingAuthority,
      weights,
      patience: tpl.patience,
      meddling: tpl.meddling,
      winNowPressure: tpl.winNowPressure,
      frugality: tpl.frugality,
      budgetTolerance: tpl.budgetTolerance,
      volatility: 0.2,
      cashReserves: tpl.cashReserves,
      budgetedProfit: 25_000_000,
      firingThreshold: 25.0,
    };
}

/**
 * Ensures all 30 teams have an initialized owner profile in the save (MASTER_SPEC M5, R1 §4.4).
 */
export function ensureFranchiseOwners(save: SaveHandle): void {
  const existing = new Set(
    save.db.select({ teamId: owner.teamId }).from(owner).all().map((r) => r.teamId),
  );
  const teams = save.db.select().from(team).all();

  for (const t of teams) {
    if (existing.has(t.id)) continue;
    save.db.insert(owner).values(defaultOwner(t)).run();
  }
}

/**
 * Retrieves the owner profile for a franchise.
 */
export function getOwner(save: SaveHandle, teamId: string): OwnerProfile {
  const row = save.db.select().from(owner).where(eq(owner.teamId, teamId)).get();
  if (!row) {
    const t = save.db.select().from(team).where(eq(team.id, teamId)).get();
    if (!t) throw new Error(`Owner not found for team ${teamId}`);
    // Old saves receive the same policy without preview-time initialization writes.
    return defaultOwner(t);
  }

  return {
    id: row.id,
    teamId: row.teamId,
    name: row.name,
    personality: row.personality,
    spendingAuthority: row.spendingAuthority,
    weights: row.weights as OwnerProfile['weights'],
    patience: row.patience,
    meddling: row.meddling,
    winNowPressure: row.winNowPressure,
    frugality: row.frugality,
    budgetTolerance: row.budgetTolerance ?? 0,
    volatility: row.volatility,
    cashReserves: row.cashReserves,
    budgetedProfit: row.budgetedProfit,
    firingThreshold: row.firingThreshold,
  };
}

/**
 * Validates whether a proposed team payroll complies with the owner's spending authority
 * and luxury tax tolerance (MASTER_SPEC M5, G2: "Test that owner constraints cannot be bypassed
 * through an alternative signing/trade path").
 */
export function checkOwnerSpendingConstraint(
  save: SaveHandle,
  teamId: string,
  proposedSalary: number,
  seasonYear: number,
): SpendingConstraintCheck {
  return ownerSpendingConstraintChecker(save, teamId, seasonYear)(proposedSalary);
}

/** Read one transaction's immutable policy/financial authority once for a bounded CPU draw. */
export function ownerSpendingConstraintChecker(save: SaveHandle, teamId: string, seasonYear: number): (proposedSalary: number) => SpendingConstraintCheck {
  const authority = seasonFinancials(save, seasonYear);
  if (!authority.ok) throw new Error(`Owner spending check requires saved financial authority for ${seasonYear} (${authority.reason}).`);
  return ownerSpendingConstraintCheckerWithFinancials(save, teamId, seasonYear, authority.lf);
}

/**
 * Shared owner policy/tax checker over EXPLICIT, already-validated financials (the same envelope the caller's
 * books use). Extension forecasts pass U7 horizon figures here; default signing/trade authority keeps using
 * `ownerSpendingConstraintChecker`, which still requires saved financial authority.
 */
export function ownerSpendingConstraintCheckerWithFinancials(save: SaveHandle, teamId: string, seasonYear: number, fin: LeagueFinancials): (proposedSalary: number) => SpendingConstraintCheck {
  if (!fin || fin.season !== seasonYear) throw new Error(`Owner spending check financials must be for ${seasonYear}.`);
  const o = getOwner(save, teamId);
  const history = taxHistoryFromApronHistory(savedApronHistory(save, teamId, { from: seasonYear - 4, to: seasonYear }));
  const repeater = isRepeaterTaxpayer(history, seasonYear);
  return (proposedSalary) => {
    const { cap, tax, apron1, apron2 } = fin;
    let limit = Infinity;
    switch (o.spendingAuthority) {
      case 'BELOW_CAP':
        limit = cap;
        break;
      case 'BELOW_TAX':
        limit = tax;
        break;
      case 'BELOW_FIRST_APRON':
        limit = apron1;
        break;
      case 'BELOW_SECOND_APRON':
        limit = apron2;
        break;
      case 'NO_LIMIT':
        limit = Infinity;
        break;
    }

    // 1. Direct spending authority ceiling
    if (proposedSalary > limit) {
      const limitFormatted = `$${(limit / 1e6).toFixed(1)}M`;
      return {
        allowed: false,
        reason: `Owner policy (${o.spendingAuthority}) forbids team payroll from exceeding ${limitFormatted}.`,
        currentSalary: 0,
        proposedSalary,
        limit,
        authority: o.spendingAuthority,
        taxEstimated: 0,
        maxTaxTolerated: o.budgetTolerance,
      };
    }

    // 2. Luxury tax tolerance check
    const estimatedTax = luxuryTax(proposedSalary, fin, repeater);
    if (estimatedTax > 0) {
      if (estimatedTax > o.budgetTolerance) {
        return {
          allowed: false,
          reason: `Owner tax tolerance ($${(o.budgetTolerance / 1e6).toFixed(1)}M) exceeded by projected tax bill ($${(estimatedTax / 1e6).toFixed(1)}M).`,
          currentSalary: 0,
          proposedSalary,
          limit,
          authority: o.spendingAuthority,
          taxEstimated: estimatedTax,
          maxTaxTolerated: o.budgetTolerance,
        };
      }
    }

    return {
      allowed: true,
      currentSalary: 0,
      proposedSalary,
      limit,
      authority: o.spendingAuthority,
      taxEstimated: estimatedTax,
      maxTaxTolerated: o.budgetTolerance,
    };
  };
}

/**
 * Updates Board Confidence with Owner Patience scaling (MASTER_SPEC M5, R1 §4.4).
 *
 * Impatient owners penalize underperformance harshly, while patient builders forgive
 * developmental deficits.
 */
export function evaluateBoardConfidence(
  save: SaveHandle,
  teamId: string,
  managerId: string,
  date: IsoDate,
  performance: {
    winPct: number;
    expectedWinPct: number;
    financialSurplus: number; // positive = under budget, negative = over budget
    madePlayoffs: boolean;
  },
): { confidence: number; delta: number; eventNote: string } {
  const o = getOwner(save, teamId);
  const winDiff = performance.winPct - performance.expectedWinPct;

  // Base delta: wins are weighted by owner win weight
  let rawDelta = winDiff * 40 * (o.weights.win ?? 0.35);

  // Financial bonus/penalty
  if (performance.financialSurplus < 0) {
    rawDelta -= Math.min(15, Math.abs(performance.financialSurplus) / 5_000_000) * (o.weights.finances ?? 0.2);
  } else {
    rawDelta += Math.min(8, performance.financialSurplus / 10_000_000) * (o.weights.finances ?? 0.2);
  }

  if (performance.madePlayoffs) {
    rawDelta += 5;
  }

  // Patience modifier: patience ranges 0 to 100
  // Impatient owner (patience = 20) -> multiplier = 1.2 - 0.16 = 1.04
  // Patient owner (patience = 90) -> multiplier = 1.2 - 0.72 = 0.48 (penalty cut in half!)
  let scaledDelta = rawDelta;
  if (rawDelta < 0) {
    const patienceMitigation = 1.2 - (o.patience / 100) * 0.8;
    scaledDelta = rawDelta * Math.max(0.2, patienceMitigation);
  }

  const roundedDelta = Math.round(scaledDelta * 10) / 10;

  // Read latest confidence or default to 65.0
  const latest = save.db
    .select()
    .from(boardConfidence)
    .where(eq(boardConfidence.teamId, teamId))
    .all()
    .at(-1);

  const prevValue = latest?.value ?? 65.0;
  const newValue = Math.max(0, Math.min(100, Math.round((prevValue + roundedDelta) * 10) / 10));

  const note = `Evaluated performance: winDiff ${winDiff.toFixed(2)}, patience mitigation applied (${o.patience})`;

  save.db.insert(confidenceEvent).values({
    id: `conf-ev-${teamId}-${date}`,
    teamId,
    managerId,
    type: 'SEASON_EVAL',
    delta: roundedDelta,
    note,
    date,
  }).run();

  save.db.insert(boardConfidence).values({
    id: `conf-${teamId}-${date}`,
    teamId,
    managerId,
    date,
    value: newValue,
    honeymoon: false,
  }).run();

  return {
    confidence: newValue,
    delta: roundedDelta,
    eventNote: note,
  };
}
