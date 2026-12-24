import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LeagueFinancials } from '@nba/cba';
import type { SaveHandle } from '@nba/schema';
import { seasonFinancials } from '../save/financials.js';

/**
 * U7 (user ruling 2026-11-13) GAME_FINANCIAL_HORIZON_PROJECTION_V1: SECONDARY_USER_APPROVED / GAME_CONVENTION.
 * Read-only extension forecast financials, deliberately separate from `seasonFinancials` so no other consumer
 * (signing, trades, rollover, settlement) ever sees a horizon figure. Forecast only: never settlement authority
 * (U1 locks the official in-save cap at rollover) and never written to league_financials or saved settings.
 *
 * - Genuine saved target-season figures win; a malformed saved target fails closed.
 * - Otherwise the franchise's saved NEXT-season anchor (latest season row + 1; NOT clock.signingCapYear + 1,
 *   because a July signing cap year can already be the incoming franchise season before rollover) is
 *   compounded by +500 bp annually. Each money figure (scalars, max tiers and the minimum array) rounds to the
 *   nearest integer dollar (half up) at every annual step with exact BigInt arithmetic; tax rates are
 *   dimensionless and kept. `deriveLeagueFinancials(newCap)` is NOT used: it would regenerate other anchors.
 * - No rookie scale or applicable-minimum evidence is fabricated: the envelope carries league tables only.
 */
export const GAME_FINANCIAL_HORIZON_PROJECTION_V1 = 'GAME_FINANCIAL_HORIZON_PROJECTION_V1';
export const GAME_FINANCIAL_HORIZON_LABEL = 'GAME_FINANCIAL_HORIZON_PROJECTION_V1 (SECONDARY_USER_APPROVED / GAME_CONVENTION, user ruling U7 2026-11-13): +5.0% annual compound growth from the saved next-season figures; forecast only, never settlement authority';
export const HORIZON_GROWTH_BASIS_POINTS = 500;
export const HORIZON_ROUNDING = 'NEAREST_DOLLAR_HALF_UP_PER_ANNUAL_STEP';
/** Bound on extrapolated steps (DV/rookie terms are at most six seasons from execution). */
const MAX_HORIZON_STEPS = 8;
const MONEY = ['cap', 'floor', 'tax', 'apron1', 'apron2', 'ntMLE', 'tpMLE', 'roomMLE', 'bae', 'taxBracketSize',
  'tradeBufferLow', 'tradeBreakHigh', 'tradeCushion', 'roomCushion', 'cashLimit', 'stretchCap', 'twoWaySalary'] as const;

const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const money = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

