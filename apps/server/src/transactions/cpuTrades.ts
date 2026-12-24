import { savedMetaRow, savedMetaRowIfAny } from '../save/settingsMemo.js';
import { gameSettings } from '../save/gameSettings.js';
import { captureOfferDelivery, isMutedOffer, pruneMutedOffers } from '../trades/offerDelivery.js';
import { tradeMarketView } from '../trades/market.js';
import { evaluateTrade, TRADE_AI_RULES, valuePick, type EvaluationInput, type TradeEvaluation, type ValuedPick, type ValuedPlayer } from '@nba/ai';
import {
  buildLeagueCalendar, capHit, phaseInfo, projectStepien, stepienInventory, teamSalary, type CalendarPhase, type DraftPick, type DraftSwapRule, type LeagueFinancials, type Trade,
} from '@nba/cba';
import { addDays, deriveSeed, diffDays, Rng } from '@nba/core';
import {
  contract, contractYear, deadMoney, draftPick, inboxMessage, person, pickProtection, saveMeta, season, swapRight, team, trade, tradeOffer, type SaveHandle,
} from '@nba/schema';
import { desc, eq } from 'drizzle-orm';
import { seasonFinancials } from '../save/financials.js';
import { savedPickSource } from '../save/pickSource.js';
import { legacyUnfreezeRestrictedPickIds } from '../offseason/frozenPickRepair.js';
import { recordEvents, type OffseasonEvent } from '../offseason/store.js';
import {
  type AcceptanceReuse, evaluationRoster, negotiationMemory, pickInput, strengthSeason, teamStrengths, valuationEnv, valuePlayer, type TeamStrength,
} from './acceptance.js';
import { certifiedStepienDistributions, certifiedStepienExchanges, readPickRightsContext } from '../season/pickRightsContext.js';
import { nextTradableDraftYear } from '../save/pickHorizon.js';
import { CONDITIONAL_CLAIM, type PickAssignmentMode } from './pickAssignments.js';
import {
  buildInspectBase, canonicalTradeContractModels, classifySavedClaim, executeTrade, inspect, normalizeTradeProposal, pickTradeBlockers, tradeCommitmentBlockerApplies, TradeError,
  unresolvedFirstRoundPicks, type InspectBase, type InspectOptions,
} from './tradeService.js';

/**
 * CPU-initiated trade generator with a quiet opening and deadline-weighted activity.
 *
 * Every rule and constant here is a labelled **GAME convention** (standing policy A1). The generator
 * only *searches*: each proposal it picks is re-checked by the same authoritative `inspect` path as a
 * user proposal (CBA `validateTrade`, persistence blockers, the SURPLUS_DOLLARS_V3 acceptance evaluator
 * with its slice-1 anti-exploit memory) and commits through the same `executeTrade` write path.
 *
 * Deterministic and replay-safe: the windows, proposers, partners and tie-breaks derive from
 * `deriveSeed(saveSeed, 'cpu-trades-v1', date)` and the saved state only. It runs inside the caller's
 * day transaction (in-season advance or offseason day), so a failed day rolls every trade back.
 * Trades with the user's team are never committed here: they become pending offers (CPU_TRADE_OFFER_V1)
 * that the user accepts or declines, and that expire.
 */
export const CPU_TRADE_RULES = {
  version: 1,
  inSeason: {
    /** No CPU trades in the first days of the season (rosters settle). */
    quietDays: 42,
    /** Fortnightly checks before the final month, then weekly on a seeded weekday. */
    earlyEvery: 14,
    warmupDays: 30,
    weeklyEvery: 7,
    /** Daily checks in the last N days up to and including the trade deadline. */
    rushDays: 14,
    /** More teams search for deals as the deadline approaches. */
    earlyProposers: 3,
    proposers: 6,
    rushProposers: 14,
  },
  offseason: {
    /** Daily checks on the first N days after the draft (PRE_FREE_AGENCY). */
    postDraftDays: 4,
    /** From the end of the moratorium: a check every `freeAgencyEvery` days for `freeAgencyDays` days. */
    freeAgencyDays: 28,
    freeAgencyEvery: 7,
    proposers: 3,
  },
  /** Committed CPU-to-CPU trades per day, at most. Teams that traded today do not trade again today. */
  maxTradesPerDay: 2,
  /** Deadline-day cap; daily checks already concentrate activity near the deadline. */
  maxTradesPerDeadlineDay: 2,
  /** Pure evaluator calls (pre-screen) per day, at most. */
  maxPrescreenPerDay: 400,
  /** Authoritative `inspect` calls per day (each ~0.1 s on the real league), at most. */
  maxFullValidationsPerDay: 5,
  partnersPerProposer: 6,
  targetsPerPartner: 3,
  /** Salary-legal packages screened per headline player, at most. */
  packagesPerHeadline: 8,
  /** Outgoing filler players per package, at most (1 = one-for-one, 2 = a fair 2-for-1). */
  maxPackagePlayers: 2,
  /** Picks the proposer may add as a sweetener, at most. */
  maxSweetenerPicks: 2,
  /**
   * Gap-sized sweetener (slice 3): when the cheapest picks do not close a value-only gap, try the cheapest
   * single picks whose value, discounted by this per year out, covers it; at most this many tries.
   */
  gapPickDiscount: 0.88, gapSweetenerTries: 2,
  /** A seller that needs no sweetener asks for one of the partner's cheapest few picks back (tries). */
  sellerAskTries: 3,
  /** How much own utility (share of the cap) the proposer will give up, by motive. */
  proposerPremiumShare: { BUY: 0.03, SELL: 0.02, RELIEF: 0.03, BALANCE: 0.015 },
  /** Proposer sampling weights by motive, and the deadline-rush multiplier for buyers and sellers. */
  proposerWeight: { BUY: 3, SELL: 2, RELIEF: 2, BALANCE: 1 },
  rushWeight: 1.5,
  /** Strength ranks (1 = weakest): the top and bottom thirds buy and sell (10 and 10 of 30 teams). */
  contenderShare: 1 / 3, rebuilderShare: 1 / 3,
  /** Players below this availability (injured) are not traded for or offered. */
  minAvailability: 0.5,
  /** Roster floor the generator keeps for both teams in season (standard contracts). */
  minStandardInSeason: 13,
  userOffer: {
    /** A CPU offer to the user's team expires after this many days (never after the trade deadline). */
    ttlDays: 3,
    /** Days between CPU offers to the user's team, at least; and one pending offer at a time. */
    minGapDays: 10,
    /** The user's side, valued by the same evaluator, may lose at most this share of the cap. */
    fairnessShare: 0.01,
  },
} as const;

export const CPU_OFFER_CODE = 'CPU_TRADE_OFFER_V1';
export type Motive = 'BUY' | 'SELL' | 'RELIEF' | 'BALANCE';
export type TradeWindow = 'WEEKLY' | 'DEADLINE' | 'POST_DRAFT' | 'FREE_AGENCY' | 'DRAFT';
type Phase = CalendarPhase;

/** Whether `date` is a CPU trade-check day in this season's calendar (pure). */
export function cpuTradeWindow(seasonYear: number, date: string, saveSeed: number): TradeWindow | null {
  const R = CPU_TRADE_RULES;
  const k = buildLeagueCalendar(seasonYear).keyDates;
  if (date >= addDays(k.regularSeasonStart, R.inSeason.quietDays) && date <= k.tradeDeadline) {
    if (diffDays(date, k.tradeDeadline) < R.inSeason.rushDays) return 'DEADLINE';
    const every = diffDays(date, k.tradeDeadline) > R.inSeason.warmupDays ? R.inSeason.earlyEvery : R.inSeason.weeklyEvery;
    const offset = deriveSeed(saveSeed, 'cpu-trade-weekday', seasonYear) % every;
    return (diffDays(k.regularSeasonStart, date) - offset) % every === 0 ? 'WEEKLY' : null;
  }
  const draftDay = diffDays(k.draftNight2, date);
  if (draftDay >= 1 && draftDay <= R.offseason.postDraftDays && date <= k.capYearEnd) return 'POST_DRAFT';
  const fa = diffDays(buildLeagueCalendar(seasonYear + 1).keyDates.moratoriumEnd, date);
  if (fa >= 0 && fa < R.offseason.freeAgencyDays && fa % R.offseason.freeAgencyEvery === 0) return 'FREE_AGENCY';
  return null;
}

interface Asset {
  id: string; teamId: string; position: string; age: number | null; salary: number; years: number;
  valued: ValuedPlayer; talent: number; aggregationOk: boolean;
}
/**
 * A pick the generator may move. `assignment` is set only for an existing conditional first-round claim
 * the shared Task 2E classifier accepts (CONDITIONAL_CLAIM); every other pick moves outright.
 */
