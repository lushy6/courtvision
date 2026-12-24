import { deriveSeed, Rng } from '@nba/core';
import { directedPickValue, PICK_VALUE_RULES } from './picks.js';

/**
 * Provisional trade-acceptance evaluator, SURPLUS_DOLLARS_V3 (Lane E/T slice 1, B9).
 *
 * Every coefficient below is a labelled **GAME convention** (standing policy A1), not a calibrated
 * League market value. The full rule list is in packages/ai/README.md and docs/handoffs/trade-ai.md.
 * Pure and deterministic: the same inputs (including persisted negotiation memory) always return
 * the same decision, so reloading a save or resubmitting cannot reroll an answer.
 */

/** Option on a contract year, from the holder's point of view. ROOKIE_TEAM_OPTION maps to TEAM. */
export type ContractOption = 'NONE' | 'TEAM' | 'PLAYER' | 'ETO';
export type EvidenceSource = 'CURRENT_SEASON' | 'PRIOR_SEASON' | 'BLEND' | 'RATINGS';
export interface ValuedPlayer {
  id: string; position: string;
  /** Production estimate (public BPM, or the documented ratings/blend fallback). */
  bpm: number;
  /** Team cost by remaining season, current cap season first. */
  salaries: number[];
  /** Per-year terms parallel to `salaries`; omitted = fully guaranteed with no option. */
  terms?: { guaranteed: number; option: ContractOption }[];
  /** Age on the evaluation date; null/undefined = no aging curve (flat projection). */
  age?: number | null;
  /** Expected share of the rest of the current season available (injury discount), 0..1. */
  availability?: number;
  /** Role-minutes factor: 1 standard, 0.5 two-way (GAME convention). */
  roleFactor?: number;
  evidence?: EvidenceSource;
}
/**
 * A draft pick valued by PICK_VALUE_V1 (`valuePick`): its expected dollar value before this team's
 * discount and direction weight, which `evaluateTrade` applies.
 */
export interface ValuedPick { id: string; value: number; yearsOut: number }
/** A proposal this team already rejected (persisted by the server; this team's point of view). */
export interface PriorRejection { date: string; incoming: string[]; outgoing: string[]; cashDelta: number }
/** An executed trade leg with the same partner (from its stored receipt; this team's point of view). */
export interface PriorLeg { date: string; components: { id: string; side: 'IN' | 'OUT'; talentWar?: number; projectedWar: number }[] }
export interface EvaluationInput {
  /** User trade difficulty scales the required surplus, never legality or quality guards. */
  difficulty?: number;
  saveSeed: number; dayIndex: number; date: string; teamId: string;
  financials: { cap: number; minimumSalary: number };
  roster: { id: string; position: string; yos: number }[];
  incoming: ValuedPlayer[]; outgoing: ValuedPlayer[]; cashIn: number; cashOut: number;
  /** Draft picks (PICK_VALUE_V1). Absent or empty = a pick-free evaluation, identical to V3. */
  incomingPicks?: ValuedPick[]; outgoingPicks?: ValuedPick[];
  /** Persisted negotiation memory with the proposing team. Absent = none. */
  memory?: { rejections: PriorRejection[]; legs: PriorLeg[] };
}
export type YearDecision = 'KEEP' | 'WAIVE' | 'EXERCISE' | 'DECLINE' | 'OPT_IN' | 'OPT_OUT' | 'ENDED';
export interface YearValue { offset: number; weight: number; bpm: number; war: number; production: number; salary: number; guaranteed: number;
  option: ContractOption; decision: YearDecision; surplus: number }
