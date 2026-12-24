import { createHash } from 'node:crypto';
import { deriveSeed, Rng } from '@nba/core';
import { extensionDecision, rosterSlot, saveMeta, type ExtensionSnapshot, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { buildMarketModel, marketSalary, playerProfiles } from '../offseason/market.js';
import { seasonFinancials } from '../save/financials.js';
import type { ExtensionContinuityClock } from './extensionContinuity.js';
import { PriorityReader } from './playerPriorities.js';
import type { PromiseTerms } from './contractPromises.js';

/**
 * GAME_EXTENSION_WILLINGNESS_V1 (PROVISIONAL, needs user review). GAME convention, not a CBA rule:
 * a veteran accepts a fixed extension iff its average agreed salary is at least his seeded private demand
 * times the existing free-agent market estimate for the signing cap year's saved financials.
 */
export const EXTENSION_WILLINGNESS_MODEL = 'GAME_EXTENSION_WILLINGNESS_V1';
export const EXTENSION_WILLINGNESS_LABEL = 'GAME_EXTENSION_WILLINGNESS_V1 (PROVISIONAL, needs user review)';
const DEMAND = { mean: 1.0, sd: 0.08, min: 0.85, max: 1.2 } as const;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const envelope = (value: unknown): ExtensionSnapshot => ({ version: 1, data: JSON.parse(JSON.stringify(value)) });

export class ExtensionWillingnessUnavailable extends Error {
  readonly code = 'EXTENSION_WILLINGNESS_INPUTS_UNAVAILABLE';
  constructor(detail: string) { super(`EXTENSION_WILLINGNESS_INPUTS_UNAVAILABLE: ${detail}`); }
}
/**
 * GAME_EXTENSION_WILLINGNESS_PERCENT_V1 (PROVISIONAL, needs user review): the same demand mechanics over the R9
 * provisional dollars of a percentage clause (the identical schedule the books carry). A separate model id keeps
 * its epochs, seeds and rows distinct from V1; existing V1 rows are untouched and never rerolled.
 */
export const EXTENSION_WILLINGNESS_PERCENT_MODEL = 'GAME_EXTENSION_WILLINGNESS_PERCENT_V1';
export const EXTENSION_WILLINGNESS_PERCENT_LABEL = 'GAME_EXTENSION_WILLINGNESS_PERCENT_V1 (PROVISIONAL, needs user review)';
export type ExtensionWillingnessModel = typeof EXTENSION_WILLINGNESS_MODEL | typeof EXTENSION_WILLINGNESS_PERCENT_MODEL;
const labelOf = (model: ExtensionWillingnessModel) => model === EXTENSION_WILLINGNESS_PERCENT_MODEL ? EXTENSION_WILLINGNESS_PERCENT_LABEL : EXTENSION_WILLINGNESS_LABEL;
export const extensionDecisionId = (playerId: string, contractId: string, decisionDate: string, model: ExtensionWillingnessModel = EXTENSION_WILLINGNESS_MODEL) => `extdec:${playerId}:${contractId}:${decisionDate}:${model}`;

export interface WillingnessEvaluation {
  decision: 'ACCEPT' | 'REJECT'; seedKey: string; inputHash: string;
  inputs: Record<string, unknown>; draw: { raw: number; demand: number; threshold: number }; reasons: string[];
}
/**
 * Pure read: deterministic per (save seed, player, contract, decision date, model). The seed deliberately
 * excludes offer id and idempotency key, so withdrawing and re-offering cannot reroll the same epoch.
 * Missing or malformed authority throws ExtensionWillingnessUnavailable (never a fabricated REJECT).
 */
/** Shared pre-draw inputs of the willingness model (the preview's interest band and the response use the same). */
function willingnessBasis(save: SaveHandle, input: { playerId: string; salaries: readonly number[]; clock: ExtensionContinuityClock; promise?: PromiseTerms | null }) {
  const saveSeed = save.db.select({ s: saveMeta.saveSeed }).from(saveMeta).get()?.s;
  if (!Number.isSafeInteger(saveSeed)) throw new ExtensionWillingnessUnavailable('save seed missing');
  if (!input.salaries.length || input.salaries.some(n => !Number.isSafeInteger(n) || n <= 0)) throw new ExtensionWillingnessUnavailable('agreed salaries malformed');
  const decisionDate = input.clock.executedOnET, capYear = input.clock.signingCapYear;
  const fin = seasonFinancials(save, capYear);
  if (!fin.ok) throw new ExtensionWillingnessUnavailable(`signing cap year ${capYear} financials ${fin.reason}`);
  const profile = playerProfiles(save, [input.playerId], decisionDate).get(input.playerId);
  if (!profile) throw new ExtensionWillingnessUnavailable('active player profile missing');
  if (profile.ovr === null || !Number.isFinite(profile.ovr) || !Number.isSafeInteger(profile.nextYos)) throw new ExtensionWillingnessUnavailable('player rating/service profile missing');
  const market_ = buildMarketModel(save, capYear), share = market_.shareFor(profile.ovr);
  // An empty market sample yields share 0; pricing would silently fall back to the minimum.
  if (!Number.isFinite(share) || share <= 0) throw new ExtensionWillingnessUnavailable(`no ${capYear} market sample`);
  const market = marketSalary(market_, profile, fin.lf);
  if (!Number.isSafeInteger(market) || market <= 0) throw new ExtensionWillingnessUnavailable('market estimate malformed');
  const average = input.salaries.reduce((a, b) => a + b, 0) / input.salaries.length;
  // Plan 2: the player's priorities for staying with his current team on this term (same for preview and response).
  const teamId = save.db.select({ t: rosterSlot.teamId }).from(rosterSlot).where(eq(rosterSlot.playerId, input.playerId)).get()?.t;
  const appeal = teamId ? new PriorityReader(save, capYear).appeal(profile, teamId, input.salaries.length, input.promise) : null;
  const valued = average * (appeal?.multiplier ?? 1);
  return { saveSeed: saveSeed!, decisionDate, capYear, fin, profile, share, market, average, appeal, valued };
}

export function evaluateExtensionWillingness(save: SaveHandle, input: { playerId: string; contractId: string; salaries: readonly number[]; clock: ExtensionContinuityClock; model?: ExtensionWillingnessModel; promise?: PromiseTerms | null }): WillingnessEvaluation {
  const model = input.model ?? EXTENSION_WILLINGNESS_MODEL;
  if (model !== EXTENSION_WILLINGNESS_MODEL && model !== EXTENSION_WILLINGNESS_PERCENT_MODEL) throw new ExtensionWillingnessUnavailable('unknown willingness model');
  const { saveSeed, decisionDate, capYear, fin, profile, share, market, average, appeal, valued } = willingnessBasis(save, input);
  const parts = ['extension-willingness', input.playerId, input.contractId, decisionDate, model] as const;
  const raw = new Rng(deriveSeed(saveSeed, ...parts)).nextNormal(DEMAND.mean, DEMAND.sd);
  const demand = clamp(raw, DEMAND.min, DEMAND.max), threshold = Math.round(market * demand);
  const inputs = { model: labelOf(model), decisionDate, signingCapYear: capYear, financials: { source: fin.source, projected: fin.projected, cap: fin.lf.cap },
    profile: { ovr: profile.ovr, potential: profile.potential, age: profile.age, nextYos: profile.nextYos }, marketShare: share, market, salaries: [...input.salaries], averageAgreedSalary: average, demand: DEMAND,
    priorities: appeal ? { model: appeal.model, evidence: appeal.evidence, offer: appeal.offer, scores: appeal.scores, weights: appeal.weights, multiplier: appeal.multiplier, considerations: appeal.considerations } : null, valuedAverage: valued, ...(input.promise ? { promise: input.promise } : {}) };
  const decision = valued >= threshold ? 'ACCEPT' : 'REJECT';
  return { decision, seedKey: JSON.stringify([saveSeed, ...parts]), inputHash: sha(inputs), inputs, draw: { raw, demand, threshold },
    reasons: [decision === 'ACCEPT' ? 'AVERAGE_SALARY_MEETS_DEMAND' : 'AVERAGE_SALARY_BELOW_DEMAND', `average ${Math.round(average)} (valued ${Math.round(valued)}) vs demand ${threshold}`] };
}

export type InterestBand = 'NOT_INTERESTED' | 'UNLIKELY' | 'POSSIBLE' | 'LIKELY' | 'VERY_LIKELY';
export type ExtensionInterest = { available: true; band: InterestBand; reasons: string[] } | { available: false; reason: string };
export const erf = (x: number) => { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; };
/**
 * Preview interest band (read-only, draws nothing). Same market estimate and demand distribution as the response,
 * but over the PUBLIC distribution only: the share of possible private demands the average salary would meet.
 * The seeded draw, threshold and decision are never computed or exposed; reasons carry no threshold figures.
 */
/** Shared editor band cut points (extensions and free agency): probability under the PUBLIC demand distribution only. */
export const interestBandOf = (p: number): InterestBand => p < 0.1 ? 'NOT_INTERESTED' : p < 0.35 ? 'UNLIKELY' : p < 0.65 ? 'POSSIBLE' : p < 0.9 ? 'LIKELY' : 'VERY_LIKELY';

export function extensionInterest(save: SaveHandle, input: { playerId: string; salaries: readonly number[]; clock: ExtensionContinuityClock; promise?: PromiseTerms | null }): ExtensionInterest {
  let b: ReturnType<typeof willingnessBasis>;
  try { b = willingnessBasis(save, input); }
  catch (e) { if (e instanceof ExtensionWillingnessUnavailable) return { available: false, reason: 'His interest cannot be estimated yet: the market model is missing an input.' }; throw e; }
  const ratio = b.valued / b.market;
  const p = ratio < DEMAND.min ? 0 : ratio >= DEMAND.max ? 1 : 0.5 * (1 + erf((ratio - DEMAND.mean) / (DEMAND.sd * Math.SQRT2)));
  const band = interestBandOf(p);
  const reasons = [ratio >= 1.05 ? 'The average salary is above his market value.' : ratio >= 0.97 ? 'The average salary is close to his market value.' : 'The average salary is below his market value.',
    'He judges the average salary across all years, not the first year alone.', ...(b.appeal?.considerations ?? [])].slice(0, 3);
  return { available: true, band, reasons };
}

export type ExtensionDecisionRow = typeof extensionDecision.$inferSelect;
/**
 * Write-transaction only. Reuses an existing epoch row (idempotent, never redraws). A row already used by a
 * different offer cannot be redrawn or overwritten: the caller must VOID (fail closed).
 */
export function decideExtensionOfferInTransaction(save: SaveHandle, offer: { id: string; teamId: string; playerId: string; contractId: string; salaries: readonly number[]; promise?: PromiseTerms | null }, clock: ExtensionContinuityClock, model: ExtensionWillingnessModel = EXTENSION_WILLINGNESS_MODEL): { row: ExtensionDecisionRow; reused: boolean } {
  if (!save.sqlite.inTransaction) throw new Error('Extension decisions are persisted only inside the response write transaction');
  const id = extensionDecisionId(offer.playerId, offer.contractId, clock.executedOnET, model);
  const existing = save.db.select().from(extensionDecision).where(eq(extensionDecision.id, id)).get()
    ?? save.sqlite.prepare('SELECT id FROM extension_decision WHERE player_id=? AND contract_id=? AND decision_date=? AND model_version=?').get(offer.playerId, offer.contractId, clock.executedOnET, model) as ExtensionDecisionRow | undefined;
  if (existing) {
    const row = save.db.select().from(extensionDecision).where(eq(extensionDecision.id, existing.id)).get()!;
    if (row.offerId !== offer.id) throw new Error(`EXTENSION_DECISION_EPOCH_USED: decision epoch ${row.id} already belongs to another offer; no reroll`);
    return { row, reused: true };
  }
  const e = evaluateExtensionWillingness(save, { playerId: offer.playerId, contractId: offer.contractId, salaries: offer.salaries, clock, model, promise: offer.promise ?? null });
  save.db.insert(extensionDecision).values({ id, playerId: offer.playerId, teamId: offer.teamId, contractId: offer.contractId, decisionDate: clock.executedOnET, modelVersion: model,
    seedKey: e.seedKey, inputHash: e.inputHash, willingnessInputs: envelope(e.inputs), draw: envelope(e.draw), decision: e.decision, offerId: offer.id, responseReasons: e.reasons }).run();
  return { row: save.db.select().from(extensionDecision).where(eq(extensionDecision.id, id)).get()!, reused: false };
}