interface PickAsset extends ValuedPick { round: number; draftYear: number; teamId: string; debtorTeamId: string; assignment?: PickAssignmentMode }
interface TeamState {
  id: string; user: boolean; roster: EvaluationInput['roster']; assets: Asset[]; picks: PickAsset[];
  onBlock: Set<string>; standard: number; payroll: number; strength: TeamStrength; motive: Motive; core: Set<string>;
}
interface Snapshot {
  date: string; dayIndex: number; phase: Phase; capSeason: number; seasonYear: number; saveSeed: number;
  userTeamId: string | null; lf: LeagueFinancials; offseason: boolean; teams: Map<string, TeamState>;
  financials: EvaluationInput['financials'];
  /** Stepien pre-screen (P4 inventory), memoized; the authoritative `inspect` still decides. */
  stepien: StepienScreen;
}

/**
 * A pure Stepien pre-screen on the same P4 inventory as the validator (`stepienInventory`). A team is
 * `clean` when its own worst-case inventory already passes; a receiver that is clean stays clean. A first
 * is `sendable` when its owner still passes without it. Only firsts that pass are ever offered, so the
 * generator does not spend authoritative validations on certain STEPIEN_VIOLATION refusals.
 */
class StepienScreen {
  private readonly cleanMemo = new Map<string, boolean>();
  private readonly sendMemo = new Map<string, boolean>();
  constructor(private readonly inventory: DraftPick[] | null, private readonly nextDraftYear: number, private readonly swaps: readonly DraftSwapRule[] = []) {}
  private passes(picks: readonly DraftPick[], teamId: string): boolean {
    const r = projectStepien(picks, this.nextDraftYear, [teamId], this.swaps);
    return !r.unavailable && r.violations.length === 0;
  }
  clean(teamId: string): boolean {
    if (!this.inventory) return false;
    return this.cleanMemo.get(teamId) ?? this.cleanMemo.set(teamId, this.passes(this.inventory, teamId)).get(teamId)!;
  }
  sendable(pickId: string, owner: string): boolean {
    if (!this.inventory || !this.clean(owner)) return false;
    const memo = this.sendMemo.get(pickId);
    if (memo !== undefined) return memo;
    const without = this.inventory.map(p => (p.id === pickId ? { ...p, currentOwnerId: '\u0000ELSEWHERE' } : p));
    const ok = this.passes(without, owner);
    this.sendMemo.set(pickId, ok);
    return ok;
  }
  /**
   * One first per side at most in the pre-screen: a pair needs a joint projection, left to `inspect`.
   * A conditional claim never goes back to its debtor (that would cancel the obligation; inspect refuses it).
   */
  allows(pick: PickAsset, from: string, to: string): boolean {
    if (pick.assignment && pick.debtorTeamId === to) return false;
    return pick.round !== 1 || (this.sendable(pick.id, from) && this.clean(to));
  }
}
export interface Candidate {
  proposer: string; partner: string; motive: Motive; proposal: Trade; score: number;
  counterparty: TradeEvaluation; proposerEval: TradeEvaluation; userSide?: TradeEvaluation;
}
export interface CpuTradeDayResult {
  date: string; window: TradeWindow | null; expiredOffers: number; proposers: string[];
  prescreened: number; validated: number; candidates: number;
  committed: { tradeId: string; teams: string[]; motive: Motive }[]; offers: string[];
  rejectedCodes: Record<string, number>; ms: number;
}

/** Process-wide counters for measurement (the season CLI and the per-day cost test read them). */
const metrics = { days: 0, windowDays: 0, ms: 0, prescreened: 0, validated: 0, candidates: 0, committed: 0, offers: 0, maxDayMs: 0 };
const rejectedTotals: Record<string, number> = {};
export function cpuTradeMetrics() { return { ...metrics, rejected: { ...rejectedTotals } }; }
export function resetCpuTradeMetrics() {
  for (const k of Object.keys(metrics) as (keyof typeof metrics)[]) metrics[k] = 0;
  for (const k of Object.keys(rejectedTotals)) delete rejectedTotals[k];
}

const GROUPS: Record<string, number> = { PG: 0, SG: 0, SF: 1, PF: 1, C: 2 };

/** The evaluator's healthy current-season WAR for a standard-role player (same formula as TRADE_AI_RULES). */
function warOf(bpm: number): number {
  const A = TRADE_AI_RULES;
  return Math.max(0, (bpm - A.replacementBpm) * (A.roleMinutes / (82 * 48)) * A.warFactor);
}
/** Slice-1 quality floors (concentration and production retention) for a team receiving `inc` and sending `out`. */
function floorsPass(inc: number[], out: number[]): boolean {
  const A = TRADE_AI_RULES;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return Math.max(0, ...inc) >= A.concentrationFloor * Math.max(0, ...out) && sum(inc) >= A.retentionFloor * sum(out);
}

/** Pre-screen salary check: mirrors `validateTrade`'s cap-room / matching / hard-cap rule (the validator decides). */
function salaryOk(t: TeamState, out: number, inc: number, outPlayers: number, lf: LeagueFinancials): boolean {
  if (inc === 0) return true;
  const post = t.payroll - out + inc;
  if (post <= lf.cap + lf.roomCushion) return true;
  const expanded = out <= lf.tradeBufferLow ? 2 * out + lf.tradeCushion : out <= lf.tradeBreakHigh ? out + lf.tradeBufferLow : 1.25 * out + lf.tradeCushion;
  if (inc > (post > lf.apron1 ? out : expanded)) return false;
  // Taking back more salary hard-caps at the First Apron; aggregating hard-caps at the Second.
  if (inc > out && post > lf.apron1) return false;
  if (outPlayers >= 2 && post > lf.apron2) return false;
  return true;
}

