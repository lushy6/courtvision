import type { Dollars } from '@nba/core';
import { classifyCapStatus, type TeamCapStatus } from './capStatus.js';
import { capHit } from './contracts.js';
import type { LeagueFinancials } from './financials.js';
import { hardCapLine, stricterHardCap } from './hardCap.js';
import { teamSalary, type TeamBooks } from './teamSalary.js';
import type { Contract, HardCapLevel } from './types.js';
import { tradeSalaryFigures, type TradeBonusInputs, type PoisonPillInputs, type TradeSalaryFigures } from './tradeSalary.js';
import { projectStepien, STEPIEN_UNOWNED } from './stepien.js';
import type { DraftSwapRule } from './pickSwaps.js';
import { signAndTradeOutgoing, type SignAndTradeInputs } from './signAndTrade.js';

/**
 * Trade Machine validation engine v1 (docs/research/02 §4).
 *
 * Pure function: league state in, every violation out. The same code runs in
 * the browser (instant trade-machine feedback) and on the server (authoritative
 * check before commit). Commit-side effects (creating TPEs, applying hard caps,
 * ledger rows) are reported in `teams[...]` but not applied here.
 */

// ---------- input model ----------

export type TradeAsset =
  | { kind: 'DRAFT_RIGHTS'; playerId: string; from: string; to: string }
  | { kind: 'PLAYER'; playerId: string; from: string; to: string }
  /**
   * `assignment` selects an operation, never terms: CONDITIONAL_CLAIM transfers an existing creditor's
   * whole conditional entitlement (protection and fallback unchanged). The server alone decides whether
   * the asset is a supported claim; omitted means today's outright-asset rules. Stepien consumes it as
   * ordinary post-trade ownership substitution with every protection field preserved.
   */
  | { kind: 'PICK'; pickId: string; from: string; to: string; assignment?: 'CONDITIONAL_CLAIM' }
  | { kind: 'CASH'; amount: Dollars; from: string; to: string };

export interface Trade {
  teams: readonly string[];
  assets: readonly TradeAsset[];
  /** Players with a no-trade clause / implicit veto who agreed to this trade. */
  consents?: readonly string[];
}

export interface TradePlayer {
  playerId: string;
  teamId: string;
  contract: Contract;
  /** Signing restriction (Dec 15 / 3 months after signing, etc.). ISO date. */
  tradeEligibleDate?: string;
  /** Acquired by trade: cannot be aggregated until this date (2 months). ISO date. */
  aggregationEligibleDate?: string;
  /** No-trade clause or implicit 1-year Bird veto. */
  needsConsent?: boolean;
  tradeBonus?: TradeBonusInputs;
  poisonPill?: PoisonPillInputs;
  signAndTrade?: SignAndTradeInputs;
}

/** The pick stays with its original owner when it lands inside the protected range. */
export type PickProtection =
  | { kind: 'TOP_N'; n: number }
  | { kind: 'LOTTERY' }
  /** Protected when the pick number is within [min, max] (e.g. "protected 1-4 and 15-30" = two picks). */
  | { kind: 'RANGE'; min: number; max: number };

/** What happens to a protected pick that does not convey (docs/research/02 Data Model `PickFallback`). */
export type PickFallback =
  | { kind: 'ROLLOVER'; protection?: PickProtection; then?: PickFallback }
  | { kind: 'CONVERT_TO_SECONDS'; draftYears: readonly number[] }
  | { kind: 'EXTINGUISH' };

export interface DraftPick {
  id: string;
  draftYear: number;
  round: 1 | 2;
  originalOwnerId: string;
  currentOwnerId: string;
  protection?: PickProtection;
  /** Defaults to EXTINGUISH when a protection holds and nothing is specified. */
  ifProtected?: PickFallback;
  /** 2nd-apron frozen pick: untradable. */
  frozen?: boolean;
  frozenPermanent?: boolean;
  penaltyMoveToEnd?: boolean;
}

export interface TradedPlayerException {
  id: string;
  /** Remaining amount. */
  amount: Dollars;
  /** Cap year (season start) the TPE was created in. */
  createdSeason: number;
  expiresOn: string;
}

export interface TradeTeamState {
  teamId: string;
  books: TeamBooks;
  hardCap: HardCapLevel;
  tpes: readonly TradedPlayerException[];
  cashSentThisSeason: Dollars;
  cashReceivedThisSeason: Dollars;
}