export interface ValuedComponent {
  id: string; side: 'IN' | 'OUT';
  /** Present only on draft picks: their value is surplus with no salary; `talentWar` is the floor-equivalent WAR. */
  kind?: 'PICK';
  /** Expected current-season WAR after the availability discount. */
  projectedWar: number;
  /** Healthy current-season WAR (talent), used by the quality floors. */
  talentWar: number;
  /** Discounted contract totals actually counted: production - salary = surplus. */
  productionDollars: number; salaryDollars: number; surplusDollars: number;
  evidence: EvidenceSource; availability: number; years: YearValue[];
}
export interface TradeReason { code: string; detail: string }
export interface TradeEvaluation {
  teamId: string; date: string; dayIndex: number;
  version: 3; currency: 'SURPLUS_DOLLARS_V3'; seed: number; direction: 'REBUILD' | 'BALANCED' | 'CONTEND';
  /** Set only when the proposal includes draft picks. */
  pickModel?: 'PICK_VALUE_V1';
  economy: { source: 'CAP_BUDGET_PROXY_V1'; cap: number; minimumSalary: number; dollarsPerWar: number; discountPerYear: number };
  quality: { largestIncomingWar: number; largestOutgoingWar: number; incomingWar: number; outgoingWar: number; retentionWar: number };
  accepted: boolean; utility: number; minimumEdge: number; incomingValue: number; outgoingValue: number;
  needDelta: number; cashDelta: number; incomingProduction: number;
  edgeDetail: { base: number; size: number; multiplier: number };
  checks: { financials: boolean; exchange: boolean; positiveIncoming: boolean; rosterBalance: boolean; concentration: boolean;
    productionRetention: boolean; bundle: boolean; cooldown: boolean; split: boolean; edge: boolean };
  /** Readable decision codes: every failed check, or AI_ACCEPTED. */
  reasons: TradeReason[];
  components: ValuedComponent[];
}

// ── GAME conventions (A1). Changing any of these changes saved decisions: bump `version`. ──
export const TRADE_AI_RULES = {
  /** R4 §1.5.1 replacement BPM and WAR/VORP factor at a 2,000-minute role. */
  replacementBpm: -2, warFactor: 2.7, roleMinutes: 2000,
  /** Future-year discount per season by direction (time preference + projection uncertainty). */
  discount: { REBUILD: 0.92, BALANCED: 0.88, CONTEND: 0.82 },
  /** Production weight by direction. */
  winWeight: { REBUILD: 1, BALANCED: 1, CONTEND: 1.1 },
  /** Cumulative BPM change is clamped to this band over the contract horizon. */
  agingClamp: [-6, 4] as const,
  /** Incoming positive surplus after the largest asset is weighted by this. */
  depthWeight: 0.85,
  /** Quality floors on healthy current-season WAR. */
  concentrationFloor: 0.8, retentionFloor: 0.9,
  needPerPosition: 250_000,
  /** Required edge = multiplier * (edgeCapShare * cap + edgeSizeShare * max gross production). */
  edgeCapShare: 0.004, edgeSizeShare: 0.02, edgeSpread: 0.25,
  /** positiveIncoming is a sanity check: zero incoming production is acceptable only at this many edges of utility. */
  wideMarginEdges: 3,
  cooldownDays: 7, splitWindowDays: 30,
} as const;

/**
 * Observed-BPM sample ramp, work-queue Item 1 (GAME convention, A1). Observed BPM blends with the
 * displayed-rating BPM at weight `min(maxWeight, minutes / 1200, games / 30)`, so the rating always keeps
 * at least 35% of the production estimate. Fifteen hot games can no longer replace it.
 */
export const SAMPLE_RAMP = { minutes: 1200, games: 30, maxWeight: 0.65 } as const;

/** Weight on observed BPM for a public sample. Missing, negative or non-finite samples weigh 0. */
export function observedBpmWeight(minutes: number, games: number): number {
  if (!Number.isFinite(minutes) || !Number.isFinite(games) || minutes <= 0 || games <= 0) return 0;
  return Math.min(SAMPLE_RAMP.maxWeight, minutes / SAMPLE_RAMP.minutes, games / SAMPLE_RAMP.games);
}

/** BPM change from age a to a+1 (GAME aging curve). */
export function agingStep(age: number): number {
  if (age <= 22) return 1;
  if (age <= 25) return 0.5;
  if (age <= 28) return 0;
  if (age <= 30) return -0.5;
  if (age <= 32) return -1;
  return -1.5;
}