function loadSnapshot(save: SaveHandle, date: string, dayIndex: number, phase: Phase, rejected: Record<string, number>): Snapshot | null {
  const meta = savedMetaRow(save);
  const current = save.db.select().from(season).orderBy(desc(season.season)).get()!;
  const capSeason = date >= `${current.season + 1}-07-01` ? current.season + 1 : current.season;
  const fin = seasonFinancials(save, capSeason);
  if (!fin.ok) return null;
  const lf = fin.lf;
  const offseason = phaseInfo(phase).capHoldsApply;
  const contracts = save.db.select().from(contract).all();
  const book = canonicalTradeContractModels(save, contracts, save.db.select().from(contractYear).all(), capSeason);
  const unsupported = new Set<string>();
  for (const b of book.blockers) {
    rejected[b.code] = (rejected[b.code] ?? 0) + 1;
    for (const t of save.db.select({ id: team.id }).from(team).all()) {
      if (tradeCommitmentBlockerApplies(b, contracts, [t.id])) unsupported.add(t.id);
    }
  }
  // An unsupported book cannot safely supply payroll, roster needs, or assets to the search.
  // Skip its whole team, while allowing unrelated participants to continue deterministically.
  const models = new Map([...book.models].filter(([, c]) => !unsupported.has(c.teamId)));
  const contractRows = new Map(contracts.map(c => [c.id, c]));
  const env = valuationEnv(save, capSeason, date, models, [...models.values()].map(c => c.playerId));
  const strengths = teamStrengths(save, strengthSeason(save));
  const dead = save.db.select().from(deadMoney).all();
  const financials = { cap: lf.cap, minimumSalary: lf.minSalaryByYOS[0]! };
  // Picks: only those the trade service would move outright, never frozen (B8), plus existing conditional
  // claims the shared Task 2E classifier accepts (moved only as CONDITIONAL_CLAIM, never outright).
  const nextDraftYear = nextTradableDraftYear(current.season, date, phase);
  const pickState = { nextDraftYear, protections: save.db.select().from(pickProtection).all(), swaps: save.db.select().from(swapRight).all().filter(s => s.exercised === null), source: savedPickSource(save) };
  const livePicks = save.db.select().from(draftPick).all().filter(p => !p.extinguished && !p.resolvedPlayerId);
  // U16 (2H): an unrepaired unsupported legacy unfreeze is still frozen for CPU purposes too.
  const legacyRestricted = legacyUnfreezeRestrictedPickIds(save);
  const pickRows = livePicks.filter(p => !p.frozenPermanent && p.frozenTriggerSeason === null && !p.penaltyMoveToEnd && !legacyRestricted.has(p.id) &&
    p.draftYear <= nextDraftYear + 6 && pickTradeBlockers(p, pickState).length === 0);
  const claimCtx = { nextDraftYear, source: pickState.source, leagueSize: save.db.select({ id: team.id }).from(team).all().length, legacyRestricted };
  // Cheap pre-filter (an owed first with a TOP_N/EXTINGUISH row); the classifier, then inspect, decide.
  const claimIds = new Set(livePicks.filter(p => p.round === 1 && p.currentOwnerId !== p.originalOwnerId &&
    pickState.protections.some(r => r.pickId === p.id && r.kind === 'TOP_N' && r.fallback === 'EXTINGUISH'))
    .filter(p => { const r = classifySavedClaim(save, p, claimCtx); return r.ok && r.claim.creditorTeamId === p.currentOwnerId; })
    .map(p => p.id));
  const claimRows = livePicks.filter(p => claimIds.has(p.id));
  let inventory: DraftPick[] | null;
  let certifiedSwaps: DraftSwapRule[] = [];
  try {
    const unowned = unresolvedFirstRoundPicks(livePicks, pickState);
    const rightsContext = readPickRightsContext(save, {
      fromYear: Math.min(nextDraftYear, ...livePicks.map(p => p.draftYear)),
      toYear: Math.max(nextDraftYear + 6, ...livePicks.map(p => p.draftYear)), legacyRestricted,
    });
    if (rightsContext.unsupported.some(c => c.class === 'CLAIM')) throw new Error('Unsupported stored pick protection');
    // 2F1: the same certified exchange components inspect projects through their real rules (not P4).
    const certified = certifiedStepienExchanges(rightsContext, rightsContext.claims, nextDraftYear);
    for (const id of certified.pickIds) unowned.delete(id);
    certifiedSwaps = certified.rules;
    const distributed = certifiedStepienDistributions(rightsContext, rightsContext.claims, nextDraftYear);
    for (const id of distributed.pickIds) unowned.delete(id);
    inventory = stepienInventory(rightsContext.claims.map(p => ({ ...p, currentOwnerId: distributed.owners[p.id] ?? p.currentOwnerId })), [...unowned]);
  } catch {
    inventory = null; // unsupported stored protection: inspect refuses every pick trade, so offer no firsts
  }
  const pickValue = (p: typeof pickRows[number]): PickAsset | null => {
    const input = pickInput(p, pickState.protections, pickState.swaps, nextDraftYear, () => strengths);
    if ('reason' in input) return null;
    // A claim's value is the existing PICK_VALUE_V1 protected-pick value (its protected mass removed); no fallback value is added.
    return { id: p.id, value: valuePick(input, lf.cap).value, yearsOut: input.yearsOut, round: p.round, draftYear: p.draftYear, teamId: p.currentOwnerId,
      debtorTeamId: p.originalOwnerId, ...(claimIds.has(p.id) ? { assignment: CONDITIONAL_CLAIM } : {}) };
  };
  const market = tradeMarketView(save);
  const untouchable = new Set(market.tags.filter(t => t.status === 'UNTOUCHABLE').map(t => `${t.kind}:${t.assetId}`));
  const onBlock = new Set(market.tags.filter(t => t.status === 'ON_THE_BLOCK').map(t => `${t.kind}:${t.assetId}`));
  const teams = new Map<string, TeamState>();
  for (const t of save.db.select({ id: team.id }).from(team).all().map(r => r.id).sort()) {
    if (unsupported.has(t)) continue;
    const slots = env.slots.filter(s => s.teamId === t);
    const assets: Asset[] = [];
    for (const s of slots) {
      if (s.slotType !== 'STANDARD' || (t === meta.userTeamId && untouchable.has(`PLAYER:${s.playerId}`))) continue;
      const p = env.people.get(s.playerId);
      const c = env.contractsByPlayer.get(s.playerId)?.[0];
      const row = c ? contractRows.get(c.id) : undefined;
      if (!p || !c || !row || c.type === 'TWO_WAY' || row.poisonPillActive || row.over38Adjust || row.offerSheetArenasAveraging) continue;
      if (p.noTradeClause || (p.implicitVetoUntil !== null && date <= p.implicitVetoUntil)) continue;
      if (p.tradeEligibleDate && date < p.tradeEligibleDate) continue;
      if (p.reacquireBlocks?.some(b => date < b.until)) continue;
      const v = valuePlayer(env, s.playerId, t);
      if ('reason' in v || (v.availability ?? 1) < CPU_TRADE_RULES.minAvailability) continue;
      assets.push({ id: s.playerId, teamId: t, position: v.position, age: v.age ?? null, salary: capHit(c, capSeason), years: v.salaries.length,
        valued: v, talent: v.bpm, aggregationOk: !p.aggregationEligibleDate || date >= p.aggregationEligibleDate });
    }
    const books = { contracts: [...models.values()].filter(c => c.teamId === t), capHolds: [], deadMoney: dead.filter(d => d.teamId === t).map(d => ({ season: d.season, amount: d.amount })) };
    const payroll = teamSalary(books, capSeason, lf, { offseason });
    const strength = strengths.get(t)!;
    const R = CPU_TRADE_RULES;
    const motive: Motive = payroll > lf.apron1 ? 'RELIEF' : strength.rank > strengths.size * (1 - R.contenderShare) ? 'BUY'
      : strength.rank <= strengths.size * R.rebuilderShare ? 'SELL' : 'BALANCE';
    const picks: PickAsset[] = [...pickRows, ...claimRows].filter(p => p.currentOwnerId === t && !(t === meta.userTeamId && untouchable.has(`PICK:${p.id}`))).flatMap(p => pickValue(p) ?? [])
      .sort((a, b) => a.value - b.value || a.id.localeCompare(b.id));
    const core = new Set([...assets].sort((a, b) => b.talent - a.talent || a.id.localeCompare(b.id)).slice(0, 3).map(a => a.id));
    teams.set(t, { id: t, user: t === meta.userTeamId, roster: evaluationRoster(env, t), assets, picks, onBlock,
      standard: slots.filter(s => s.slotType === 'STANDARD').length, payroll, strength, motive, core });
  }
  return { date, dayIndex, phase, capSeason, seasonYear: current.season, saveSeed: meta.saveSeed, userTeamId: meta.userTeamId, lf, offseason, teams, financials,
    stepien: new StepienScreen(inventory, nextDraftYear, certifiedSwaps) };
}

/** Deterministic weighted sample without replacement. */
function sample<T>(rng: Rng, items: T[], weight: (t: T) => number, n: number): T[] {
  const pool = [...items], out: T[] = [];
  while (out.length < n && pool.length) {
    const w = pool.map(weight);
    if (w.every(x => x <= 0)) break;
    const i = rng.weightedIndex(w);
    out.push(pool.splice(i, 1)[0]!);
  }
  return out;
}

const PARTNER_FIT: Record<Motive, Record<Motive, number>> = {
  BUY: { SELL: 3, RELIEF: 2, BALANCE: 1, BUY: 0.25 },
  SELL: { BUY: 3, BALANCE: 1.5, RELIEF: 0.5, SELL: 0.25 },
  RELIEF: { SELL: 2, BALANCE: 2, BUY: 1, RELIEF: 0 },
  BALANCE: { BALANCE: 1, BUY: 1, SELL: 1, RELIEF: 1 },
};

class Budget {
  prescreened = 0; validated = 0;
  constructor(readonly maxPrescreen: number, readonly maxValidations: number) {}
  /** Whether `n` more pure evaluator calls fit in today's bound. */
  canScreen(n = 1) { return this.prescreened + n <= this.maxPrescreen; }
}

/** The generator's PICK leg: a classifier-approved claim carries its mode (and only the mode: no terms). */
export const cpuPickLeg = (k: Pick<PickAsset, 'id' | 'assignment'>, from: string, to: string) => ({ kind: 'PICK' as const, pickId: k.id, from, to, ...(k.assignment ? { assignment: k.assignment } : {}) });
function proposalOf(p: TeamState, q: TeamState, give: Asset[], get: Asset[], givePicks: PickAsset[], getPicks: PickAsset[]): Trade {
  return { teams: [p.id, q.id], assets: [
    ...give.map(a => ({ kind: 'PLAYER' as const, playerId: a.id, from: p.id, to: q.id })),
    ...givePicks.map(k => cpuPickLeg(k, p.id, q.id)),
    ...get.map(a => ({ kind: 'PLAYER' as const, playerId: a.id, from: q.id, to: p.id })),
    ...getPicks.map(k => cpuPickLeg(k, q.id, p.id)),
  ] };
}

/** Test/diagnostic view of the snapshot's movable picks (same snapshot the generator searches). */
export interface CpuPickView { id: string; round: number; draftYear: number; value: number; yearsOut: number; teamId: string; debtorTeamId: string;
  assignment?: PickAssignmentMode; /** Stepien pre-screen: the owner still passes without it (seconds: always). */ sendable: boolean }
export function cpuPickInventory(save: SaveHandle, date: string, phase: Phase): Map<string, CpuPickView[]> {
  const meta = savedMetaRowIfAny(save);
  const snap = meta ? loadSnapshot(save, date, meta.dayIndex, phase, {}) : null;
  if (!snap) return new Map();
  return new Map([...snap.teams.values()].map(t => [t.id, t.picks.map(k => ({ ...k, sendable: k.round !== 1 || snap.stepien.sendable(k.id, t.id) }))]));
}

const strip = (k: PickAsset): ValuedPick => ({ id: k.id, value: k.value, yearsOut: k.yearsOut });