export interface LeagueTradeContext {
  /** Unsigned selected players: zero matching salary and no roster slot. Holds move with the rights. */
  draftRights?: Readonly<Record<string, { teamId: string; capHold: number }>>;
  /** ISO date (YYYY-MM-DD); string comparison orders dates correctly. */
  date: string;
  /** Exact UTC timestamp required for the sign-and-trade 48-hour condition. */
  transactionAt?: string;
  season: number;
  lf: LeagueFinancials;
  /** From the calendar state machine: false between the deadline and the end of the Finals, etc. */
  tradeWindowOpen: boolean;
  /** Offseason roster limits (21) and cap-hold accounting apply. */
  offseason: boolean;
  /** The next draft that has not started; the tradable horizon is this + 6. */
  nextDraftYear: number;
  /** Explicit exchange rights; conditional/overlapping pools fail closed in projections. */
  stepienSwaps?: readonly DraftSwapRule[];
  /**
   * 2F2: Stepien-only final owners of firsts inside certified complete rank distributions. Each rank goes to a
   * fixed team, so per-team first counts are known in every slot order; the pairing is count-only.
   */
  stepienOwners?: Readonly<Record<string, string>>;
  /**
   * First-round picks whose ownership or conveyance is unresolved. For the Stepien check only they are
   * owned by nobody, protections included: the worst case for every team. Removing a first can only add
   * violations, so this never permits one (ruling P4, PROVISIONAL, needs user review).
   */
  stepienUnowned?: readonly string[];
  teams: Readonly<Record<string, TradeTeamState>>;
  players: Readonly<Record<string, TradePlayer>>;
  picks: Readonly<Record<string, DraftPick>>;
}

// ---------- output model ----------

export type TradeViolationCode =
  | 'TRADE_WINDOW_CLOSED'
  | 'INVALID_PARTIES'
  | 'UNKNOWN_ASSET'
  | 'NOT_OWNER'
  | 'NOT_TRADABLE_TEN_DAY'
  | 'NEWLY_SIGNED_RESTRICTION'
  | 'PLAYER_CONSENT_REQUIRED'
  | 'PICK_TOO_FAR'
  | 'FROZEN_PICK'
  | 'CASH_LIMIT_SEND'
  | 'CASH_LIMIT_RECEIVE'
  | 'SALARY_MATCH_FAIL'
  | 'APRON1_OVER_100_PCT'
  | 'APRON1_PRIOR_YEAR_TPE'
  | 'APRON2_NO_AGGREGATION'
  | 'APRON2_NO_TPE'
  | 'APRON2_NO_CASH'
  | 'RECENT_TRADE_AGGREGATION'
  | 'TWO_WAY_AGGREGATION'
  | 'HARD_CAP_EXCEEDED'
  | 'ROSTER_OVER_MAX'
  | 'TWO_WAY_OVER_MAX'
  | 'STEPIEN_VIOLATION';

export interface TradeViolation {
  code: TradeViolationCode;
  teamId?: string;
  assetId?: string;
  detail: string;
}

export type IncomingPath = 'NONE' | 'CAP_ROOM' | 'MATCHING' | 'TPE';

export interface TeamTradeOutcome {
  preSalary: Dollars;
  postSalary: Dollars;
  outgoing: Dollars;
  incoming: Dollars;
  statusAfter: TeamCapStatus;
  path: IncomingPath;
  aggregated: boolean;
  usedTpeId?: string;
  /** TPE that would be created on commit (simplified: outgoing − incoming for over-cap teams). */
  tpeCreated: Dollars;
  hardCapAfter: HardCapLevel;
}

export interface TradeValidationResult {
  legal: boolean;
  violations: TradeViolation[];
  teams: Record<string, TeamTradeOutcome>;
  playerSalaries?: Record<string, TradeSalaryFigures>;
}

// ---------- helpers ----------

const stricter = stricterHardCap;

/** Expanded matching for teams ending at or below the 1st apron (§4.4). */
function expandedMatchLimit(out: Dollars, lf: LeagueFinancials): Dollars {
  if (out <= lf.tradeBufferLow) return 2 * out + lf.tradeCushion;
  if (out <= lf.tradeBreakHigh) return out + lf.tradeBufferLow;
  return 1.25 * out + lf.tradeCushion;
}

function matchLimit(out: Dollars, postSalary: Dollars, lf: LeagueFinancials): Dollars {
  return postSalary > lf.apron1 ? out : expandedMatchLimit(out, lf);
}

