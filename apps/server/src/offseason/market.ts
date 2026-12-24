import { maxSalaryFor, minSalary, type LeagueFinancials } from '@nba/cba';
import { deriveSeed, Rng } from '@nba/core';
import { contract, contractYear, person, player, type SaveHandle } from '@nba/schema';
import type { Position } from '@nba/schema/enums';
import { eq, inArray, sql } from 'drizzle-orm';
import { seasonFinancials } from '../save/financials.js';
import { ageOn, SaveReader } from '../save/readModel.js';

/**
 * Free-agent market model. Value is the share of the cap that players of similar overall rating
 * earn on this save's imported veteran contracts (median in a ±2 OVR window of at least 8 deals,
 * made non-decreasing), adjusted for age and young players' potential. Every random choice is
 * seeded per player and season, so replays reproduce it exactly.
 */
export interface PlayerProfile {
  playerId: string;
  name: string;
  ovr: number | null;
  potential: number | null;
  age: number | null;
  positions?: Position[];
  /** Years of service for next-season contracts (stored value + the season just completed). */
  nextYos: number;
}

export interface MarketModel {
  shareFor(ovr: number): number;
}

const NON_MARKET = new Set(['ROOKIE_SCALE', 'TWO_WAY', 'TEN_DAY', 'HARDSHIP_TEN_DAY', 'EXHIBIT_10', 'EXHIBIT_9']);

/** Imported-rating models depend only on the baseline season's deals, which never change after import; memoize per connection. */
const importedModels = new WeakMap<object, { fingerprint: string; model: MarketModel }>();

export function buildMarketModel(save: SaveHandle, season: number): MarketModel {
  // Key on the baseline season's own figures (earliest contract season, its cap row and contract totals): all indexed, tiny.
  const first = save.db.select({ season: sql<number | null>`min(${contractYear.season})` }).from(contractYear).get();
  const base = first?.season ?? null;
  const agg = base === null ? undefined : save.sqlite.prepare(`SELECT count(*) n, sum(cap_hit) s, (SELECT json_object('c', cap, 'f', floor, 't', tax, 'a1', apron1, 'a2', apron2, 'b', tax_bracket_size, 'r', tax_rates) FROM league_financials WHERE season = ?) f FROM contract_year WHERE season = ?`).get(base, base) as { n: number; s: number | null; f: string | null } | undefined;
  const fingerprint = `${base ?? season}:${agg?.n}:${agg?.s}:${agg?.f}`;
  const hit = importedModels.get(save.sqlite);
  if (hit?.fingerprint === fingerprint) return hit.model;
  const built = computeMarketModel(save, season);
  if (built.imported) importedModels.set(save.sqlite, { fingerprint, model: built.model });
  return built.model;
}

function computeMarketModel(save: SaveHandle, season: number): { model: MarketModel; imported: boolean } {
  // Canonical authority only: missing or malformed figures yield no market samples, never a guessed cap.
  // Anchor prices to the imported market. Re-fitting discounted renewals every year
  // compounds ask easing, and aging changes the rating attached to a legacy salary.
  // Imported ratings anchor the market. Only a save with none at all (generated or test fixtures)
  // falls back to live ratings.
  const rows = save.db.select({ id: player.personId, overall: player.sourceOverall }).from(player).all();
  const imported = rows.some(p => p.overall !== null);
  const live = imported ? new Map<string, { overall: number }>() : new SaveReader(save).ratings();
  const ratings = new Map(rows.flatMap(p => { const o = imported ? p.overall : live.get(p.id)?.overall; return o === null || o === undefined ? [] : [[p.id, o] as const]; }));
  // The baseline is the earliest contract season that holds market (non-rookie, non-two-way) deals.
  const seasons = save.db.selectDistinct({ season: contractYear.season }).from(contractYear).orderBy(contractYear.season).all().map(r => r.season);
  const samples: { ovr: number; share: number }[] = [];
  for (const baseline of seasons.length ? seasons : [season]) {
    const deals = save.db.select({ y: contractYear, c: contract }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
      .where(eq(contractYear.season, baseline)).all().filter(({ c }) => !NON_MARKET.has(c.type) && ratings.has(c.playerId));
    if (!deals.length) continue;
    // Malformed canonical figures yield no samples, never a guessed cap; a season with no figures at all is skipped.
    const fin = seasonFinancials(save, baseline);
    if (!fin.ok) { if (fin.reason === 'MALFORMED') break; continue; }
    for (const { y, c } of deals) samples.push({ ovr: ratings.get(c.playerId)!, share: y.capHit / fin.lf.cap });
    if (samples.length) break;
  }
  if (!samples.length) return { model: { shareFor: () => 0 }, imported: false };
  // Only rate OVRs the save actually observes; outside that range a widening window would mix in
  // unrelated contracts, so lookups clamp to the nearest observed OVR instead.
  const lo = Math.round(Math.min(...samples.map((s) => s.ovr)));
  const hi = Math.round(Math.max(...samples.map((s) => s.ovr)));
  const raw: number[] = [];
  const weight: number[] = [];
  for (let o = lo; o <= hi; o++) {
    let w = 2;
    let near = samples.filter((s) => Math.abs(s.ovr - o) <= w);
    while (near.length < 8 && w < 99 && samples.length >= 8) near = samples.filter((s) => Math.abs(s.ovr - o) <= ++w);
    const shares = near.map((s) => s.share).sort((a, b) => a - b);
    raw.push(shares[Math.floor(shares.length / 2)]!);
    // Each OVR weighs by how many contracts it actually has, so a sparse tail cannot drag the fit.
    weight.push(Math.max(0.25, samples.filter((x) => Math.round(x.ovr) === o).length));
  }
  const fitted = isotonic(raw, weight);
  return { model: { shareFor: (ovr) => fitted[Math.max(lo, Math.min(hi, Math.round(ovr))) - lo]! }, imported };
}

/**
 * Pool-adjacent-violators: the closest non-decreasing sequence (least squares). A one-sided running
 * max or min lets a single outlier median (a low-rated veteran on a legacy deal) lift or clip a
 * whole side of the curve; pooling only averages the neighbours that actually disagree.
 */
export function isotonic(values: readonly number[], weights: readonly number[] = values.map(() => 1)): number[] {
  const blocks: { sum: number; w: number; n: number }[] = [];
  for (const [i, v] of values.entries()) {
    const w = weights[i]!;
    blocks.push({ sum: v * w, w, n: 1 });
    while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.w > blocks.at(-1)!.sum / blocks.at(-1)!.w) {
      const b = blocks.pop()!;
      blocks.at(-1)!.sum += b.sum;
      blocks.at(-1)!.w += b.w;
      blocks.at(-1)!.n += b.n;
    }
  }
  return blocks.flatMap((b) => Array<number>(b.n).fill(b.sum / b.w));
}