export interface SavedForecastFinancials {
  ok: true; kind: 'SAVED'; targetSeason: number; source: string; savedIsProjection: boolean;
  isProjection: boolean; lf: LeagueFinancials; digest: string;
}
export interface HorizonForecastFinancials {
  ok: true; kind: 'GAME_HORIZON'; model: typeof GAME_FINANCIAL_HORIZON_PROJECTION_V1; label: string;
  provenance: 'SECONDARY_USER_APPROVED'; convention: 'GAME_CONVENTION'; targetSeason: number;
  anchor: { season: number; source: string; savedIsProjection: boolean; figures: LeagueFinancials; digest: string };
  growthBasisPoints: typeof HORIZON_GROWTH_BASIS_POINTS; rounding: typeof HORIZON_ROUNDING; steps: number;
  isProjection: true; lf: LeagueFinancials; digest: string;
}
export type ExtensionForecastFinancials = SavedForecastFinancials | HorizonForecastFinancials;
export type ExtensionForecastResult = ExtensionForecastFinancials | { ok: false; code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED'; reason: string };

/** Every money figure the extension books consume is a nonnegative safe-integer dollar amount (review L1). */
function integerDollarFigures(lf: LeagueFinancials): boolean {
  const x = lf as unknown as Record<string, unknown> & { maxSalary?: Record<string, unknown>; minSalaryByYOS?: unknown };
  const ok = (n: unknown) => n === undefined || money(n);
  return MONEY.every(k => ok(x[k]))
    && (x.maxSalary === undefined || ['yos0to6', 'yos7to9', 'yos10plus'].every(k => ok(x.maxSalary![k])))
    && (x.minSalaryByYOS === undefined || (Array.isArray(x.minSalaryByYOS) && x.minSalaryByYOS.every(money)));
}
/** One exact +500 bp step, nearest dollar half up. Throws on non-integer or unsafe results. */
function grow(n: number): number {
  if (!money(n)) throw new Error('Horizon anchor money figure is not a nonnegative safe integer dollar amount');
  const next = (BigInt(n) * BigInt(10000 + HORIZON_GROWTH_BASIS_POINTS) + 5000n) / 10000n;
  if (next > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Horizon projection overflow');
  return Number(next);
}
/** Pure deterministic compounding of a complete saved anchor; exported for envelope verification. */
export function compoundHorizonFinancials(anchor: LeagueFinancials, targetSeason: number): LeagueFinancials {
  const steps = targetSeason - anchor.season;
  if (!Number.isSafeInteger(steps) || steps < 1 || steps > MAX_HORIZON_STEPS) throw new Error('Horizon target must be 1 to 8 seasons after its anchor');
  let lf: LeagueFinancials = structuredClone(anchor);
  for (let i = 0; i < steps; i++) {
    const next: Record<string, unknown> = { ...lf };
    for (const k of MONEY) next[k] = grow(lf[k]);
    next.maxSalary = { yos0to6: grow(lf.maxSalary.yos0to6), yos7to9: grow(lf.maxSalary.yos7to9), yos10plus: grow(lf.maxSalary.yos10plus) };
    next.minSalaryByYOS = lf.minSalaryByYOS.map(grow);
    lf = next as unknown as LeagueFinancials;
  }
  return { ...lf, season: targetSeason, isProjection: true, taxRatesStandard: [...anchor.taxRatesStandard] as unknown as LeagueFinancials['taxRatesStandard'], taxRatesRepeater: [...anchor.taxRatesRepeater] as unknown as LeagueFinancials['taxRatesRepeater'] };
}
/** The franchise's current season (latest season row). Rollover inserts the next row, so this is pre-rollover aware. */
export function franchiseSeason(save: SaveHandle): number | null {
  const row = save.sqlite.prepare('SELECT MAX(season) AS season FROM season').get() as { season: number | null } | undefined;
  return Number.isSafeInteger(row?.season) ? row!.season : null;
}

/** Read-only; draws no RNG and writes nothing. */
export function extensionForecastFinancials(save: SaveHandle, targetSeason: number): ExtensionForecastResult {
  const unavailable = (reason: string) => ({ ok: false as const, code: 'EXTENSION_BOOK_AUTHORITY_REQUIRED' as const, reason });
  if (!Number.isSafeInteger(targetSeason) || targetSeason < 2000 || targetSeason > 9998) return unavailable('Malformed forecast target season');
  const saved = seasonFinancials(save, targetSeason);
  if (saved.ok && !integerDollarFigures(saved.lf)) return unavailable(`Saved financial authority for ${targetSeason} has a non-integer or unsafe money figure`);
  if (saved.ok) return { ok: true, kind: 'SAVED', targetSeason, source: saved.source, savedIsProjection: saved.projected, isProjection: saved.projected, lf: saved.lf, digest: digestOf(saved.lf) };
  if (saved.reason === 'MALFORMED') return unavailable(`Saved financial authority for ${targetSeason} is MALFORMED; a horizon projection never replaces a malformed saved target`);
  const current = franchiseSeason(save);
  if (current === null) return unavailable('No franchise season row anchors the financial horizon');
  const anchorSeason = current + 1;
  if (targetSeason <= anchorSeason) return unavailable(`Saved financial authority for ${targetSeason} is MISSING at or before the franchise next-season anchor ${anchorSeason}; the horizon only extends beyond it`);
  const anchor = seasonFinancials(save, anchorSeason);
  if (!anchor.ok) return unavailable(`Franchise next-season (${anchorSeason}) anchor is ${anchor.reason}; ${GAME_FINANCIAL_HORIZON_PROJECTION_V1} requires a genuine saved anchor${anchor.reason === 'MISSING' ? '. The seeded next-season cap projection is saved the next time the calendar advances (one day); preview again after that' : ''}`);
  let lf: LeagueFinancials;
  try { lf = compoundHorizonFinancials(anchor.lf, targetSeason); }
  catch (error) { return unavailable(`Horizon projection from ${anchorSeason} unavailable: ${error instanceof Error ? error.message : String(error)}`); }
  return { ok: true, kind: 'GAME_HORIZON', model: GAME_FINANCIAL_HORIZON_PROJECTION_V1, label: GAME_FINANCIAL_HORIZON_LABEL, provenance: 'SECONDARY_USER_APPROVED', convention: 'GAME_CONVENTION',
    targetSeason, anchor: { season: anchorSeason, source: anchor.source, savedIsProjection: anchor.projected, figures: anchor.lf, digest: digestOf(anchor.lf) },
    growthBasisPoints: HORIZON_GROWTH_BASIS_POINTS, rounding: HORIZON_ROUNDING, steps: targetSeason - anchorSeason, isProjection: true, lf, digest: digestOf(lf) };
}

/**
 * Recommended GAME policy (brief 1C3): the verified acceptance forecast manifest/schedule is retained as the
 * booked fallback until authoritative start-year settlement. It is never re-forecast and never settlement
 * authority, so a later missing anchor cannot silently free the player or freeze every subsequent day.
 */
export const ACCEPTANCE_FORECAST_POLICY = 'RETAIN_ACCEPTANCE_FORECAST_UNTIL_SETTLEMENT_V1';
export const ACCEPTANCE_FORECAST_MODEL = 'GAME_EXTENSION_ACCEPTANCE_FORECAST_V1';
export const ACCEPTANCE_FORECAST_LABEL = 'Provisional R9 percentage-clause forecast (GAME convention): booked until authoritative start-year settlement; never settlement authority';
/** R9/R8 integer math: first = floor(cap * bp / 10000); year i = floor(first * ratio_i / 10000). Exact BigInt. */
export function provisionalPercentSchedule(cap: number, basisPoints: number, firstSeason: number, ratios: readonly number[]) {
  return percentScheduleFromFirst(Number((BigInt(cap) * BigInt(basisPoints)) / 10000n), firstSeason, ratios);
}
export function percentScheduleFromFirst(first: number, firstSeason: number, ratios: readonly number[]) {
  if (!Number.isSafeInteger(first) || first <= 0) throw new Error('Percentage first-year salary must be a positive safe integer');
  return ratios.map((r, i) => { const s = Number((BigInt(first) * BigInt(r)) / 10000n); return { season: firstSeason + i, baseSalary: s, capHit: s, taxHit: s, guaranteeType: 'FULL' as const, guaranteeAmount: s, optionType: 'NONE' as const, optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 }; });
}

/**
 * Strict self-verification of a persisted forecast envelope (acceptance receipts). Recomputes digests and every
 * horizon figure from the embedded saved anchor; it deliberately does not require the anchor to still be saved
 * (RETAIN_ACCEPTANCE_FORECAST_UNTIL_SETTLEMENT_V1). Throws on any contradiction.
 */
export function verifyForecastEnvelope(value: unknown, targetSeason: number): ExtensionForecastFinancials {
  const v = value as Record<string, any>;
  if (!v || typeof v !== 'object' || Array.isArray(v) || v.ok !== true || v.targetSeason !== targetSeason) throw new Error('Forecast envelope identity/target mismatch');
  const lf = v.lf as LeagueFinancials;
  if (!lf || lf.season !== targetSeason || !money(lf.cap) || lf.cap <= 0 || v.digest !== digestOf(lf)) throw new Error('Forecast envelope figures/digest mismatch');
  if (v.kind === 'SAVED') {
    const keys = ['ok','kind','targetSeason','source','savedIsProjection','isProjection','lf','digest'];
    if (Object.keys(v).sort().join('|') !== [...keys].sort().join('|') || typeof v.source !== 'string' || typeof v.savedIsProjection !== 'boolean' || v.isProjection !== v.savedIsProjection || lf.isProjection !== v.savedIsProjection) throw new Error('Malformed saved forecast envelope');
    return v as SavedForecastFinancials;
  }
  if (v.kind !== 'GAME_HORIZON') throw new Error('Unknown forecast envelope kind');
  const keys = ['ok','kind','model','label','provenance','convention','targetSeason','anchor','growthBasisPoints','rounding','steps','isProjection','lf','digest'];
  if (Object.keys(v).sort().join('|') !== [...keys].sort().join('|') || v.model !== GAME_FINANCIAL_HORIZON_PROJECTION_V1 || v.label !== GAME_FINANCIAL_HORIZON_LABEL || v.provenance !== 'SECONDARY_USER_APPROVED' || v.convention !== 'GAME_CONVENTION'
    || v.growthBasisPoints !== HORIZON_GROWTH_BASIS_POINTS || v.rounding !== HORIZON_ROUNDING || v.isProjection !== true) throw new Error('Malformed horizon forecast envelope policy/labels');
  const a = v.anchor;
  if (!a || Object.keys(a).sort().join('|') !== ['digest','figures','savedIsProjection','season','source'].join('|') || typeof a.source !== 'string' || typeof a.savedIsProjection !== 'boolean' || a.figures?.season !== a.season || a.digest !== digestOf(a.figures) || v.steps !== targetSeason - a.season)
    throw new Error('Malformed horizon anchor provenance');
  if (!isDeepStrictEqual(compoundHorizonFinancials(a.figures, targetSeason), lf)) throw new Error('Horizon figures do not recompute from their saved anchor');
  return v as HorizonForecastFinancials;
}