/** Salary used for matching: the current-season cap hit (two-way salary included). */
// ---------- validation ----------

export function validateTrade(trade: Trade, ctx: LeagueTradeContext): TradeValidationResult {
  const V: TradeViolation[] = [];
  const { lf, season } = ctx;
  const consents = new Set(trade.consents ?? []);
  const playerSalaries: Record<string, TradeSalaryFigures> = {};

  // 0. Window and parties
  if (!ctx.tradeWindowOpen) V.push({ code: 'TRADE_WINDOW_CLOSED', detail: 'Trades are not allowed in this phase' });
  const parties = new Set(trade.teams);
  if (parties.size < 2 || [...parties].some((t) => !ctx.teams[t])) {
    V.push({ code: 'INVALID_PARTIES', detail: 'A trade needs at least two known teams' });
  }

  // 1. Asset ownership and eligibility
  for (const a of trade.assets) {
    if (!parties.has(a.from) || !parties.has(a.to) || a.from === a.to) {
      V.push({ code: 'INVALID_PARTIES', detail: `Asset moves between ${a.from} and ${a.to}` });
    }
    if (a.kind === 'DRAFT_RIGHTS') {
      const right = ctx.draftRights?.[a.playerId];
      if (!right) V.push({ code: 'UNKNOWN_ASSET', assetId: a.playerId, detail: 'Unsigned draft rights are unavailable' });
      else if (right.teamId !== a.from) V.push({ code: 'NOT_OWNER', assetId: a.playerId, detail: 'Draft rights changed owner' });
    } else if (a.kind === 'PLAYER') {
      const p = ctx.players[a.playerId];
      if (!p) {
        V.push({ code: 'UNKNOWN_ASSET', assetId: a.playerId, detail: `Unknown player ${a.playerId}` });
        continue;
      }
      if (p.teamId !== a.from) V.push({ code: 'NOT_OWNER', teamId: a.from, assetId: a.playerId, detail: `${a.playerId} is not on ${a.from}` });
      if (p.contract.type === 'TEN_DAY' || p.contract.type === 'HARDSHIP_TEN_DAY') {
        V.push({ code: 'NOT_TRADABLE_TEN_DAY', assetId: a.playerId, detail: 'Players on 10-day contracts cannot be traded' });
      }
      if (p.tradeEligibleDate && ctx.date < p.tradeEligibleDate) {
        V.push({ code: 'NEWLY_SIGNED_RESTRICTION', assetId: a.playerId, detail: `Not tradable until ${p.tradeEligibleDate}` });
      }
      if (p.needsConsent && !consents.has(a.playerId)) {
        V.push({ code: 'PLAYER_CONSENT_REQUIRED', assetId: a.playerId, detail: `${a.playerId} must consent to the trade` });
      }
      const figures = tradeSalaryFigures({ ...p, initialSignAndTrade: p.signAndTrade !== undefined }, season, ctx.date);
      if ('unavailable' in figures) V.push({ code: 'SALARY_MATCH_FAIL', assetId: a.playerId, detail: figures.unavailable });
      else {
        playerSalaries[a.playerId] = figures;
        if (p.signAndTrade) {
          const st = signAndTradeOutgoing(p.contract, p.signAndTrade, season, ctx.transactionAt, lf);
          if ('unavailable' in st) V.push({ code: 'SALARY_MATCH_FAIL', assetId: a.playerId, detail: st.unavailable });
          else figures.outgoing = st.outgoing;
        } else if (p.contract.type === 'SIGN_AND_TRADE') V.push({ code: 'SALARY_MATCH_FAIL', assetId: a.playerId, detail: 'Sign-and-trade requires explicit execution and prior-team inputs' });
      }
    } else if (a.kind === 'PICK') {
      const pick = ctx.picks[a.pickId];
      if (!pick) {
        V.push({ code: 'UNKNOWN_ASSET', assetId: a.pickId, detail: `Unknown pick ${a.pickId}` });
        continue;
      }
      if (pick.currentOwnerId !== a.from) V.push({ code: 'NOT_OWNER', teamId: a.from, assetId: a.pickId, detail: `${a.from} does not own ${a.pickId}` });
      if (pick.draftYear > ctx.nextDraftYear + 6) {
        V.push({ code: 'PICK_TOO_FAR', assetId: a.pickId, detail: `Picks can be traded at most 7 drafts out (≤ ${ctx.nextDraftYear + 6})` });
      }
      if (pick.frozen) V.push({ code: 'FROZEN_PICK', assetId: a.pickId, detail: 'Frozen by the 2nd-apron rule' });
    }
  }

  // A frozen pick cannot be included in any swap. Only exchange rights this proposal touches matter:
  // a swap whose pool contains a pick the trade transfers. Trades cannot create or exercise swap
  // rights in this model (no SWAP asset kind), so an unrelated frozen pick sitting in another
  // team's pool must never block the trade.
  const tradedPickIds = new Set(trade.assets.flatMap((a) => (a.kind === 'PICK' ? [a.pickId] : [])));
  const swapFrozen = new Set<string>();
  for (const s of ctx.stepienSwaps ?? []) {
    if (!s.pickIds.some((id) => tradedPickIds.has(id))) continue;
    for (const pickId of s.pickIds) {
      // A directly traded frozen pick is already refused above; report each pool pick once.
      if (ctx.picks[pickId]?.frozen && !tradedPickIds.has(pickId)) swapFrozen.add(pickId);
    }
  }
  for (const pickId of swapFrozen) {
    V.push({ code: 'FROZEN_PICK', assetId: pickId, detail: `Pick ${pickId} is frozen by the 2nd-apron rule and cannot be included in a swap` });
  }

  // Cash limits per team (sent and received this cap year)
  const cashOut = new Map<string, number>();
  const cashIn = new Map<string, number>();
  for (const a of trade.assets) {
    if (a.kind !== 'CASH') continue;
    cashOut.set(a.from, (cashOut.get(a.from) ?? 0) + a.amount);
    cashIn.set(a.to, (cashIn.get(a.to) ?? 0) + a.amount);
  }
  for (const [t, amt] of cashOut) {
    if ((ctx.teams[t]?.cashSentThisSeason ?? 0) + amt > lf.cashLimit) {
      V.push({ code: 'CASH_LIMIT_SEND', teamId: t, detail: `Cash sent would exceed the ${lf.cashLimit} season limit` });
    }
  }
  for (const [t, amt] of cashIn) {
    if ((ctx.teams[t]?.cashReceivedThisSeason ?? 0) + amt > lf.cashLimit) {
      V.push({ code: 'CASH_LIMIT_RECEIVE', teamId: t, detail: `Cash received would exceed the ${lf.cashLimit} season limit` });
    }
  }

  // 2. Per-team salary, matching, aprons, hard caps, rosters
  const outcomes: Record<string, TeamTradeOutcome> = {};
  for (const teamId of parties) {
    const team = ctx.teams[teamId];
    if (!team) continue;
    const outPlayers = trade.assets
      .filter((a): a is Extract<TradeAsset, { kind: 'PLAYER' }> => a.kind === 'PLAYER' && a.from === teamId)
      .map((a) => ctx.players[a.playerId])
      .filter((p): p is TradePlayer => p !== undefined);
    const inPlayers = trade.assets
      .filter((a): a is Extract<TradeAsset, { kind: 'PLAYER' }> => a.kind === 'PLAYER' && a.to === teamId)
      .map((a) => ctx.players[a.playerId])
      .filter((p): p is TradePlayer => p !== undefined);

    const outMatch = outPlayers.reduce((s, p) => s + (playerSalaries[p.playerId]?.outgoing ?? 0), 0);
    const inc = inPlayers.reduce((s, p) => s + (playerSalaries[p.playerId]?.incoming ?? 0), 0);
    const pre = teamSalary(team.books, season, lf, { offseason: ctx.offseason });
    const post =
      pre -
      outPlayers.reduce((s, p) => s + (playerSalaries[p.playerId]?.salaryOutgoing ?? 0), 0) +
      inPlayers.reduce((s, p) => s + (playerSalaries[p.playerId]?.salaryIncoming ?? 0), 0) +
      (trade.assets.some(a => a.kind === 'DRAFT_RIGHTS' && (a.from === teamId || a.to === teamId)) ? teamSalary({ ...team.books, capHolds: [...team.books.capHolds.filter(h => !trade.assets.some(a => a.kind === 'DRAFT_RIGHTS' && a.from === teamId && a.playerId === h.playerId)), ...trade.assets.flatMap(a => a.kind === 'DRAFT_RIGHTS' && a.to === teamId && (ctx.draftRights?.[a.playerId]?.capHold ?? 0) > 0 ? [{ playerId: a.playerId, amount: ctx.draftRights![a.playerId]!.capHold, renounced: false }] : [])] }, season, lf, { offseason: ctx.offseason }) - pre : 0);
    const status = classifyCapStatus(post, lf);

    let path: IncomingPath = 'NONE';
    let aggregated = false;
    let usedTpe: TradedPlayerException | undefined;
    const receivesInitialSignAndTrade = inPlayers.some(p => p.signAndTrade !== undefined);
    let triggered: HardCapLevel = receivesInitialSignAndTrade ? 'APRON1' : 'NONE';

    if (inc > 0) {
      const requiredRoomSalary = post + inc - inPlayers.reduce((s, p) => s + (playerSalaries[p.playerId]?.salaryIncoming ?? 0), 0);
      // I(kkk), VII 8(e)(1)(vii): defined Room includes eligible exceptions.
      // Initial S&T may use the same lawful matching/TPE acquisition paths below;
      // the receiving team's first-apron ceiling still applies to the whole trade.
      if (requiredRoomSalary <= lf.cap + lf.roomCushion) {
        path = 'CAP_ROOM';
      } else {
        const maxSingleOut = outPlayers.reduce((m, p) => Math.max(m, playerSalaries[p.playerId]?.outgoing ?? 0), 0);
        const singleTpe =
          inPlayers.length === 1 ? team.tpes.find((t) =>
            Number.isFinite(t.amount) && t.amount >= 0 && Number.isSafeInteger(t.createdSeason) && t.createdSeason <= season &&
            /^\d{4}-\d{2}-\d{2}$/.test(t.expiresOn) && Number.isFinite(Date.parse(t.expiresOn)) &&
            new Date(t.expiresOn).toISOString().slice(0,10) === t.expiresOn && t.expiresOn >= ctx.date &&
            t.amount + lf.tradeCushion >= inc) : undefined;

        if (inc <= matchLimit(outMatch, post, lf)) {
          path = 'MATCHING';
          aggregated = outPlayers.length >= 2 && inc > matchLimit(maxSingleOut, post, lf);
        } else if (singleTpe) {
          path = 'TPE';
          usedTpe = singleTpe;
        } else if (post > lf.apron1 && inc <= expandedMatchLimit(outMatch, lf)) {
          path = 'MATCHING';
          V.push({ code: 'APRON1_OVER_100_PCT', teamId, detail: `Above the 1st apron after the trade: may take back at most ${outMatch} (taking ${inc})` });
        } else {
          V.push({ code: 'SALARY_MATCH_FAIL', teamId, detail: `Incoming ${inc} exceeds the allowed ${Math.floor(matchLimit(outMatch, post, lf))} for outgoing ${outMatch}` });
        }

        if (path === 'MATCHING') {
          if (inc > outMatch) triggered = stricter(triggered, 'APRON1');
          if (aggregated) {
            triggered = stricter(triggered, 'APRON2');
            if (status === 'ABOVE_APRON2') V.push({ code: 'APRON2_NO_AGGREGATION', teamId, detail: 'Teams above the 2nd apron cannot aggregate salaries' });
            for (const p of outPlayers) {
              if (p.aggregationEligibleDate && ctx.date < p.aggregationEligibleDate) {
                V.push({ code: 'RECENT_TRADE_AGGREGATION', teamId, assetId: p.playerId, detail: `Cannot be aggregated until ${p.aggregationEligibleDate}` });
              }
              if (p.contract.type === 'TWO_WAY') {
                V.push({ code: 'TWO_WAY_AGGREGATION', teamId, assetId: p.playerId, detail: 'Two-way contracts cannot be aggregated' });
              }
            }
          }
        }
        if (path === 'TPE' && usedTpe) {
          if (status === 'ABOVE_APRON2') V.push({ code: 'APRON2_NO_TPE', teamId, detail: 'Teams above the 2nd apron cannot use a TPE' });
          else if (post > lf.apron1 && usedTpe.createdSeason < season) {
            V.push({ code: 'APRON1_PRIOR_YEAR_TPE', teamId, detail: 'Above the 1st apron: cannot use a TPE from a prior cap year' });
          }
        }
      }
    }

    // Cash sent: forbidden above the 2nd apron, otherwise hard-caps there.
    if ((cashOut.get(teamId) ?? 0) > 0) {
      if (status === 'ABOVE_APRON2') V.push({ code: 'APRON2_NO_CASH', teamId, detail: 'Teams above the 2nd apron cannot send cash' });
      else triggered = stricter(triggered, 'APRON2');
    }

    // Hard caps: the existing one plus anything this trade triggers.
    const hardCapAfter = stricter(team.hardCap, triggered);
    if (post > hardCapLine(hardCapAfter, lf)) {
      V.push({ code: 'HARD_CAP_EXCEEDED', teamId, detail: `Team salary ${post} would exceed its ${hardCapAfter} hard cap (${hardCapLine(hardCapAfter, lf)})` });
    }

    // Rosters
    const isTwoWay = (c: Contract) => c.type === 'TWO_WAY';
    const standardNow = team.books.contracts.filter((c) => !isTwoWay(c) && capHit(c, season) > 0).length;
    const twoWayNow = team.books.contracts.filter((c) => isTwoWay(c) && capHit(c, season) > 0).length;
    const std = standardNow - outPlayers.filter((p) => !isTwoWay(p.contract)).length + inPlayers.filter((p) => !isTwoWay(p.contract)).length;
    const tw = twoWayNow - outPlayers.filter((p) => isTwoWay(p.contract)).length + inPlayers.filter((p) => isTwoWay(p.contract)).length;
    const maxStd = ctx.offseason ? 21 : 15;
    if (std > maxStd) V.push({ code: 'ROSTER_OVER_MAX', teamId, detail: `${std} standard contracts (max ${maxStd})` });
    if (tw > 3) V.push({ code: 'TWO_WAY_OVER_MAX', teamId, detail: `${tw} two-way contracts (max 3)` });

    const tpeCreated = path !== 'CAP_ROOM' && post >= lf.cap && outMatch > inc && outPlayers.length > 0 ? outMatch - inc : 0;

    const outcome: TeamTradeOutcome = {
      preSalary: pre,
      postSalary: post,
      outgoing: outMatch,
      incoming: inc,
      statusAfter: status,
      path,
      aggregated,
      tpeCreated,
      hardCapAfter,
    };
    if (usedTpe) outcome.usedTpeId = usedTpe.id;
    outcomes[teamId] = outcome;
  }

  // 3. Stepien rule on post-trade first-round pick ownership
  V.push(...stepienViolations(trade, ctx));

  return { legal: V.length === 0, violations: V, teams: outcomes, playerSalaries };
}