/** Refused only because the value falls short (edge, or the incoming-value sanity check). */
function valueShortOnly(e: TradeEvaluation): boolean {
  return Object.entries(e.checks).every(([k, ok]) => ok || k === 'edge' || k === 'positiveIncoming');
}

/**
 * Searches one proposer's candidates with the pure evaluator. The counterparty must accept (all V3
 * checks); the proposer must keep utility above minus its motive premium and pass its own roster checks.
 */
function proposerCandidates(snap: Snapshot, save: SaveHandle, p: TeamState, rng: Rng, budget: Budget, memo: Map<string, NonNullable<EvaluationInput['memory']>>,
  partnersAllowed: (q: TeamState) => boolean, rejected: Record<string, number>): Candidate[] {
  const R = CPU_TRADE_RULES;
  const lf = snap.lf;
  const memory = (proposer: string, teamId: string) => {
    const key = `${proposer}>${teamId}`;
    return memo.get(key) ?? memo.set(key, negotiationMemory(save, proposer, teamId, snap.date)).get(key)!;
  };
  const evaluate = (teamId: string, proposer: string, inc: Asset[], out: Asset[], incPicks: PickAsset[], outPicks: PickAsset[]) => {
    budget.prescreened++;
    const t = snap.teams.get(teamId)!;
    return evaluateTrade({ saveSeed: snap.saveSeed, dayIndex: snap.dayIndex, date: snap.date, teamId, financials: snap.financials, roster: t.roster,
      incoming: inc.map(a => a.valued), outgoing: out.map(a => a.valued), cashIn: 0, cashOut: 0,
      ...(incPicks.length || outPicks.length ? { incomingPicks: incPicks.map(strip), outgoingPicks: outPicks.map(strip) } : {}),
      memory: memory(proposer, teamId) });
  };
  const premium = R.proposerPremiumShare[p.motive] * lf.cap;
  /** The proposer's own willingness: its utility clears minus its premium, and its roster checks pass. */
  const proposerOk = (e: TradeEvaluation) => {
    const shedding = p.motive === 'SELL' || p.motive === 'RELIEF';
    const c = e.checks;
    return e.utility >= -premium && c.financials && c.exchange && c.rosterBalance && c.bundle &&
      (shedding || (c.concentration && c.productionRetention && c.positiveIncoming));
  };
  // Offseason trades are head-count neutral: CPU roster building (free agency, rollover trim)
  // owns standard-roster counts in the offseason, so a trade never moves a club off its count.
  const rosterOk = (t: TeamState, outN: number, inN: number) => {
    if (snap.offseason) return outN === inN;
    const post = t.standard - outN + inN;
    return post <= 15 && post >= Math.min(t.standard, R.minStandardInSeason);
  };
  const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : 0; };

  const partners = sample(rng, [...snap.teams.values()].filter(q => q.id !== p.id && partnersAllowed(q)),
    q => PARTNER_FIT[p.motive][q.motive] + 0.1, R.partnersPerProposer);
  const out: Candidate[] = [];
  for (const q of partners) {
    if (!budget.canScreen()) break;
    // Headline asset and direction by motive.
    const rotation = median(p.assets.map(a => a.talent));
    let headlines: { asset: Asset; acquire: boolean }[];
    if (p.motive === 'BUY') {
      headlines = q.assets.filter(a => !q.core.has(a.id) || q.motive === 'SELL').filter(a => a.talent > rotation + 0.5 && (a.age ?? 30) >= 23)
        .sort((a, b) => b.talent - a.talent || a.id.localeCompare(b.id)).slice(0, R.targetsPerPartner).map(asset => ({ asset, acquire: true }));
    } else if (p.motive === 'SELL') {
      headlines = p.assets.filter(a => (a.age ?? 0) >= 27 && a.talent >= 0.5)
        .sort((a, b) => b.talent - a.talent || a.id.localeCompare(b.id)).slice(0, R.targetsPerPartner).map(asset => ({ asset, acquire: false }));
    } else if (p.motive === 'RELIEF') {
      headlines = p.assets.filter(a => a.salary >= 0.05 * lf.cap && !p.core.has(a.id))
        .sort((a, b) => b.salary - a.salary || a.id.localeCompare(b.id)).slice(0, R.targetsPerPartner).map(asset => ({ asset, acquire: false }));
    } else {
      const count = [0, 0, 0];
      for (const r of p.roster) count[GROUPS[r.position] ?? 0]!++;
      const need = count.indexOf(Math.min(...count));
      headlines = q.assets.filter(a => GROUPS[a.position] === need && !q.core.has(a.id) && a.talent > rotation)
        .sort((a, b) => b.talent - a.talent || a.id.localeCompare(b.id)).slice(0, R.targetsPerPartner).map(asset => ({ asset, acquire: true }));
    }
    // Explicitly marketed players can be headline targets regardless of inferred motive/core.
    // Keep the original search byte-for-byte equivalent when no active block tags exist.
    const marketed = q.user ? q.assets.filter(a => q.onBlock.has(`PLAYER:${a.id}`))
      .sort((a, b) => b.talent - a.talent || a.id.localeCompare(b.id)).map(asset => ({ asset, acquire: true })) : [];
    if (marketed.length) headlines = [...marketed, ...headlines.filter(h => !marketed.some(m => m.asset.id === h.asset.id))].slice(0, R.targetsPerPartner);
    for (const { asset: h, acquire } of headlines) {
      if (!budget.canScreen()) break;
      // The other side's package: one or two non-core players from the side sending the matching salary.
      const payer = acquire ? p : q, receiver = acquire ? q : p;
      // Packages must be able to pass the slice-1 quality floors for the counterparty (and for a proposer
      // that is not shedding production), so only near-equal current production is screened; the
      // closest production and salary come first. Star-for-filler consolidation is refused by design.
      const hw = warOf(h.talent);
      const pool = payer.assets.filter(a => (!payer.core.has(a.id) || payer.onBlock.has(`PLAYER:${a.id}`)) && a.id !== h.id);
      const raw: Asset[][] = pool.map(a => [a]);
      if (R.maxPackagePlayers >= 2) for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) {
        if (pool[i]!.aggregationOk && pool[j]!.aggregationOk) raw.push([pool[i]!, pool[j]!]);
      }
      const shedding = p.motive === 'SELL' || p.motive === 'RELIEF';
      const packages = raw.filter(pkg => {
        const pw = pkg.map(a => warOf(a.talent));
        // Counterparty floors: q receives `acquire ? pkg : [h]` and sends the other side.
        const qOk = acquire ? floorsPass(pw, [hw]) : floorsPass([hw], pw);
        const pOk = shedding || (acquire ? floorsPass([hw], pw) : floorsPass(pw, [hw]));
        return qOk && pOk;
      }).map(pkg => ({ pkg, gap: Math.abs(pkg.reduce((n, a) => n + warOf(a.talent), 0) - hw) + Math.abs(pkg.reduce((n, a) => n + a.salary, 0) - h.salary) / lf.cap }))
        .sort((a, b) => a.gap - b.gap || a.pkg.length - b.pkg.length || a.pkg.map(x => x.id).join().localeCompare(b.pkg.map(x => x.id).join()))
        .map(x => x.pkg);
      let tried = 0;
      for (const pkg of packages) {
        if (!budget.canScreen() || tried >= R.packagesPerHeadline) break;
        const pkgSalary = pkg.reduce((n, a) => n + a.salary, 0);
        if (p.motive === 'RELIEF' && pkgSalary > 0.85 * h.salary) continue;
        // Salary/roster pre-screen for both teams (headline goes payer <- receiver direction).
        const okPayer = salaryOk(payer, pkgSalary, h.salary, pkg.length, lf) && rosterOk(payer, pkg.length, 1);
        const okReceiver = salaryOk(receiver, h.salary, pkgSalary, 1, lf) && rosterOk(receiver, 1, pkg.length);
        if (!okPayer || !okReceiver) continue;
        tried++;
        const give = acquire ? pkg : [h], get = acquire ? [h] : pkg;
        if (q.user) {
          if (!budget.canScreen(2)) break;
          // An offer to the user: the authoritative path judges the CPU proposer as the counterparty, so the
          // proposer must fully accept its own offer; the user's side must be fair enough to be worth reading.
          const pe = evaluate(p.id, q.id, get, give, [], []);
          const userSide = evaluate(q.id, p.id, give, get, [], []);
          if (!pe.accepted || userSide.utility < -R.userOffer.fairnessShare * lf.cap) { rejected.USER_OFFER_UNFIT = (rejected.USER_OFFER_UNFIT ?? 0) + 1; continue; }
          out.push({ proposer: p.id, partner: q.id, motive: p.motive, proposal: proposalOf(p, q, give, get, [], []),
            score: pe.utility + rng.nextFloat() * 1000, counterparty: pe, proposerEval: pe, userSide });
          break;
        }
        // Counterparty first; add the proposer's cheapest picks (at most two) until it accepts. Firsts are
        // offered only when the Stepien pre-screen passes for this pair (P4 inventory).
        const offerable = p.picks.filter(k => snap.stepien.allows(k, p.id, q.id));
        const blocked = (e: TradeEvaluation) => e.checks.cooldown === false || e.checks.split === false || e.checks.concentration === false || e.checks.rosterBalance === false;
        let givePicks: PickAsset[] = [];
        const bare = evaluate(q.id, p.id, give, get, givePicks, []);
        let qe = bare;
        for (const k of offerable) {
          if (qe.accepted || givePicks.length >= R.maxSweetenerPicks || !budget.canScreen(2) || blocked(qe)) break;
          if (k.round === 1 && givePicks.some(x => x.round === 1)) continue; // one first per side (StepienScreen)
          givePicks.push(k);
          qe = evaluate(q.id, p.id, give, get, givePicks, []);
        }
        // Gap-sized sweetener: when only value is short, the cheapest single pick that could cover the
        // missing edge (usually a first). Bounded tries; the evaluator decides.
        if (!qe.accepted && !blocked(bare) && valueShortOnly(bare)) {
          const gap = bare.minimumEdge - bare.utility;
          for (const k of offerable.filter(k => k.value * R.gapPickDiscount ** k.yearsOut >= gap).slice(0, R.gapSweetenerTries)) {
            if (!budget.canScreen(2)) break; // keep one call for the proposer's own evaluation
            const e = evaluate(q.id, p.id, give, get, [k], []);
            if (e.accepted) { qe = e; givePicks = [k]; break; }
          }
        }
        if (!qe.accepted) { for (const r of qe.reasons) rejected[r.code] = (rejected[r.code] ?? 0) + 1; continue; }
        if (!budget.canScreen()) break;
        // A seller that needed no sweetener asks for a pick back: first the partner's cheapest Stepien-legal
        // first; failing that, the most valuable of its cheapest few seconds it still accepts (ascending,
        // stop at the first refusal).
        let getPicks: PickAsset[] = [];
        if (p.motive === 'SELL' && givePicks.length === 0) {
          const askable = q.picks.filter(k => snap.stepien.allows(k, q.id, p.id));
          if (q.user && q.onBlock.size) askable.sort((a, b) => Number(q.onBlock.has(`PICK:${b.id}`)) - Number(q.onBlock.has(`PICK:${a.id}`)));
          const first = askable.find(k => k.round === 1);
          if (first && budget.canScreen(2)) {
            const e = evaluate(q.id, p.id, give, get, [], [first]);
            if (e.accepted) { qe = e; getPicks = [first]; }
          }
          if (!getPicks.length) for (const k of askable.filter(k => k.round === 2).slice(0, R.sellerAskTries)) {
            if (!budget.canScreen(2)) break; // keep one call for the proposer's own evaluation
            const e = evaluate(q.id, p.id, give, get, [], [k]);
            if (!e.accepted) break;
            qe = e; getPicks = [k];
          }
        }
        const pe = evaluate(p.id, q.id, get, give, getPicks, givePicks);
        if (!proposerOk(pe)) { rejected.PROPOSER_UNWILLING = (rejected.PROPOSER_UNWILLING ?? 0) + 1; continue; }
        out.push({ proposer: p.id, partner: q.id, motive: p.motive, proposal: proposalOf(p, q, give, get, givePicks, getPicks),
          score: pe.utility + rng.nextFloat() * 1000, counterparty: qe, proposerEval: pe });
        break; // best package for this headline found
      }
    }
  }
  return out;
}