const days = (from: string, to: string) => Math.round((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
const GROUPS: readonly (readonly string[])[] = [['PG', 'SG'], ['SF', 'PF'], ['C']];

export function evaluateTrade(input: EvaluationInput): TradeEvaluation {
  const R = TRADE_AI_RULES;
  const byId = (a: ValuedPlayer, b: ValuedPlayer) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const incoming = [...input.incoming].sort(byId);
  const outgoing = [...input.outgoing].sort(byId);
  const averageYos = input.roster.length ? input.roster.reduce((n, p) => n + p.yos, 0) / input.roster.length : 0;
  const direction = averageYos <= 3 ? 'REBUILD' : averageYos >= 7 ? 'CONTEND' : 'BALANCED';
  const winWeight = R.winWeight[direction];
  const discountPerYear = R.discount[direction];
  // R4 section 1.5.3, using cap as an explicit payroll-budget proxy, not observed payroll.
  const { cap, minimumSalary } = input.financials;
  const financials = Number.isSafeInteger(cap) && Number.isSafeInteger(minimumSalary) && minimumSalary > 0 && cap > 13 * minimumSalary;
  const dollarsPerWar = financials ? (cap - 13 * minimumSalary) / (41 - 14) : 0;
  const warOf = (bpm: number) => Math.max(0, (bpm - R.replacementBpm) * (R.roleMinutes / (82 * 48)) * R.warFactor);

  const components: ValuedComponent[] = [];
  for (const [side, assets] of [['IN', incoming], ['OUT', outgoing]] as const) for (const p of assets) {
    const role = p.roleFactor ?? 1;
    const availability = Math.min(1, Math.max(0, p.availability ?? 1));
    const years: YearValue[] = [];
    let ended = false, drift = 0;
    for (const [t, salary] of p.salaries.entries()) {
      if (t > 0 && p.age !== null && p.age !== undefined) drift = Math.min(R.agingClamp[1], Math.max(R.agingClamp[0], drift + agingStep(p.age + t - 1)));
      const bpm = p.bpm + drift;
      const weight = discountPerYear ** t;
      const war = warOf(bpm) * role * (t === 0 ? availability : 1);
      const market = war * dollarsPerWar;
      const value = market * winWeight;
      const term = p.terms?.[t];
      const guaranteed = Math.min(salary, Math.max(0, term?.guaranteed ?? salary));
      const option = term?.option ?? 'NONE';
      let decision: YearDecision, production: number, cost: number;
      if (ended) { decision = 'ENDED'; production = 0; cost = 0; }
      else if (option === 'TEAM') {
        // The team holding the option exercises it only when the year is worth its salary.
        if (value >= salary) { decision = 'EXERCISE'; production = value; cost = salary; } else { decision = 'DECLINE'; production = 0; cost = 0; ended = true; }
      } else if (option === 'PLAYER' || option === 'ETO') {
        // The player stays only when the salary beats his market (production at the league rate).
        if (salary >= market) { decision = 'OPT_IN'; production = value; cost = salary; } else { decision = 'OPT_OUT'; production = 0; cost = 0; ended = true; }
      } else if (value - salary < -guaranteed) {
        // Partial / non-guaranteed money: a losing year is waived and only the guarantee is owed.
        decision = 'WAIVE'; production = 0; cost = guaranteed;
      } else { decision = 'KEEP'; production = value; cost = salary; }
      years.push({ offset: t, weight, bpm, war, production, salary, guaranteed, option, decision, surplus: production - cost });
    }
    const productionDollars = years.reduce((n, y) => n + y.weight * y.production, 0);
    const salaryDollars = years.reduce((n, y) => n + y.weight * (y.production - y.surplus), 0);
    components.push({ id: p.id, side, projectedWar: years[0]?.war ?? 0, talentWar: warOf(p.bpm) * role,
      productionDollars, salaryDollars, surplusDollars: productionDollars - salaryDollars,
      evidence: p.evidence ?? 'CURRENT_SEASON', availability, years });
  }
  // PICK_VALUE_V1: a pick is pure surplus (no salary until it is used), discounted by years out at this
  // team's rate and weighted by its direction. It counts toward the quality floors at warShare of its
  // value-equivalent WAR, so a pick can support but never fully replace current production.
  const byPickId = (a: ValuedPick, b: ValuedPick) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const inPicks = [...input.incomingPicks ?? []].sort(byPickId);
  const outPicks = [...input.outgoingPicks ?? []].sort(byPickId);
  const hasPicks = inPicks.length + outPicks.length > 0;
  for (const [side, picks] of [['IN', inPicks], ['OUT', outPicks]] as const) for (const k of picks) {
    const value = directedPickValue(Math.max(0, k.value), k.yearsOut, direction, discountPerYear);
    components.push({ id: k.id, side, kind: 'PICK', projectedWar: 0,
      talentWar: dollarsPerWar > 0 ? PICK_VALUE_RULES.warShare * value / dollarsPerWar : 0,
      productionDollars: value, salaryDollars: 0, surplusDollars: value, evidence: 'RATINGS', availability: 1, years: [] });
  }
  const side = (s: 'IN' | 'OUT') => components.filter(c => c.side === s);
  const ins = side('IN').map(c => c.surplusDollars).sort((a, b) => b - a);
  // Diminish only incoming positive surplus after the largest asset; never discount bad money.
  const incomingValue = ins.reduce((n, v, i) => n + (v > 0 && i > 0 ? v * R.depthWeight : v), 0);
  const outgoingValue = side('OUT').reduce((n, c) => n + c.surplusDollars, 0);
  const incomingProduction = side('IN').reduce((n, c) => n + c.productionDollars, 0);
  const outgoingProduction = side('OUT').reduce((n, c) => n + c.productionDollars, 0);
  const negativeIn = new Set(side('IN').filter(c => c.surplusDollars < 0).map(c => c.id));

  // Roster: need credit counts only incoming assets with non-negative surplus (junk earns nothing).
  const removed = new Set(outgoing.map(p => p.id));
  const kept = input.roster.filter(p => !removed.has(p.id));
  const before = new Set(input.roster.map(p => p.position));
  const after = new Set([...kept, ...incoming.filter(p => !negativeIn.has(p.id))].map(p => p.position));
  const needDelta = (after.size - before.size) * R.needPerPosition;
  const afterAll = [...kept, ...incoming].map(p => p.position);
  const rosterBalance = GROUPS.every(g => !input.roster.some(p => g.includes(p.position)) || afterAll.some(pos => g.includes(pos)));
  const cashDelta = input.cashIn - input.cashOut;
  const utility = incomingValue - outgoingValue + needDelta + cashDelta;

  // Per-save, per-team seeded edge: no day, proposal or reload term can reroll it.
  const multiplier = 1 - R.edgeSpread + 2 * R.edgeSpread * new Rng(deriveSeed(input.saveSeed, input.teamId, 'edge-v3')).nextFloat();
  const edgeBase = R.edgeCapShare * (financials ? cap : 0);
  const edgeSize = R.edgeSizeShare * Math.max(incomingProduction, outgoingProduction);
  const difficulty = Number.isFinite(input.difficulty) ? Math.max(.5, Math.min(1.5, input.difficulty!)) : 1;
  const minimumEdge = Math.round(multiplier * (edgeBase + edgeSize) * difficulty);

  const talent = (s: 'IN' | 'OUT') => side(s).map(c => c.talentWar);
  const inWar = talent('IN'), outWar = talent('OUT');
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  // Bundle rule: at most one negative-surplus incoming asset counts toward the retention floor.
  const negWars = side('IN').filter(c => negativeIn.has(c.id)).map(c => c.talentWar);
  const retentionWar = sum(side('IN').filter(c => !negativeIn.has(c.id)).map(c => c.talentWar)) + Math.max(0, ...negWars);
  const quality = { largestIncomingWar: Math.max(0, ...inWar), largestOutgoingWar: Math.max(0, ...outWar),
    incomingWar: sum(inWar), outgoingWar: sum(outWar), retentionWar };
  const concentration = quality.largestIncomingWar >= R.concentrationFloor * quality.largestOutgoingWar;
  const productionRetention = quality.incomingWar >= R.retentionFloor * quality.outgoingWar;
  const bundle = negativeIn.size < 2 || retentionWar >= R.retentionFloor * quality.outgoingWar;

  // Cooldown: a near-identical copy of a proposal this team rejected within the window is refused.
  const ids = (xs: { id: string }[]) => xs.map(p => p.id).sort().join(',');
  const inKey = ids([...incoming, ...inPicks]), outKey = ids([...outgoing, ...outPicks]);
  const repeat = (input.memory?.rejections ?? []).find(r => { const age = days(r.date, input.date);
    return age >= 0 && age < R.cooldownDays && [...r.incoming].sort().join(',') === inKey && [...r.outgoing].sort().join(',') === outKey &&
      Math.abs(r.cashDelta - cashDelta) < minimumEdge; });
  // Split rule: recent executed legs with this partner plus this proposal must pass the quality floors.
  const legs = (input.memory?.legs ?? []).filter(l => { const age = days(l.date, input.date); return age >= 0 && age < R.splitWindowDays; });
  let split = true;
  if (legs.length) {
    const net = new Map<string, { side: 'IN' | 'OUT'; war: number; n: number }>();
    const add = (id: string, s: 'IN' | 'OUT', war: number) => {
      const prior = net.get(id);
      if (prior && prior.side !== s) { if (--prior.n === 0) net.delete(id); return; }
      net.set(id, { side: s, war, n: (prior?.n ?? 0) + 1 });
    };
    for (const l of [...legs].sort((a, b) => a.date.localeCompare(b.date))) for (const c of l.components) add(c.id, c.side, c.talentWar ?? c.projectedWar);
    for (const c of components) add(c.id, c.side, c.talentWar);
    const w = (s: 'IN' | 'OUT') => [...net.values()].filter(v => v.side === s).map(v => v.war);
    const cin = w('IN'), cout = w('OUT');
    split = Math.max(0, ...cin) >= R.concentrationFloor * Math.max(0, ...cout) && sum(cin) >= R.retentionFloor * sum(cout);
  }
  // A1 GAME convention (calibration question 2): no gross-value gate can veto a wide-margin offer.
  const positiveIncoming = incomingProduction > 0 || utility >= R.wideMarginEdges * minimumEdge;
  const checks = { financials, exchange: incoming.length + inPicks.length > 0 && outgoing.length + outPicks.length > 0, positiveIncoming, rosterBalance,
    concentration, productionRetention, bundle, cooldown: !repeat, split, edge: utility >= minimumEdge };
  const accepted = Object.values(checks).every(Boolean);
  const $ = (n: number) => `$${(n / 1e6).toFixed(2)}M`;
  const detail: Record<keyof typeof checks, [string, string]> = {
    financials: ['AI_FINANCIALS_UNAVAILABLE', 'Saved cap and minimum-salary inputs are missing or inconsistent.'],
    exchange: ['AI_ONE_SIDED', 'Each side must send at least one player.'],
    positiveIncoming: ['AI_NO_INCOMING_VALUE', `Incoming players project no production, and utility ${$(utility)} is short of the ${R.wideMarginEdges}x-edge margin ${$(R.wideMarginEdges * minimumEdge)} that would justify it.`],
    rosterBalance: ['AI_ROSTER_BALANCE', 'The trade would leave a covered position group (guards, forwards or centers) empty.'],
    concentration: ['AI_STAR_CONCENTRATION', `Best incoming player ${quality.largestIncomingWar.toFixed(2)} WAR is below ${R.concentrationFloor * 100}% of the best outgoing ${quality.largestOutgoingWar.toFixed(2)} WAR.`],
    productionRetention: ['AI_PRODUCTION_RETENTION', `Incoming ${quality.incomingWar.toFixed(2)} WAR is below ${R.retentionFloor * 100}% of outgoing ${quality.outgoingWar.toFixed(2)} WAR.`],
    bundle: ['AI_NEGATIVE_BUNDLE', `Several negative-value contracts supply the production; counting only one of them leaves ${retentionWar.toFixed(2)} WAR.`],
    cooldown: ['AI_NEGOTIATION_COOLDOWN', `This team rejected the same package on ${repeat?.date ?? ''}; it will not reconsider it for ${R.cooldownDays} days without a material change.`],
    split: ['AI_SPLIT_TRADE', `Combined with trades executed with this team in the last ${R.splitWindowDays} days, the package fails the quality floors.`],
    edge: ['AI_EDGE_NOT_MET', `Utility ${$(utility)} is below the required edge ${$(minimumEdge)}.`],
  };
  const reasons: TradeReason[] = accepted ? [{ code: 'AI_ACCEPTED', detail: `Utility ${$(utility)} clears the required edge ${$(minimumEdge)}.` }]
    : (Object.keys(checks) as (keyof typeof checks)[]).filter(k => !checks[k]).map(k => ({ code: detail[k][0], detail: detail[k][1] }));
  // Pick keys are added only when picks are present, so every pick-free seed is unchanged from V3.
  const seed = deriveSeed(input.saveSeed, input.teamId, 'surplus-v3', JSON.stringify({ financials: input.financials, incoming, outgoing,
    cashIn: input.cashIn, cashOut: input.cashOut, memory: input.memory ?? null, ...(hasPicks ? { inPicks, outPicks } : {}) }));
  return { teamId: input.teamId, date: input.date, dayIndex: input.dayIndex,
    version: 3, currency: 'SURPLUS_DOLLARS_V3', ...(hasPicks ? { pickModel: 'PICK_VALUE_V1' as const } : {}), economy: { source: 'CAP_BUDGET_PROXY_V1', cap, minimumSalary, dollarsPerWar, discountPerYear },
    quality, seed, direction, accepted, checks, reasons, utility, minimumEdge, edgeDetail: { base: edgeBase, size: edgeSize, multiplier },
    incomingValue, outgoingValue, needDelta, cashDelta, incomingProduction, components };
}