// ---------- Stepien ----------

/**
 * The Stepien inventory under ruling P4 (PROVISIONAL, needs user review): each unresolved first is held
 * by no team in every branch, so neither a protection nor a rollover can return it, even when this
 * trade moves it (it is refused elsewhere anyway). Shared by the validator and the CPU pre-screen.
 */
export function stepienInventory(picks: readonly DraftPick[], unowned: readonly string[] = []): DraftPick[] {
  const set = new Set(unowned);
  return picks.map(p => {
    if (!set.has(p.id)) return { ...p };
    const { protection: _p, ifProtected: _f, ...rest } = p;
    return { ...rest, currentOwnerId: STEPIEN_UNOWNED };
  });
}

/** Test post-trade inventory without changing source picks or resolving actual draft rights. */
function stepienViolations(trade: Trade, ctx: LeagueTradeContext): TradeViolation[] {
  const moved = new Map<string, string>();
  const affected = new Set<string>();
  for (const a of trade.assets) {
    if (a.kind !== 'PICK' || ctx.picks[a.pickId]?.round !== 1) continue;
    moved.set(a.pickId, a.to); affected.add(a.from); affected.add(a.to);
  }
  if (!affected.size) return [];
  const picks = stepienInventory(Object.values(ctx.picks).map(p => ({ ...p, currentOwnerId: moved.get(p.id) ?? ctx.stepienOwners?.[p.id] ?? p.currentOwnerId })), ctx.stepienUnowned);
  const projection = projectStepien(picks, ctx.nextDraftYear, [...affected], ctx.stepienSwaps);
  if (projection.unavailable) return [{ code: 'STEPIEN_VIOLATION', detail: 'Cannot establish Stepien legality: ' + projection.unavailable }];
  return projection.violations.map(v => ({ code: 'STEPIEN_VIOLATION', teamId: v.teamId,
    detail: v.teamId + ' could have no first in ' + v.years[0] + ' and ' + v.years[1] }));
}