function nameOf(save: SaveHandle, teamId: string): string {
  const t = save.db.select().from(team).where(eq(team.id, teamId)).get();
  return t ? `${t.city} ${t.name}` : teamId;
}

function describe(save: SaveHandle, proposal: Trade, teamId: string): string {
  return offerAssets(save, proposal).filter(a => a.to === teamId).map(a => a.label).join(', ') || 'nothing';
}

/** Expire pending CPU offers to the user that passed their expiry date. Returns how many expired. */
export function expireCpuOffers(save: SaveHandle, date: string): number {
  let n = 0;
  for (const o of save.db.select().from(tradeOffer).where(eq(tradeOffer.status, 'PROPOSED')).all()) {
    const offer = readOffer(o);
    if (!offer || offer.expires >= date) continue;
    save.db.update(tradeOffer).set({ status: 'EXPIRED' }).where(eq(tradeOffer.id, o.id)).run();
    save.db.update(inboxMessage).set({ resolved: true }).where(eq(inboxMessage.id, `offer-${o.id}`)).run();
    n++;
  }
  pruneMutedOffers(save);
  return n;
}

export type StoredPickMode = 'OUTRIGHT' | PickAssignmentMode;
export interface StoredCpuOffer { proposal: Trade; expires: string; window: TradeWindow; motive: Motive; proposer: string;
  draft?: { pickId: string; expiresAt: number };
  proposerUtility: number; userUtility: number | null;
  /**
   * Task 2E: the generator's own record of every PICK leg's mode, written with the offer. Acceptance
   * requires it to agree with each leg; it is never inferred from untyped rows. Offers without PICK legs
   * (every offer the generator wrote before 2E) need none.
   */
  pickModes?: Record<string, StoredPickMode> }
export function readOffer(o: typeof tradeOffer.$inferSelect): StoredCpuOffer | null {
  const note = o.legalityResult?.warnings.find(w => w.code === CPU_OFFER_CODE);
  if (!note) return null;
  try { return JSON.parse(note.detail) as StoredCpuOffer; } catch { return null; }
}

/** The persisted legality note of a CPU offer, with the pick-mode authority derived from its own legs. */
export function cpuOfferLegality(stored: Omit<StoredCpuOffer, 'pickModes'>, generator: Record<string, unknown>) {
  const pickModes = Object.fromEntries(stored.proposal.assets.flatMap(a => (a.kind === 'PICK' ? [[a.pickId, a.assignment ?? 'OUTRIGHT'] as const] : [])));
  return { legal: true, violations: [], warnings: [{ code: CPU_OFFER_CODE, detail: JSON.stringify({ ...stored, pickModes, generator }) }] };
}

/**
 * The stored proposal, strictly re-validated (same boundary as an HTTP body), with every PICK leg's mode
 * matching the offer's recorded authority. A missing or disagreeing record refuses: a leg never silently
 * becomes outright, and a mode is never guessed.
 */
function storedOfferProposal(stored: StoredCpuOffer): { proposal: Trade } | { reason: string } {
  let proposal: Trade;
  try { proposal = normalizeTradeProposal(stored.proposal); } catch (error) {
    if (error instanceof TradeError) return { reason: `The stored offer is malformed (${error.code}): ${error.message} Nothing was traded.` };
    throw error;
  }
  const legs = proposal.assets.flatMap(a => (a.kind === 'PICK' ? [a] : []));
  if (!legs.length) return { proposal };
  const modes = stored.pickModes;
  if (!modes || typeof modes !== 'object' || Array.isArray(modes)) {
    return { reason: 'The stored offer has no pick-mode authority (OFFER_MODE_AUTHORITY_MISSING): its pick legs cannot be executed outright or as conditional claims. Nothing was traded.' };
  }
  const extra = Object.keys(modes).filter(id => !legs.some(a => a.pickId === id)).sort();
  const wrong = legs.filter(a => modes[a.pickId] !== (a.assignment ?? 'OUTRIGHT')).map(a => `${a.pickId} (recorded ${String(modes[a.pickId] ?? 'none')}, leg ${a.assignment ?? 'OUTRIGHT'})`);
  if (wrong.length || extra.length) {
    return { reason: `The stored offer's pick-mode authority disagrees with its legs (OFFER_MODE_AUTHORITY_MISMATCH): ${[...wrong, ...extra.map(id => `${id} (no leg)`)].join(', ')}. Nothing was traded.` };
  }
  return { proposal };
}

/**
 * One day of CPU trade activity. Call inside the day's write transaction. `clock` overrides the saved
 * date/day index/phase when the caller's loop has not written them yet (multi-day advance).
 */
