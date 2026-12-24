import {
  availableSigningExceptions,
  birdMaxFirstYear,
  buildLeagueCalendar,
  capHit,
  hardCapLine,
  minSalary,
  phaseAt,
  phaseInfo,
  rosterLimitsOn,
  teamSalary,
  type BirdRightsLevel,
  type Contract,
  type SigningExceptionType,
  type SigningPlayer,
  type SigningTeamState,
} from '@nba/cba';
import { deriveSeed, diffDays, Rng } from '@nba/core';
import { capHold, contract, contractYear, freeAgent, offerSheet, saveMeta, team, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { readRosterCounts } from '../save/rosterCounts.js';
import { ExtensionCommitmentError } from '../save/extensionCommitments.js';
import { SaveReader } from '../save/readModel.js';
import { ownerSpendingConstraintChecker } from '../franchise/ownerService.js';
import { isTwoWayQo } from './qualifyingOffers.js';
import { averageSalary, type NextSeasonFinancials } from './financials.js';
import { ownerBudgets } from './cpuBudget.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
export { cpuBudget, cpuBudgetTiers, CPU_BUDGET_TIERS, ownerBudgets, PROVISIONAL_CPU_BUDGET, type BudgetTier } from './cpuBudget.js';
import { checkSigning, priorTwoWaySeasons, renounceTeamHold, teamSigningState, TWO_WAY_MAX_YOS, type FaOffer, type SupportedMechanism } from './freeAgency.js';
import { askEase, marketSalary, playerProfiles, proveItMaxYears, PUBLIC_DEMAND, type MarketModel, type PlayerProfile } from './market.js';
import type { OffseasonContext } from './options.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';

/**
 * CPU roster completion (D2 part 2). Every CPU front office uses the same persisted offer flow as the
 * user: offers are validated with @nba/cba `validateSigning`, answered by the players on later days
 * with the same seeded asks, and revalidated at acceptance, so CPU and user offers compete.
 *
 * No unlimited money:
 *  - every signing must be legal (cap room, Bird rights, exception amounts, hard caps, roster limits);
 *  - a non-minimum signing must also keep the team's payroll under its owner budget (PROVISIONAL);
 *  - a team has at most one non-minimum offer outstanding; repeated failed negotiations cool down;
 *  - minimum and two-way deals are made only to reach CPU_TARGET (14 standard, 3 two-way).
 * CPU teams price offers with public information only: the market estimate and the public easing
 * curve, never the player's private seeded demand.
 */

export const CPU_TARGET = { standard: 14, twoWay: 3 } as const;
export const MAX_ATTEMPTS = 3;
/** After the initial three attempts, revisit an unsigned player at most once per fortnight. */
export const RETRY_DAYS = 14;
/**
 * Rejection memory (user ruling 2026-11-07): after a player REJECTS a CPU team's offer, that team
 * skips him for `REJECTION_COOLDOWN_DAYS` days counted from the day of the rejection, and moves on to
 * its next-best candidate. A VOID answer (signed elsewhere, no longer legal) does not start it.
 */
export const REJECTION_COOLDOWN_DAYS = 14;
/**
 * Late-offseason minimum pivot (user ruling 2026-11-07): from this month-day of the offseason on, a
 * CPU team below `CPU_TARGET.standard` fills its remaining standard slots only with one-year
 * minimum-salary offers (Minimum Player Salary Exception, cited by the user as Art. VII §6(h),
 * unverified), to the highest public-OVR unsigned free agents whose public ask is the minimum.
 */
export const CPU_MIN_PIVOT_MMDD = '09-15';

/** Whether `date` is on or after the minimum pivot in the offseason before `nextSeason`. */
export function inMinimumPivot(date: string, nextSeason: number): boolean {
  return date >= `${nextSeason}-${CPU_MIN_PIVOT_MMDD}`;
}

/** Whether a CPU team is inside the rejection cooldown for a player (see `REJECTION_COOLDOWN_DAYS`). */
export function inRejectionCooldown(last: { lastDate: string; lastStatus: string } | undefined, date: string): boolean {
  return !!last && last.lastStatus === 'REJECTED' && diffDays(last.lastDate, date) < REJECTION_COOLDOWN_DAYS;
}

/**
 * GAME convention (work-queue Item 4; tables in `cpuBudget.ts`): a CPU owner's payroll budget for
 * non-minimum signings is `bar` × the luxury-tax line, bar seeded per save, team and season inside the
 * band of the team's tier (rebuild 0.92–1.02, balanced 0.98–1.08, contend 1.05–1.18). Teams already
 * above it can only add minimum and two-way contracts.
 */
const EXCEPTION_ORDER: readonly SigningExceptionType[] = ['ROOM_MLE', 'NT_MLE', 'TP_MLE', 'BAE'];
const isStandard = (o: { mechanism: string }) => o.mechanism !== 'TWO_WAY_SLOT';
const isNonMinimum = (o: { mechanism: string }) => o.mechanism !== 'MINIMUM' && o.mechanism !== 'TWO_WAY_SLOT';
const up1000 = (n: number) => Math.ceil(n / 1000) * 1000;

function contractFor(o: Pick<FaOffer, 'playerId' | 'teamId' | 'mechanism' | 'salaries' | 'season'>): Contract {
  return {
    id: `probe-${o.teamId}-${o.playerId}`, playerId: o.playerId, teamId: o.teamId, mechanism: o.mechanism,
    type: o.mechanism === 'MINIMUM' ? 'MINIMUM' : o.mechanism === 'TWO_WAY_SLOT' ? 'TWO_WAY' : 'STANDARD',
    years: o.salaries.map((salary, i) => ({ season: o.season + i, baseSalary: salary, guarantee: o.mechanism === 'TWO_WAY_SLOT' ? { type: 'NONE', amount: 0 } : { type: 'FULL', amount: salary }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 })),
  };
}

/** Make CPU offers for day `date` inside the day's transaction. Offers made today are answered on a later day. */
export function cpuOffers(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, date: string, model: MarketModel, includeUser = false, signing?: import('./signingStateMemo.js').SigningStateMemo): number {
  const { season: s, nextSeason: next } = ctx;
  const lf = nsf.lf;
  const off = offseasonSettings(save);
  const all = Object.values(off.offers ?? {}).filter((o) => o.season === next);
  const held = new Set(off.qoHeld?.[next] ?? []);
  const cal = buildLeagueCalendar(next);
  const seasonStandardMax = rosterLimitsOn(cal, cal.keyDates.regularSeasonStart).standardMax;
  const fas = save.db.select().from(freeAgent).where(and(eq(freeAgent.season, next), isNull(freeAgent.signedContractId))).all()
    .filter((f) => !held.has(f.playerId));
  if (!fas.length) return 0;

  const saveSeed = savedMetaColumns(save).saveSeed;
  const budget = ownerBudgets(save, saveSeed);
  const profiles = playerProfiles(save, fas.map((f) => f.playerId), date);
  const holds = new Map(save.db.select().from(capHold).where(eq(capHold.season, next)).all().map((h) => [h.id, h]));
  const prior = new Map(save.db.select({ pid: contract.playerId, salary: contractYear.baseSalary }).from(contractYear)
    .innerJoin(contract, eq(contract.id, contractYear.contractId)).where(eq(contractYear.season, s)).all().map((r) => [r.pid, r.salary]));
  // Offers made today are answered tomorrow at the earliest, so price against tomorrow's public ask.
  const daysOpen = diffDays(buildLeagueCalendar(next).keyDates.moratoriumEnd, date) + 1;
  const avg = averageSalary(save, s);
  const moratorium = ctx.phase === 'MORATORIUM';

  // Fair, seeded team order per day; each free agent receives at most one new CPU offer per day.
  const rng = new Rng(deriveSeed(saveSeed, 'cpu-fa-order', next, date));
  const teams = save.db.select({ id: team.id }).from(team).all().map((t) => t.id).filter(id => includeUser || id !== ctx.userTeamId).sort();
  for (let i = teams.length - 1; i > 0; i--) {
    const j = rng.nextInt(0, i);
    [teams[i], teams[j]] = [teams[j]!, teams[i]!];
  }

  const market = new Map<string, number>();
  const expected = new Map<string, number>();
  // This draw only proposes contracts. Its only book mutation is renouncing the
  // current team's stranded holds after that team's standard proposals finish.
  // Reuse the same per-team snapshot for market pricing and proposals; never
  // retain it across draws, transactions, or the acceptance writer's revalidation.
  const teamStates = new Map(teams.map((tid) => {
    const st = signing ? signing.state(tid) : teamSigningState(save, tid, s);
    const withHolds = teamSalary(st.books, next, lf, { offseason: true });
    return [tid, { st, withHolds }] as const;
  }));
  const rawCapByTeam = teams.map(tid => Math.max(0, lf.cap - teamStates.get(tid)!.withHolds));
  const maxLeagueCapRoom = Math.max(0, ...rawCapByTeam);
  const marketExceptionCeiling = daysOpen >= 18 ? Math.max(maxLeagueCapRoom, lf.ntMLE) : undefined;

  for (const f of fas) {
    const p = profiles.get(f.playerId);
    if (!p) continue;
    const m = marketSalary(model, p, lf);
    market.set(f.playerId, m);
    let exp = Math.max(minSalary(p.nextYos, lf), up1000(m * PUBLIC_DEMAND * askEase(daysOpen, p.ovr)));
    if (daysOpen >= 18 && marketExceptionCeiling !== undefined && exp > marketExceptionCeiling) {
      exp = Math.max(minSalary(p.nextYos, lf), marketExceptionCeiling);
    }
    expected.set(f.playerId, exp);
  }
  const pool = fas.filter((f) => market.has(f.playerId))
    .sort((a, b) => market.get(b.playerId)! - market.get(a.playerId)! || a.playerId.localeCompare(b.playerId));
  // From the minimum pivot on, standard slots go to the highest public-OVR players whose public ask
  // is the minimum (public ratings only, as the roster trim uses).
  const pivot = inMinimumPivot(date, next);
  const publicOvr = pivot ? new SaveReader(save).publicRatings(pool.map((f) => f.playerId)) : new Map<string, { overall: number | null }>();
  const minPool = pivot ? pool.filter((f) => expected.get(f.playerId)! <= minSalary(profiles.get(f.playerId)!.nextYos, lf))
    .sort((a, b) => (publicOvr.get(b.playerId)?.overall ?? 0) - (publicOvr.get(a.playerId)?.overall ?? 0)
      || market.get(b.playerId)! - market.get(a.playerId)! || a.playerId.localeCompare(b.playerId)) : [];

  // The cheapest minimum any unsigned free agent could sign for (hard-cap reservation, A3 soak fix).
  const cheapestMin = pool.reduce((m, f) => Math.min(m, minSalary(profiles.get(f.playerId)!.nextYos, lf)), minSalary(10, lf));
  const claimed = new Set<string>();
  const created: Record<string, FaOffer> = {};

  for (const teamId of teams) {
    const { st, withHolds } = teamStates.get(teamId)!;
    const ownerAllows = ownerSpendingConstraintChecker(save, teamId, next);
    const mine = all.filter((o) => o.teamId === teamId);
    const pending = mine.filter((o) => o.status === 'PENDING');
    const standardPlayers = new Set(st.books.contracts.filter(c => c.type !== 'TWO_WAY' && capHit(c, next) > 0).map(c => c.playerId));
    const twoWayPlayers = new Set(st.books.contracts.filter(c => c.type === 'TWO_WAY' && capHit(c, next) > 0 && !standardPlayers.has(c.playerId)).map(c => c.playerId));
    const standard = standardPlayers.size, twoWays = twoWayPlayers.size;
    // Fill to the target from signed contracts only, so a restricted free agent who never
    // signs cannot leave the roster short. Commitments that may still land (the team's own held
    // restricted free agents, and its open offer sheets as the offering team) instead cap the
    // fill at the regular-season standard maximum, so their arrival cannot push it past 15.
    // An accepted two-way QO lands in a two-way slot (user ruling 2026-11-07), so it caps the two-way fill instead.
    const heldOwn = [...held].filter((pid) => off.qualifyingOffers?.[`${next}:${pid}`]?.teamId === teamId);
    const heldOwnTw = heldOwn.filter((pid) => isTwoWayQo(off.qualifyingOffers?.[`${next}:${pid}`])).length;
    const heldOwnStd = heldOwn.length - heldOwnTw;
    const openSheets = Object.values(off.offerSheetProposals ?? {}).filter((p) => p.season === next && p.offeringTeamId === teamId && p.status === 'PENDING').length
      + save.db.select().from(offerSheet).where(and(eq(offerSheet.offeringTeamId, teamId), eq(offerSheet.status, 'PENDING'))).all().length;
    const pendingStd = pending.filter(isStandard).length;
    let needStd = Math.min(CPU_TARGET.standard - standard - pendingStd, seasonStandardMax - standard - pendingStd - heldOwnStd - openSheets);
    let needTw = CPU_TARGET.twoWay - twoWays - pending.filter((o) => !isStandard(o)).length - heldOwnTw;
    if (needStd <= 0 && needTw <= 0) continue;

    const attempts = new Map<string, number>();
    for (const f of fas) attempts.set(f.playerId, off.cpuAttempts?.[`${next}:${teamId}:${f.playerId}`]?.n ?? 0);
    for (const o of mine) attempts.set(o.playerId, (attempts.get(o.playerId) ?? 0) + 1);
    const pendingFor = new Set(pending.map((o) => o.playerId));
    const open = (f: (typeof fas)[number]) => {
      const last = off.cpuAttempts?.[`${next}:${teamId}:${f.playerId}`];
      return !claimed.has(f.playerId) && !pendingFor.has(f.playerId) && !inRejectionCooldown(last, date)
        && ((attempts.get(f.playerId) ?? 0) < MAX_ATTEMPTS || (!!last && diffDays(last.lastDate, date) >= RETRY_DAYS));
    };
    const available = pool.filter(open);

    // Money this team can commit to one non-minimum signing today.
    const budgetRoom = budget(next, teamId, lf.tax) - teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false });
    const existingBooksApproved = ownerAllows(withHolds).allowed;
    const capRoom = Math.max(0, lf.cap - withHolds);
    const exceptions = availableSigningExceptions(withHolds, lf, { usedCapRoom: st.usedCapRoom, baeUsedLastSeason: st.baeUsedLastSeason, hardCap: st.hardCap })
      .filter((e) => e.type !== 'MINIMUM')
      .map((e) => ({ type: e.type, usable: Math.min(e.usableAmount, e.amount - (st.exceptionUsed[e.type] ?? 0)) }));
    const maxUsableException = exceptions.reduce((max, e) => Math.max(max, e.usable), 0);
    const nonMinAffordable = Math.min(budgetRoom, Math.max(capRoom, maxUsableException));
    let nonMinOpen = !pending.some(isNonMinimum) && budgetRoom > 0;

    const offer = (f: (typeof fas)[number], mechanism: SupportedMechanism, salaries: number[], sp: SigningPlayer, state: SigningTeamState): FaOffer | null => {
      // With no own hold to replace, a new signing cannot repair existing owner-over-limit books.
      // Avoid running the full contract validator for every unrelated candidate in that case.
      const ownHold = f.priorTeamId === teamId && f.capHoldId ? holds.get(f.capHoldId) : undefined;
      if (!existingBooksApproved && (!ownHold || ownHold.renounced)) return null;
      const o: FaOffer = {
        id: `offer-${next}-${teamId}-${f.playerId}-${(attempts.get(f.playerId) ?? 0) + 1}`, season: next, playerId: f.playerId, teamId, mechanism, salaries,
        raisePct: 0, status: 'PENDING', createdDate: date, decidedDate: null, explanation: null, contractId: null,
      };
      const v = checkSigning(contractFor(o), { ...sp, ...waivedSigningEvidence(save, f.playerId, next, date) }, state, nsf, avg, date,
        mechanism === 'TWO_WAY_SLOT' ? priorTwoWaySeasons(save, f.playerId, teamId, next) : 0);
      const blocking = v.violations.filter((x) => !(x.code === 'SIGNING_WINDOW_CLOSED' && moratorium));
      if (blocking.length) return null;
      if (!ownerAllows(v.postSalary).allowed) return null;
      // Voluntary proposals must be fundable under the same saved policy acceptance uses.
      // Optional upgrades reserve veteran minimums for all remaining roster spots; mandatory
      // minimums retain the cheapest available reserve, including pending commitments.
      const commitments = [...pending, ...Object.values(created).filter(c => c.teamId === teamId)].filter(isStandard);
      const reserveCount = !isStandard(o) ? 0 : Math.max(0, CPU_TARGET.standard - standard - commitments.length - 1);
      const reserveSalary = isNonMinimum(o) ? minSalary(10, lf) : cheapestMin;
      const planned = [...commitments.map(contractFor), ...Array.from({ length: reserveCount }, (_, i) => contractFor({
        ...o, playerId: `cpu-budget-reserve:${teamId}:${i}`, mechanism: 'MINIMUM', salaries: [reserveSalary],
      }))];
      const committedPlayers = new Set([o.playerId, ...commitments.map(c => c.playerId)]);
      // Re-run the canonical post-books calculation with planned commitments. Appending their
      // dollars to postSalary would double-count own-FA holds and incomplete-roster charges.
      const plannedBooks = { ...state.books,
        contracts: [...state.books.contracts, ...planned, contractFor(o)],
        capHolds: state.books.capHolds.filter(h => !committedPlayers.has(h.playerId)),
      };
      const ownerPost = teamSalary(plannedBooks, next, lf, { offseason: phaseInfo(phaseAt(cal, date)).capHoldsApply });
      if (!ownerAllows(ownerPost).allowed) return null;
      // An optional upgrade must not consume the hard-cap space needed for the mandatory roster.
      // Reserve the highest service-tier minimum for each remaining standard slot, including
      // pending offers: the cheaper players available today may sign elsewhere before acceptance.
      if (isNonMinimum(o) && v.postSalary + Math.max(0, CPU_TARGET.standard - standard - 1) * minSalary(10, lf) > hardCapLine(v.hardCapAfter, lf)) return null;
      // Hard-cap reservation (A3 soak fix, 2026-11-11): every standard signing, minimums included,
      // must leave room under the hard cap for the team's other open standard spots at the cheapest
      // minimum still on the market, counting the salaries of its own pending and same-day offers.
      if (isStandard(o) && v.postSalary + committedStd() + Math.max(0, needStd - 1) * cheapestMin > hardCapLine(v.hardCapAfter, lf)) return null;
      return o;
    };
    /** First-year salaries of this team's pending and same-day standard offers (not yet on its books). */
    const committedStd = () => [...pending, ...Object.values(created).filter((c) => c.teamId === teamId)]
      .filter(isStandard).reduce((a, c) => a + c.salaries[0]!, 0);

    const tryPlayer = (f: (typeof fas)[number], twoWay: boolean): FaOffer | null => {
      const p = profiles.get(f.playerId) as PlayerProfile;
      const ask = expected.get(f.playerId)!;
      const min = minSalary(p.nextYos, lf);
      const hold = f.capHoldId ? holds.get(f.capHoldId) : undefined;
      const bird: BirdRightsLevel = f.priorTeamId === teamId && !hold?.renounced ? f.birdLevel as BirdRightsLevel : 'NONE';
      const sp: SigningPlayer = { playerId: f.playerId, yos: p.nextYos, birdRights: bird };
      const ps = prior.get(f.playerId);
      if (ps !== undefined) sp.priorSalary = ps;
      if (twoWay) {
        if (p.nextYos > TWO_WAY_MAX_YOS || ask > min) return null;
        return offer(f, 'TWO_WAY_SLOT', [lf.twoWaySalary], sp, st);
      }
      if (ask <= min) return offer(f, 'MINIMUM', [min], sp, st);
      if (!nonMinOpen || ask > budgetRoom) return null;
      // Late low-ball deals are one season (the Item 5 prove-it rule the player applies when answering).
      const years = Math.min(p.age !== null && p.age >= 31 ? 1 : 2, proveItMaxYears([ask], market.get(f.playerId)!, daysOpen, lf.ntMLE) ?? Infinity);
      const salaries = Array<number>(years).fill(ask);
      const tries: SupportedMechanism[] = [];
      if (bird !== 'NONE' && sp.priorSalary !== undefined && ask <= birdMaxFirstYear(bird, { priorSalary: sp.priorSalary, yos: p.nextYos, avgSalary: avg, lf })) tries.push(bird);
      if (withHolds + ask <= lf.cap) tries.push('CAP_ROOM');
      for (const t of EXCEPTION_ORDER) if (exceptions.some((e) => e.type === t && e.usable >= ask)) tries.push(t);
      for (const m of tries) {
        const o = offer(f, m, salaries, sp, st);
        if (o) return o;
      }
      return null;
    };
    const minimumOffer = (f: (typeof fas)[number]): FaOffer | null => {
      const p = profiles.get(f.playerId) as PlayerProfile;
      const ps = prior.get(f.playerId);
      const sp: SigningPlayer = { playerId: f.playerId, yos: p.nextYos, birdRights: 'NONE', ...(ps === undefined ? {} : { priorSalary: ps }) };
      return offer(f, 'MINIMUM', [minSalary(p.nextYos, lf)], sp, st);
    };

    // Under a hard cap with little room left for the open spots, prefer 0–2 YOS players, whose
    // minimum is the cheapest (A3 soak fix); otherwise keep the usual order.
    const capLine = hardCapLine(st.hardCap, lf);
    const payroll = teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false }) + committedStd();
    const tight = needStd > 0 && ((Number.isFinite(capLine) && capLine - payroll < needStd * minSalary(10, lf))
      || !ownerAllows(withHolds + committedStd() + needStd * minSalary(10, lf)).allowed);
    const lowService = (f: (typeof fas)[number]) => (profiles.get(f.playerId)?.nextYos ?? 99) <= 2 ? 0 : 1;
    const candidates = pivot ? minPool.filter(open) : available;
    // Minimum pivot: one-year minimum offers only, best public OVR first, several per day if needed.
    for (const f of tight ? [...candidates].sort((a, b) => lowService(a) - lowService(b)) : candidates) {
      if (needStd <= 0) break;
      const p = profiles.get(f.playerId);
      if (!p) continue;
      const ask = expected.get(f.playerId)!;
      const min = minSalary(p.nextYos, lf);

      // Early skip: if this player's ask exceeds what this team can afford:
      if (ask > min) {
        if (!nonMinOpen || budgetRoom < ask) continue;
        const hasBird = f.priorTeamId === teamId && !holds.get(f.capHoldId ?? '')?.renounced;
        if (!hasBird && ask > nonMinAffordable) {
          continue;
        }
      }

      const o = pivot ? minimumOffer(f) : tryPlayer(f, false);
      if (!o) continue;
      created[o.id] = o;
      claimed.add(f.playerId);
      needStd--;
      if (isNonMinimum(o)) nonMinOpen = false;
    }
    // Late in the market, stranded UFA holds can prevent even minimum roster completion under a
    // hard cap. Give up those rights through the same mutation as the user, then reassess tomorrow.
    // Never renounce a hold backing a live offer or a restricted player's rights.
    if (teamId !== ctx.userTeamId && daysOpen >= 45 && needStd > 0 && !pending.some(isStandard)
      && !Object.values(created).some((o) => o.teamId === teamId && isStandard(o))) {
      for (const f of fas.filter((f) => f.priorTeamId === teamId && f.capHoldId).sort((a, b) => a.playerId.localeCompare(b.playerId))) {
        const h = holds.get(f.capHoldId!);
        if (h && !h.renounced && !pendingFor.has(f.playerId)) renounceTeamHold(save, ctx, teamId, f.playerId);
      }
    }
    for (const f of available) {
      if (needTw <= 0) break;
      if (claimed.has(f.playerId)) continue;
      const p = profiles.get(f.playerId);
      if (!p || p.nextYos > TWO_WAY_MAX_YOS || (expected.get(f.playerId) ?? Infinity) > minSalary(p.nextYos, lf)) continue;
      const o = tryPlayer(f, true);
      if (!o) continue;
      created[o.id] = o;
      claimed.add(f.playerId);
      needTw--;
    }
  }
  const n = Object.keys(created).length;
  if (n) {
    const write = () => writeOffseasonSettings(save, (o) => ({ ...o, offers: { ...o.offers, ...created } }));
    if (signing) signing.unaffected(write); else write();
  }
  return n;
}

/** Distinct players per team for `season`, including accepted unterminated extensions. Read-only. */
export function rosterCounts(save: SaveHandle, season: number): Map<string, { standard: number; twoWay: number }> {
  const read = readRosterCounts(save, season);
  if (read.blockers.length) throw new ExtensionCommitmentError(read.blockers);
  return read.counts;
}
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