export function playerProfiles(save: SaveHandle, ids: readonly string[], date: string): Map<string, PlayerProfile> {
  if (!ids.length) return new Map();
  const ratings = new SaveReader(save).ratings(ids);
  const rows = save.db.select({ p: player, pe: person }).from(player).innerJoin(person, eq(person.id, player.personId)).where(inArray(player.personId, [...ids])).all();
  return new Map(rows.filter(({ p }) => p.retiredSeason === null).map(({ p, pe }) => [p.personId, {
    playerId: p.personId, name: `${pe.firstName} ${pe.lastName}`.trim() || p.personId,
    ovr: ratings.get(p.personId)?.overall ?? null, potential: ratings.get(p.personId)?.potential ?? null,
    age: ageOn(pe.birthDate, date), nextYos: p.yos + 1, positions: p.positions,
  }]));
}

/** Estimated next-season market salary in dollars, inside the CBA minimum/maximum for the player's service. */
export function marketSalary(model: MarketModel, p: PlayerProfile, lf: LeagueFinancials): number {
  const min = minSalary(p.nextYos, lf);
  if (p.ovr === null) return min;
  const youth = p.age !== null && p.age <= 25 && p.potential !== null ? (p.potential - p.ovr) * 0.3 : 0;
  const ageFactor = p.age === null ? 1 : p.age >= 34 ? 0.7 : p.age >= 31 ? 0.85 : 1;
  const raw = model.shareFor(p.ovr + youth) * lf.cap * ageFactor;
  return Math.round(Math.min(maxSalaryFor(p.nextYos, lf), Math.max(min, raw)) / 1000) * 1000;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * GAME convention (work-queue Item 5): the lowest share of the opening ask a free agent eases to, by
 * OVR. Starters keep most of their value (an 80+ player never drops below 60% of his opening ask, a
 * 75–79 player below 45%); everyone else can still ease to a quarter, so fringe veterans unsigned in
 * late August take minimum deals before training camp.
 */
export const ASK_EASE_FLOORS = [{ minOvr: 80, floor: 0.6 }, { minOvr: 75, floor: 0.45 }] as const;
export const ASK_EASE_BASE_FLOOR = 0.25;

/** The `askEase` floor for a player of OVR `ovr` (null: unknown rating, the base floor). */
export function askEaseFloor(ovr: number | null): number {
  if (ovr === null) return ASK_EASE_BASE_FLOOR;
  return ASK_EASE_FLOORS.find((t) => Math.round(ovr) >= t.minOvr)?.floor ?? ASK_EASE_BASE_FLOOR;
}

/**
 * Public easing of asks once free agency opens: 1.5% per day down to the player's OVR-tiered floor
 * (`askEaseFloor`; Item 5). Public: CPU teams price offers with it; only the player's seeded demand
 * factor stays private. `ovr` omitted = the base (lowest) floor.
 */
export function askEase(daysOpen: number, ovr: number | null = null): number {
  return Math.max(askEaseFloor(ovr), 1 - 0.015 * Math.max(0, daysOpen));
}
export const PUBLIC_DEMAND = 1.05;
/** The public shape of the private ask draw (the editor's interest band integrates over it; the draw itself stays private). */
export const ASK_DEMAND = { mean: PUBLIC_DEMAND, sd: 0.08, min: 0.9, max: 1.25 } as const;

/** The player's opening ask relative to market (seeded, 0.9–1.25×, private), eased by `askEase`, never below his minimum. */
export function askingSalary(
  saveSeed: number, season: number, p: PlayerProfile, market: number, daysOpen: number, min: number, marketExceptionCeiling?: number,
): number {
  const demand = clamp(new Rng(deriveSeed(saveSeed, 'fa-ask', season, p.playerId)).nextNormal(ASK_DEMAND.mean, ASK_DEMAND.sd), ASK_DEMAND.min, ASK_DEMAND.max);
  let ask = Math.max(min, Math.round((market * demand * askEase(daysOpen, p.ovr)) / 1000) * 1000);
  if (daysOpen >= 18 && marketExceptionCeiling !== undefined && ask > marketExceptionCeiling) {
    ask = Math.max(min, marketExceptionCeiling);
  }
  return ask;
}

/**
 * GAME convention (work-queue Item 5), the 1-year prove-it rule: from `PROVE_IT.minDaysOpen` days after
 * the moratorium ends, a player who signs for at most `PROVE_IT.maxShare` of his opening market demand
 * signs for one season only, so starters never lock into 3- or 4-year low-ball deals. The opening market
 * demand is public (the market estimate × `PUBLIC_DEMAND`, the CPU's own pricing), so CPU and user
 * offers face exactly the same test. Two-way contracts are one season already.
 */
export const PROVE_IT = { minDaysOpen: 30, maxShare: 0.65, years: 1 } as const;

/** The most years a (non-two-way) offer paying `salaries` may run, or null when the prove-it rule does not apply. */
export function proveItMaxYears(salaries: readonly number[], market: number, daysOpen: number, marketExceptionCeiling?: number): number | null {
  if (!salaries.length) return null;
  const aav = salaries.reduce((a, s) => a + s, 0) / salaries.length;
  // Day 18+ exception cap triggers 1-year prove-it deal:
  if (daysOpen >= 18 && marketExceptionCeiling !== undefined && aav <= marketExceptionCeiling && market * PUBLIC_DEMAND > marketExceptionCeiling) {
    return PROVE_IT.years;
  }
  if (daysOpen < PROVE_IT.minDaysOpen) return null;
  return aav <= PROVE_IT.maxShare * market * PUBLIC_DEMAND ? PROVE_IT.years : null;
}

/** How a player weighs an offer: average salary, with a security premium for longer deals at 30+. */
export function offerValue(salaries: readonly number[], age: number | null): number {
  const aav = salaries.reduce((a, s) => a + s, 0) / salaries.length;
  return aav * (age !== null && age >= 30 ? 1 + 0.04 * (salaries.length - 1) : 1);
}

export interface AiChoice { keep: boolean; reason: string }

const m$ = (n: number) => `$${(n / 1e6).toFixed(1)}M`;

/** Player option: opt in when the option pays at least what the player expects to earn on the market. */
export function playerOptionChoice(saveSeed: number, season: number, p: PlayerProfile, optionSalary: number, market: number): AiChoice {
  const expect = market * clamp(new Rng(deriveSeed(saveSeed, 'player-option', season, p.playerId)).nextNormal(1, 0.1), 0.8, 1.2);
  return optionSalary >= expect
    ? { keep: true, reason: `Opted in: the ${m$(optionSalary)} option beats the roughly ${m$(expect)} the player expects on the open market.` }
    : { keep: false, reason: `Opted out: the player expects about ${m$(expect)} on the open market, more than the ${m$(optionSalary)} option.` };
}

/** CPU team option: exercise when the player is worth at least ~90% of the option salary. */
export function cpuTeamOptionChoice(saveSeed: number, season: number, p: PlayerProfile, optionSalary: number, market: number): AiChoice {
  const bar = optionSalary * clamp(new Rng(deriveSeed(saveSeed, 'cpu-team-option', season, p.playerId)).nextNormal(0.9, 0.08), 0.7, 1.1);
  return market >= bar
    ? { keep: true, reason: `Exercised: estimated market value ${m$(market)} justifies the ${m$(optionSalary)} option.` }
    : { keep: false, reason: `Declined: estimated market value ${m$(market)} is below the ${m$(optionSalary)} option.` };
}