export function runCpuTradeDay(save: SaveHandle, date: string, clock?: { dayIndex: number; phase: Phase }): CpuTradeDayResult {
  const started = performance.now();
  const result: CpuTradeDayResult = { date, window: null, expiredOffers: 0, proposers: [], prescreened: 0, validated: 0, candidates: 0,
    committed: [], offers: [], rejectedCodes: {}, ms: 0 };
  const finish = () => {
    result.ms = performance.now() - started;
    metrics.days++; metrics.ms += result.ms; metrics.maxDayMs = Math.max(metrics.maxDayMs, result.ms);
    if (result.window) metrics.windowDays++;
    metrics.prescreened += result.prescreened; metrics.validated += result.validated; metrics.candidates += result.candidates;
    for (const [k, n] of Object.entries(result.rejectedCodes)) rejectedTotals[k] = (rejectedTotals[k] ?? 0) + n;
    metrics.committed += result.committed.length; metrics.offers += result.offers.length;
    return result;
  };
  if (!save.sqlite.inTransaction) throw new Error('runCpuTradeDay must run inside the day transaction');
  result.expiredOffers = expireCpuOffers(save, date);
  const meta = savedMetaRowIfAny(save);
  const current = save.db.select().from(season).orderBy(desc(season.season)).get();
  if (!meta || !current) return finish();
  const phase = clock?.phase ?? current.phase;
  const dayIndex = clock?.dayIndex ?? meta.dayIndex;
  result.window = cpuTradeWindow(current.season, date, meta.saveSeed);
  if (!result.window || !phaseInfo(phase).allowsTrades) return finish();
  const frequency = gameSettings(meta.settings).cpuTradeFrequency;
  // A separate stream preserves the default trade sequence and prevents reload rerolls.
  if (frequency === 0 || frequency < 1 && new Rng(deriveSeed(meta.saveSeed, 'cpu-trade-frequency', date)).nextFloat() >= frequency) return finish();
  const snap = loadSnapshot(save, date, dayIndex, phase, result.rejectedCodes);
  if (!snap) return finish();
  const R = CPU_TRADE_RULES;
  const rng = new Rng(deriveSeed(meta.saveSeed, 'cpu-trades-v1', date));
  const budget = new Budget(R.maxPrescreenPerDay, R.maxFullValidationsPerDay);
  const rush = result.window === 'DEADLINE';
  const early = result.window === 'WEEKLY' && diffDays(date, buildLeagueCalendar(current.season).keyDates.tradeDeadline) > R.inSeason.warmupDays;
  const baseCount = result.window === 'WEEKLY' ? early ? R.inSeason.earlyProposers : R.inSeason.proposers : rush ? R.inSeason.rushProposers : R.offseason.proposers;
  const count = Math.ceil(baseCount * Math.max(1, frequency));
  const cpuTeams = [...snap.teams.values()].filter(t => !t.user);
  const proposers = sample(rng, cpuTeams, t => R.proposerWeight[t.motive] * (rush && (t.motive === 'BUY' || t.motive === 'SELL') ? R.rushWeight : 1), count);
  result.proposers = proposers.map(p => p.id);

  // User offers: one pending at a time, a minimum gap between offers, never after the deadline.
  const offers = save.db.select().from(tradeOffer).all().filter(o => readOffer(o));
  const userGate = !!snap.userTeamId && !offers.some(o => o.status === 'PROPOSED') &&
    !offers.some(o => diffDays(o.createdDate, date) < R.userOffer.minGapDays);
  const memo = new Map<string, NonNullable<EvaluationInput['memory']>>();
  const candidates: Candidate[] = [];
  for (const p of proposers) {
    candidates.push(...proposerCandidates(snap, save, p, rng, budget, memo, q => !q.user || userGate, result.rejectedCodes));
  }
  result.candidates = candidates.length;
  candidates.sort((a, b) => b.score - a.score || a.proposer.localeCompare(b.proposer));
  const traded = new Set<string>();
  const insp: InspectOptions = { clock: { date, dayIndex, phase }, version: false };
  const seed = deriveSeed(meta.saveSeed, 'cpu-trades-v1', date);
  const maxTrades = rush ? R.maxTradesPerDeadlineDay : R.maxTradesPerDay;
  for (const c of candidates) {
    if (budget.validated >= budget.maxValidations || result.committed.length >= maxTrades) break;
    if (traded.has(c.proposer) || traded.has(c.partner)) continue;
    const toUser = c.partner === snap.userTeamId;
    if (toUser && result.offers.length) continue;
    if (toUser && tradeMarketView(save).tags.some(t => t.status === 'UNTOUCHABLE' && c.proposal.assets.some(a => a.from === t.teamId
      && (a.kind === 'PLAYER' && t.kind === 'PLAYER' && a.playerId === t.assetId || a.kind === 'PICK' && t.kind === 'PICK' && a.pickId === t.assetId)))) continue;
    budget.validated++;
    let inspection;
    try {
      inspection = inspect(save, c.proposal, toUser ? insp : { ...insp, cpuProposerTeamId: c.proposer });
    } catch (error) {
      if (error instanceof TradeError) { result.rejectedCodes[error.code] = (result.rejectedCodes[error.code] ?? 0) + 1; continue; }
      throw error;
    }
    const { preview } = inspection;
    if (!preview.committable) {
      for (const v of [...preview.validation.violations, ...preview.blockers]) result.rejectedCodes[`FULL:${v.code}`] = (result.rejectedCodes[`FULL:${v.code}`] ?? 0) + 1;
      continue;
    }
    const generator = { version: R.version, window: result.window, seed, motive: c.motive, proposer: c.proposer, partner: c.partner,
      score: Math.round(c.score), strengthRanks: { [c.proposer]: snap.teams.get(c.proposer)!.strength.rank, [c.partner]: snap.teams.get(c.partner)!.strength.rank },
      payroll: { [c.proposer]: snap.teams.get(c.proposer)!.payroll, [c.partner]: snap.teams.get(c.partner)!.payroll } };
    const proposerSummary = { teamId: c.proposerEval.teamId, direction: c.proposerEval.direction, utility: c.proposerEval.utility, minimumEdge: c.proposerEval.minimumEdge,
      incomingValue: c.proposerEval.incomingValue, outgoingValue: c.proposerEval.outgoingValue, needDelta: c.proposerEval.needDelta,
      reasons: c.proposerEval.reasons.map(r => r.code), components: c.proposerEval.components.map(k => ({ id: k.id, side: k.side, ...(k.kind ? { kind: k.kind } : {}), surplusDollars: k.surplusDollars, talentWar: k.talentWar })) };
    if (toUser) {
      const deadline = buildLeagueCalendar(snap.seasonYear).keyDates.tradeDeadline;
      const ttl = addDays(date, R.userOffer.ttlDays);
      const expires = date <= deadline && ttl > deadline ? deadline : ttl;
      const id = `cpuoffer-${date}-${c.proposer}`;
      const stored: Omit<StoredCpuOffer, 'pickModes'> = { proposal: c.proposal, expires, window: result.window, motive: c.motive, proposer: c.proposer,
        proposerUtility: preview.acceptance?.utility ?? c.proposerEval.utility, userUtility: c.userSide?.utility ?? null };
      save.db.insert(tradeOffer).values({ id, createdDate: date, proposerTeamId: c.proposer, teamIds: [...c.proposal.teams].sort(), isUserInvolved: true,
        status: 'PROPOSED', roundNumber: 1, parentOfferId: null, legalityResult: cpuOfferLegality(stored, generator) }).run();
      if (captureOfferDelivery(save, id)) save.db.insert(inboxMessage).values({ id: `offer-${id}`, date, category: 'TRADE', from: `${nameOf(save, c.proposer)} front office`,
        subject: `Trade offer from the ${nameOf(save, c.proposer)}`,
        body: [`They would send: ${describe(save, c.proposal, snap.userTeamId!)}.`, `They ask for: ${describe(save, c.proposal, c.proposer)}.`,
          `The offer expires after ${expires}. It is never executed unless you accept it.`].join('\n'),
        actions: [{ id: 'accept', label: 'Accept', kind: 'TRADE_OFFER_ACCEPT', payload: { offerId: id } }, { id: 'decline', label: 'Decline', kind: 'TRADE_OFFER_DECLINE', payload: { offerId: id } }],
        read: false, resolved: false }).run();
      result.offers.push(id);
      continue;
    }
    const tradeId = `cpu-${date}-${result.committed.length + 1}`;
    if (save.db.select().from(trade).where(eq(trade.id, tradeId)).get()) continue;
    executeTrade(save, c.proposal, inspection, { tradeId, receipt: { version: 1, kind: 'CPU_GENERATED', proposer: c.proposer, seed },
      timestamp: `${date}T12:00:00.000Z`, plan: { _proposer: proposerSummary, _generator: generator } });
    save.db.insert(inboxMessage).values({ id: `news-${tradeId}`, date, category: 'LEAGUE', from: 'League wire',
      subject: `Trade: ${nameOf(save, c.proposer)} and ${nameOf(save, c.partner)}`,
      body: [`${nameOf(save, c.proposer)} acquire: ${describe(save, c.proposal, c.proposer)}.`, `${nameOf(save, c.partner)} acquire: ${describe(save, c.proposal, c.partner)}.`].join('\n'),
      actions: [], read: false, resolved: false }).run();
    traded.add(c.proposer); traded.add(c.partner);
    result.committed.push({ tradeId, teams: [...c.proposal.teams], motive: c.motive });
  }
  result.prescreened = budget.prescreened;
  result.validated = budget.validated;
  return finish();
}

/**
 * The offseason day's single call site (calendar.ts `runDay`): runs the generator on the day already
 * written to `save_meta`, and records each committed trade as an offseason event with a stable id.
 */
