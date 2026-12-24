import { deriveSeed, Rng } from '@nba/core';
import type { SaveHandle } from '@nba/schema';
import { strengthSeason, teamStrengths } from '../transactions/acceptance.js';
import { CPU_TRADE_RULES } from '../transactions/cpuTrades.js';

/** Provisional owner policy, not a CBA figure. Minimum roster completion is exempt. */
export const PROVISIONAL_CPU_BUDGET = { mean: 1.0, sd: 0.04, min: 0.94, max: 1.08 } as const;

/** A CPU owner's spending posture, from the same strength ranking that drives the CPU trade motives. */
export type BudgetTier = 'REBUILD' | 'BALANCED' | 'CONTEND';

/**
 * GAME convention (A1/A7; work-queue Item 4), not a CBA figure: the owner payroll ceiling for
 * non-minimum signings as a multiple of the luxury-tax line, by tier. Rebuilders avoid the tax,
 * balanced teams tolerate a little, contenders will enter the first and second aprons to retain
 * and add talent. Every tier table lives here and nowhere else.
 */
export const CPU_BUDGET_TIERS: Readonly<Record<BudgetTier, { mean: number; sd: number; min: number; max: number }>> = {
  REBUILD: { mean: 0.96, sd: 0.03, min: 0.92, max: 1.02 },
  BALANCED: { mean: 1.02, sd: 0.03, min: 0.98, max: 1.08 },
  CONTEND: { mean: 1.1, sd: 0.04, min: 1.05, max: 1.18 },
};

/**
 * The owner's budget in dollars: `bar` × the tax line, bar ~ N(mean, sd) clamped to [min, max] of the
 * tier, seeded per save, team and season (the same draw for every tier, so a team's owner keeps the same
 * relative appetite when its tier changes). `tier` omitted keeps the pre-Item 4 provisional band
 * (no game caller uses it any more: CPU free agency, acceptance and offer sheets all go through `ownerBudgets`).
 */
export function cpuBudget(saveSeed: number, season: number, teamId: string, tax: number, tier?: BudgetTier): number {
  const b = tier ? CPU_BUDGET_TIERS[tier] : PROVISIONAL_CPU_BUDGET;
  const bar = Math.min(b.max, Math.max(b.min, new Rng(deriveSeed(saveSeed, 'cpu-budget', season, teamId)).nextNormal(b.mean, b.sd)));
  return Math.round(tax * bar);
}

/**
 * Budget tier per team (Item 4), reusing the CPU trade generator's motive classification: projected
 * strength (`teamStrengths`, ranked 1 = weakest) with the generator's thirds. Its BUY teams (top third)
 * contend, SELL teams (bottom third) rebuild, BALANCE teams are balanced. The generator's RELIEF motive
 * (payroll over the first apron) is a payroll reaction, not a direction, so it is not used here.
 */
export function cpuBudgetTiers(save: SaveHandle): Map<string, BudgetTier> {
  const strengths = teamStrengths(save, strengthSeason(save));
  const R = CPU_TRADE_RULES;
  return new Map([...strengths.values()].map((s) => [s.teamId,
    s.rank > strengths.size * (1 - R.contenderShare) ? 'CONTEND' : s.rank <= strengths.size * R.rebuilderShare ? 'REBUILD' : 'BALANCED'] as const));
}

/** Budget lookup for one save, classifying the teams once on first use. */
export function ownerBudgets(save: SaveHandle, saveSeed: number): (season: number, teamId: string, tax: number) => number {
  let tiers: Map<string, BudgetTier> | undefined;
  return (season, teamId, tax) => {
    tiers ??= cpuBudgetTiers(save);
    return cpuBudget(saveSeed, season, teamId, tax, tiers.get(teamId) ?? 'BALANCED');
  };
}