export function runCpuTradeOffseasonDay(save: SaveHandle, seasonYear: number, date: string): OffseasonEvent[] {
  const day = runCpuTradeDay(save, date);
  const events: OffseasonEvent[] = day.committed.map(t => ({ id: `${seasonYear}:CPU_TRADE:${t.tradeId}`, season: seasonYear, date, kind: 'CPU_TRADE',
    entityId: t.tradeId, summary: `CPU trade between ${t.teams.join(' and ')} (${t.motive.toLowerCase()}).` }));
  recordEvents(save, events);
  return events;
}

// ── User decisions on CPU offers ───────────────────────────────────────────────────────────

/**
 * Star pursuit, tier 2 (GAME convention): a CPU team that wants an unsigned star but is short of cap room sends
 * salary to a partner that has the room, a lowest-talent / highest-salary player first, sweetened with its
 * cheapest picks only when needed. Same snapshot, same authoritative `inspect` and the same commit as the
 * generated CPU trades; nothing here bypasses legality. One call tries a bounded number of packages.
 * Returns null when no package is committable today. Call inside the day transaction.
 */
export const ROOM_TRADE = { maxInspections: 8, maxPackages: 4, maxPartners: 4, maxSweeteners: 2 } as const;
export interface RoomTradeResult { tradeId: string; partner: string; sent: string[]; picks: string[] }
/**
 * Per-caller snapshot reuse for repeated `cpuRoomTrade` calls inside one day transaction (star pursuit tries up to dozens of
 * suitors). The snapshot is reused only while this connection's `total_changes()` and the clock are unchanged, so any write,
 * including a committed trade, a kept renounce or a rolled-back one (which only over-invalidates), forces a fresh load. Never shared
 * across callers, days or connections: callers create one per invocation.
 */
export interface RoomSnapshotMemo { key?: string; base?: string; snap?: ReturnType<typeof loadSnapshot>; inspect?: { key: string; base?: InspectBase; reuse: AcceptanceReuse } }

/**
 * Rollback guard for a caller that writes inside a SAVEPOINT and then `ROLLBACK TO`s it (star pursuit's trial renounces):
 * `total_changes()` never decreases on rollback, so the memo would otherwise be treated as stale although the rolled-back
 * database equals the state the snapshot was read from. Call BEFORE the savepoint; call the returned function only after a
 * rollback. It re-validates the memo only if it was valid at the guard's creation (nothing written since the snapshot);
 * a kept write, or any write before the guard, leaves the memo stale and the next call reloads.
 */
export function roomMemoRollbackGuard(save: SaveHandle, memo: RoomSnapshotMemo): () => void {
  const changes = () => save.sqlite.prepare('select total_changes()').pluck().get() as number;
  const wasValid = memo.base !== undefined && memo.key === `${memo.base}|${changes()}`;
  const inspection = memo.inspect;
  const inspectionWasValid = wasValid && inspection?.key === memo.key;
  return () => {
    if (wasValid) {
      memo.key = `${memo.base}|${changes()}`;
      if (inspectionWasValid && inspection && memo.inspect === inspection) inspection.key = memo.key;
    }
  };
}
export function cpuRoomTrade(save: SaveHandle, date: string, teamId: string, needRoom: number, clock?: { dayIndex: number; phase: Phase }, memo?: RoomSnapshotMemo): RoomTradeResult | null {
  if (!save.sqlite.inTransaction) throw new Error('cpuRoomTrade must run inside the day transaction');
  const meta = savedMetaRowIfAny(save);
  const current = save.db.select().from(season).orderBy(desc(season.season)).get();
  if (!meta || !current || needRoom <= 0) return null;
  const phase = clock?.phase ?? current.phase;
  const dayIndex = clock?.dayIndex ?? meta.dayIndex;
  if (!phaseInfo(phase).allowsTrades) return null;
  const changesNow = () => save.sqlite.prepare('select total_changes()').pluck().get() as number;
  const clockKey = () => `${date}|${dayIndex}|${phase}|${changesNow()}`;
  let snap: ReturnType<typeof loadSnapshot>;
  if (memo && memo.key === clockKey()) snap = memo.snap!;
  else { snap = loadSnapshot(save, date, dayIndex, phase, {}); if (memo) { memo.snap = snap; memo.base = `${date}|${dayIndex}|${phase}`; memo.key = clockKey(); } }
  const t = snap?.teams.get(teamId);
  if (!snap || !t || t.user) return null;
  const R = CPU_TRADE_RULES;
  const tradable = t.assets.filter(a => !t.core.has(a.id) && a.aggregationOk).sort((a, b) => a.talent - b.talent || b.salary - a.salary || a.id.localeCompare(b.id));
  const packages: Asset[][] = [];
  for (const a of tradable) if (a.salary >= needRoom) packages.push([a]);
  packages.sort((x, y) => x[0]!.salary - y[0]!.salary);
  if (packages.length < ROOM_TRADE.maxPackages) {
    for (const a of tradable) for (const b of tradable) {
      if (a.id < b.id && a.salary < needRoom && b.salary < needRoom && a.salary + b.salary >= needRoom) packages.push([a, b]);
      if (packages.length >= ROOM_TRADE.maxPackages * 2) break;
    }
  }
  const partners = [...snap.teams.values()].filter(q => !q.user && q.id !== teamId).sort((a, b) => a.payroll - b.payroll || a.id.localeCompare(b.id)).slice(0, ROOM_TRADE.maxPartners);
  const insp: InspectOptions = { clock: { date, dayIndex, phase }, version: false };
  // Inspection reads nothing but the database, so while total_changes() is unchanged the proposal-independent base and the
  // acceptance evidence are identical for every proposal of this search; a write (a committed trade) ends the search anyway.
  const inspectKey = clockKey();
  const reuse = memo?.inspect?.key === inspectKey ? memo.inspect : { key: inspectKey, reuse: {} as AcceptanceReuse } as NonNullable<RoomSnapshotMemo['inspect']>;
  if (memo) memo.inspect = reuse;
  const seed = deriveSeed(meta.saveSeed, 'cpu-room-trade-v1', date, teamId);
  let inspections = 0;
  for (const pkg of packages.slice(0, ROOM_TRADE.maxPackages)) {
    const out = pkg.reduce((n, a) => n + a.salary, 0);
    for (const q of partners) {
      if (q.payroll + out > snap.lf.cap) continue;
      const picks = [...t.picks].filter(k => k.round !== 1 || snap.stepien.allows(k, teamId, q.id));
      for (let n = 0; n <= ROOM_TRADE.maxSweeteners; n++) {
        if (inspections >= ROOM_TRADE.maxInspections) return null;
        if (n > picks.length) break;
        const proposal = proposalOf(t, q, pkg, [], picks.slice(0, n), []);
        inspections++;
        let inspection;
        try { inspection = inspect(save, proposal, { ...insp, cpuProposerTeamId: teamId, base: (reuse.base ??= buildInspectBase(save, insp.clock)), acceptanceReuse: reuse.reuse }); }
        catch (error) { if (error instanceof TradeError) continue; throw error; }
        if (!inspection.preview.committable) continue;
        const tradeId = `cpu-room-${date}-${teamId}`;
        if (save.db.select().from(trade).where(eq(trade.id, tradeId)).get()) return null;
        executeTrade(save, proposal, inspection, { tradeId, receipt: { version: 1, kind: 'CPU_GENERATED', proposer: teamId, seed },
          timestamp: `${date}T12:00:00.000Z`, plan: { _generator: { version: R.version, motive: 'ROOM', proposer: teamId, partner: q.id, needRoom } } });
        save.db.insert(inboxMessage).values({ id: `news-${tradeId}`, date, category: 'LEAGUE', from: 'League wire',
          subject: `Trade: ${nameOf(save, teamId)} clear cap room with ${nameOf(save, q.id)}`,
          body: [`${nameOf(save, q.id)} acquire: ${describe(save, proposal, q.id)}.`, `${nameOf(save, teamId)} cleared about ${Math.round(out / 1e5) / 10}M in salary to pursue a free agent.`].join('\n'),
          actions: [], read: false, resolved: false }).run();
        return { tradeId, partner: q.id, sent: pkg.map(a => a.id), picks: picks.slice(0, n).map(k => k.id) };
      }
    }
  }
  return null;
}

export interface CpuOfferAssetDto { kind: 'PLAYER' | 'DRAFT_RIGHTS' | 'PICK' | 'CASH'; id: string; label: string; from: string; to: string }
export interface CpuOfferDto {
  draft?: { pickId: string; expiresAt: number };
  id: string; createdDate: string; proposerTeamId: string; proposerName: string; status: string; expires: string; proposal: Trade; motive: Motive;
  /** Every leg with a readable label (player name, "2028 1st-round pick (PHX)", cash). */
  assets: CpuOfferAssetDto[];
  /** Why the CPU team proposed it, and how the same valuation sees your side. */
  explanation: string;
}

const MOTIVE_TEXT: Record<Motive, string> = {
  BUY: 'are buying: they want to add production now',
  SELL: 'are selling: they would turn a veteran into younger pieces or picks',
  RELIEF: 'want payroll relief: they are above the First Apron',
  BALANCE: 'are rebalancing their roster by position',
};

/** Readable labels for a proposal's legs. */
export function offerAssets(save: SaveHandle, proposal: Trade): CpuOfferAssetDto[] {
  const names = new Map(save.db.select().from(person).all().map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]));
  const picks = new Map(save.db.select().from(draftPick).all().map(p => [p.id, p]));
  const claimTerms = (pickId: string) => {
    const rows = save.db.select().from(pickProtection).where(eq(pickProtection.pickId, pickId)).all();
    const r = rows.length === 1 ? rows[0]! : undefined;
    return r?.kind === 'TOP_N' && r.fallback === 'EXTINGUISH' && r.rangeMax !== null ? r.rangeMax : null;
  };
  return proposal.assets.map(a => {
    if (a.kind === 'PLAYER' || a.kind === 'DRAFT_RIGHTS') return { kind: a.kind, id: a.playerId, label: names.get(a.playerId) ?? a.playerId, from: a.from, to: a.to };
    if (a.kind === 'PICK') {
      const p = picks.get(a.pickId);
      if (p && a.assignment === CONDITIONAL_CLAIM) {
        // Both outcomes from the saved terms; never presented as a guaranteed first.
        const n = claimTerms(a.pickId);
        return { kind: a.kind, id: a.pickId, from: a.from, to: a.to, label: n === null
          ? `${p.draftYear} 1st-round conditional claim on the ${p.originalOwnerId} pick (terms are re-checked when you accept)`
          : `${p.draftYear} 1st-round conditional claim on the ${p.originalOwnerId} pick: top-${n} protected (${p.originalOwnerId} keeps picks 1-${n} and the claim extinguishes; conveys at pick ${n + 1} or later)` };
      }
      return { kind: a.kind, id: a.pickId, label: p ? `${p.draftYear} ${p.round === 1 ? '1st' : '2nd'}-round pick (${p.originalOwnerId})` : a.pickId, from: a.from, to: a.to };
    }
    return { kind: 'CASH', id: `cash-${a.from}-${a.to}`, label: `$${a.amount.toLocaleString('en-US')} cash`, from: a.from, to: a.to };
  });
}

export function listCpuOffers(save: SaveHandle): CpuOfferDto[] {
  return save.db.select().from(tradeOffer).all().flatMap(o => {
    const s = readOffer(o);
    if (!s || isMutedOffer(save, o.id)) return [];
    const name = nameOf(save, o.proposerTeamId);
    const side = s.userUtility === null ? '' : ` By the same valuation your side ${s.userUtility >= 0 ? 'gains' : 'gives up'} about $${(Math.abs(s.userUtility) / 1e6).toFixed(1)}M of surplus value.`;
    const expired = s.draft && (s.draft.expiresAt <= Date.now() || save.db.select().from(draftPick).where(eq(draftPick.id, s.draft.pickId)).get()?.resolvedPlayerId);
    return [{ ...(s.draft ? { draft: s.draft } : {}), id: o.id, createdDate: o.createdDate, proposerTeamId: o.proposerTeamId, proposerName: name, status: o.status === 'PROPOSED' && expired ? 'EXPIRED' : o.status, expires: s.expires, proposal: s.proposal, motive: s.motive,
      assets: offerAssets(save, s.proposal), explanation: `The ${name} ${MOTIVE_TEXT[s.motive]}.${side} It is re-checked when you accept and never executes on its own.` }];
  }).sort((a, b) => b.createdDate.localeCompare(a.createdDate) || a.id.localeCompare(b.id));
}

/** The first readable refusal in an inspection that is not committable. */
function staleReason(preview: { validation: { violations: { code: string; detail: string }[] }; blockers: { code: string; detail: string }[] }): string {
  const first = [...preview.validation.violations, ...preview.blockers][0];
  return first ? `The trade is no longer valid (${first.code}): ${first.detail}` : 'The trade is no longer valid.';
}

/**
 * The user's answer to a pending CPU offer. Accepting re-runs the authoritative user-trade inspection
 * (the CPU team must still accept under the same evaluator) and commits through `executeTrade` in one
 * IMMEDIATE transaction; a stale or now-illegal offer is withdrawn, never forced. Replaying an accepted
 * offer returns its trade id without writing.
 */
export interface CpuOfferResponse { offerId: string; status: string; tradeId?: string; /** Set when an accept did not execute. */ reason?: string }
export function respondToCpuOffer(save: SaveHandle, offerId: string, decision: 'ACCEPT' | 'DECLINE'): CpuOfferResponse {
  if (decision === 'ACCEPT' && isMutedOffer(save, offerId)) throw new TradeError(409, 'OFFER_MUTED', 'This offer was muted at creation and cannot be accepted.');
  try {
    return save.sqlite.transaction(() => {
      const o = save.db.select().from(tradeOffer).where(eq(tradeOffer.id, offerId)).get();
      const stored = o ? readOffer(o) : null;
      if (!o || !stored) throw new TradeError(400, 'OFFER_NOT_FOUND', `No CPU trade offer ${offerId}.`);
      const tradeId = `trade-${offerId}`;
      if (o.status === 'ACCEPTED' && decision === 'ACCEPT') return { offerId, status: o.status, tradeId };
      if (o.status === 'REJECTED' && decision === 'DECLINE') return { offerId, status: o.status };
      if (o.status !== 'PROPOSED') throw new TradeError(409, 'OFFER_CLOSED', `This offer is ${o.status.toLowerCase()}.`);
      const meta = savedMetaRow(save);
      const close = (status: 'ACCEPTED' | 'REJECTED' | 'EXPIRED') => {
        save.db.update(tradeOffer).set({ status }).where(eq(tradeOffer.id, offerId)).run();
        save.db.update(inboxMessage).set({ resolved: true, read: true }).where(eq(inboxMessage.id, `offer-${offerId}`)).run();
        pruneMutedOffers(save);
      };
      if (decision === 'DECLINE') { close('REJECTED'); return { offerId, status: 'REJECTED' }; }
      if (stored.draft) {
        const pick = save.db.select().from(draftPick).where(eq(draftPick.id, stored.draft.pickId)).get();
        if (Date.now() >= stored.draft.expiresAt || !pick || pick.resolvedPlayerId || pick.currentOwnerId !== meta.userTeamId) { close('EXPIRED'); return { offerId, status: 'EXPIRED', reason: 'The draft offer expired or this pick has changed.' }; }
      }
      if (meta.currentDate > stored.expires) { close('EXPIRED'); return { offerId, status: 'EXPIRED', reason: `The offer expired after ${stored.expires}.` }; }
      // Mode authority comes from the offer's own record (never from untyped rows); inspect and execute
      // then re-check source, receipt chain and terms in this same IMMEDIATE transaction.
      const authority = storedOfferProposal(stored);
      if ('reason' in authority) { close('EXPIRED'); return { offerId, status: 'EXPIRED', reason: authority.reason }; }
      const { proposal } = authority;
      const inspection = inspect(save, proposal, { version: false });
      if (!inspection.preview.committable) {
        close('EXPIRED');
        return { offerId, status: 'EXPIRED', reason: staleReason(inspection.preview) };
      }
      executeTrade(save, proposal, inspection, { tradeId, offerId, receipt: { version: 1, kind: 'CPU_OFFER_ACCEPTED', offerId },
        timestamp: new Date().toISOString() });
      close('ACCEPTED');
      return { offerId, status: 'ACCEPTED', tradeId };
    }).immediate();
  } catch (error) {
    if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' && (error as { code: string }).code.startsWith('SQLITE_BUSY')) {
      throw new TradeError(409, 'SAVE_BUSY', 'Another writer holds this save; retry the same command.');
    }
    throw error;
  }
}

/** Committed CPU trades with their stored utility breakdown (B10 calibration log). */
export function cpuTradeLog(save: SaveHandle) {
  return save.db.select().from(trade).all().filter(t => (t.matchingPlan._commit as { kind?: string } | undefined)?.kind === 'CPU_GENERATED')
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    .map(t => {
      const a = t.matchingPlan._acceptance as TradeEvaluation | undefined;
      return { id: t.id, date: t.date, season: t.season, teams: t.teamIds, generator: t.matchingPlan._generator, proposer: t.matchingPlan._proposer,
        counterparty: a ? { teamId: a.teamId, utility: a.utility, minimumEdge: a.minimumEdge, incomingValue: a.incomingValue, outgoingValue: a.outgoingValue,
          needDelta: a.needDelta, direction: a.direction, components: a.components.map(c => ({ id: c.id, side: c.side, kind: c.kind ?? 'PLAYER', surplusDollars: c.surplusDollars, talentWar: c.talentWar })) } : null };
    });
}
