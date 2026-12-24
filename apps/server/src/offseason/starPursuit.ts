import { availableSigningExceptions, hardCapLine, minSalary, teamSalary, type BirdRightsLevel, type SigningPlayer } from '@nba/cba';
import { deriveSeed, diffDays, Rng } from '@nba/core';
import { freeAgent, offerSheet, rosterSlot, team, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { ownerSpendingConstraintChecker } from '../franchise/ownerService.js';
import { SaveReader } from '../save/readModel.js';
import { readRosterCounts } from '../save/rosterCounts.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { cpuRoomTrade, roomMemoRollbackGuard, type RoomSnapshotMemo } from '../transactions/cpuTrades.js';
import { waivedSigningEvidence } from '../roster/waivedEvidence.js';
import { buildLeagueCalendar } from '@nba/cba';
import { CPU_TARGET, MAX_ATTEMPTS, RETRY_DAYS, inRejectionCooldown } from './cpuFreeAgency.js';
import { ownerBudgets } from './cpuBudget.js';
import { averageSalary, type NextSeasonFinancials } from './financials.js';
import { signingStateMemo } from './signingStateMemo.js';
import { checkSigning, offerContract, renounceTeamHoldDeferred, type FaOffer, type SupportedMechanism } from './freeAgency.js';
import { askEase, marketSalary, playerProfiles, proveItMaxYears, PUBLIC_DEMAND, type MarketModel } from './market.js';
import type { OffseasonContext } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';

/**
 * Star pursuit (user ruling 2026-11-20, "do tier 1 and tier 2 together"). The CPU roster-fill pass only
 * signs players to reach 14 standard contracts, so a team at 14 never looked at an unsigned star and nobody
 * made cap room for one. This pass runs after the fill pass each offseason day and, for the best few unsigned
 * free agents only:
 *  - Tier 1: the CPU team whose rotation improves most (the star beats its 8th-best player by `minUpgrade`)
 *    and that has a legal, budget-approved route makes the usual persisted offer at the public ask. The offseason
 *    roster limit allows it; rollover trim later cuts the weakest player, so no waive is needed here.
 *  - Tier 2: when a wanting team has the budget but not the cap room or an exception, it first renounces the cap
 *    holds of its own unsigned free agents (only if that alone creates the room), then sends salary to a
 *    team with room (`cpuRoomTrade`, authoritative `inspect`), then makes the offer from the cleared books.
 * Prices, asks, owner budgets, hard caps and the roster-fill rules are unchanged; every offer is answered by the
 * player on a later day exactly like any other offer.
 */
export const STAR_PURSUIT = {
  /** Unsigned free agents considered per day, best public OVR first. */
  stars: 5,
  /** Below this public OVR a free agent is not a "star". */
  minOvr: 68,
  /** The star must beat the team's weakest top-`topN` player by at least this much OVR. */
  minUpgrade: 3,
  topN: 8,
  maxOffersPerDay: 4,
  maxRoomTradesPerDay: 1,
  /** Suitors (best upgrade first) allowed to clear room by trade; every eligible team may sign him directly. */
  suitorsPerStar: 6,
  /** Standard places a pursuing team may hold, counting owed and pending ones (fill target 14 + one star). */
  maxStandard: 15,
} as const;

const EXCEPTION_ORDER = ['ROOM_MLE', 'NT_MLE', 'TP_MLE', 'BAE'] as const;
const up1000 = (n: number) => Math.ceil(n / 1000) * 1000;

export interface StarPursuitResult { offers: number; roomTrades: number; holdsRenounced: number; stars: string[] }

/** Call inside the offseason day transaction, after `cpuOffers`. */
export function starPursuit(save: SaveHandle, ctx: OffseasonContext, nsf: NextSeasonFinancials, date: string, model: MarketModel, trace?: string[], signing = signingStateMemo(save, ctx.season)): StarPursuitResult {
  const result: StarPursuitResult = { offers: 0, roomTrades: 0, holdsRenounced: 0, stars: [] };
  const { season: s, nextSeason: next } = ctx;
  const lf = nsf.lf;
  const off = offseasonSettings(save);
  const held = new Set(off.qoHeld?.[next] ?? []);
  const fas = save.db.select().from(freeAgent).where(and(eq(freeAgent.season, next), isNull(freeAgent.signedContractId))).all()
    .filter(f => f.type === 'UFA' && !held.has(f.playerId));
  if (!fas.length) return result;

  const reader = new SaveReader(save);
  const ratings = reader.publicRatings(fas.map(f => f.playerId));
  const stars = fas.map(f => ({ f, ovr: ratings.get(f.playerId)?.overall ?? 0 })).filter(x => x.ovr >= STAR_PURSUIT.minOvr)
    .sort((a, b) => b.ovr - a.ovr || a.f.playerId.localeCompare(b.f.playerId)).slice(0, STAR_PURSUIT.stars);
  if (!stars.length) return result;

  const profiles = playerProfiles(save, stars.map(x => x.f.playerId), date);
  const saveSeed = savedMetaColumns(save).saveSeed;
  const budget = ownerBudgets(save, saveSeed);
  const prior = new Map<string, number>();
  const cal = buildLeagueCalendar(next);
  const daysOpen = diffDays(cal.keyDates.moratoriumEnd, date) + 1;
  const moratorium = ctx.phase === 'MORATORIUM';
  const avg = averageSalary(save, s);
  const rng = new Rng(deriveSeed(saveSeed, 'star-pursuit', next, date));
  const teams = save.db.select({ id: team.id }).from(team).all().map(t => t.id).filter(id => id !== ctx.userTeamId).sort();
  for (let i = teams.length - 1; i > 0; i--) { const j = rng.nextInt(0, i); [teams[i], teams[j]] = [teams[j]!, teams[i]!]; }

  const slots = save.db.select().from(rosterSlot).all().filter(r => r.slotType === 'STANDARD');
  const rosterOvr = new Map<string, number[]>();
  const rosterRatings = reader.publicRatings(slots.map(r => r.playerId));
  for (const r of slots) (rosterOvr.get(r.teamId) ?? rosterOvr.set(r.teamId, []).get(r.teamId)!).push(rosterRatings.get(r.playerId)?.overall ?? 0);
  const weakestTop = (teamId: string) => {
    const top = (rosterOvr.get(teamId) ?? []).sort((a, b) => b - a).slice(0, STAR_PURSUIT.topN);
    return top.length < STAR_PURSUIT.topN ? 0 : top[top.length - 1]!;
  };

  const allOffers = Object.values(off.offers ?? {}).filter(o => o.season === next);
  const starsWithPending = new Set(allOffers.filter(o => o.status === 'PENDING').map(o => o.playerId));
  const teamsBusy = new Set(allOffers.filter(o => o.status === 'PENDING' && o.mechanism !== 'MINIMUM' && o.mechanism !== 'TWO_WAY_SLOT').map(o => o.teamId));
  // A star may take at most one place above the 14-player fill target: a team already holding (or owed) 15 standard places never pursues.
  const places = readRosterCounts(save, next).counts;
  const pendingStandard = (teamId: string) => allOffers.filter(o => o.teamId === teamId && o.status === 'PENDING' && o.mechanism !== 'TWO_WAY_SLOT').length;
  // Commitments that may still land as standard places: the team's own held restricted free agents (even a two-way QO can convert to a standard deal when two-way slots are full) and its open offer sheets.
  const heldStandard = (teamId: string) => [...held].filter(pid => off.qualifyingOffers?.[`${next}:${pid}`]?.teamId === teamId).length;
  const openSheets = (teamId: string) => Object.values(off.offerSheetProposals ?? {}).filter(p => p.season === next && p.offeringTeamId === teamId && p.status === 'PENDING').length
    + save.db.select().from(offerSheet).where(and(eq(offerSheet.offeringTeamId, teamId), eq(offerSheet.status, 'PENDING'))).all().length;
  const hasPlace = (teamId: string) => (places.get(teamId)?.standard ?? 0) + pendingStandard(teamId) + heldStandard(teamId) + openSheets(teamId) < STAR_PURSUIT.maxStandard;
  const created: Record<string, FaOffer> = {};
  // Reused only while nothing was written to this connection (see roomMemoRollbackGuard); one per invocation, never shared across days.
  const roomMemo: RoomSnapshotMemo = {};
  // The day may share the roster-fill pass's memo; writes there invalidate it.
  // A failed direct route is tried again in the room-clearing pass. Reuse its
  // proposal-independent calculations only for the exact immutable signing state;
  // any write makes signing.state return a new object, including trial renounces.
  const routeInputs = new WeakMap<ReturnType<typeof signing.state>, {
    withHolds: number; budgetRoom: number;
    ownerAllows?: ReturnType<typeof ownerSpendingConstraintChecker>;
    exceptions?: { type: string; usable: number }[];
  }>();

  const rawCap = teams.map(t => Math.max(0, lf.cap - teamSalary(signing.state(t).books, next, lf, { offseason: true })));
  const ceiling = daysOpen >= 18 ? Math.max(0, ...rawCap, lf.ntMLE) : undefined;

  for (const { f, ovr } of stars) {
    if (result.offers >= STAR_PURSUIT.maxOffersPerDay) break;
    if (starsWithPending.has(f.playerId)) continue;
    const p = profiles.get(f.playerId);
    if (!p) continue;
    const min = minSalary(p.nextYos, lf);
    const market = marketSalary(model, p, lf);
    let ask = Math.max(min, up1000(market * PUBLIC_DEMAND * askEase(daysOpen, p.ovr)));
    if (ceiling !== undefined && ask > ceiling) ask = Math.max(min, ceiling);
    if (ask <= min) continue; // minimum-salary players are the roster-fill pass's job
    result.stars.push(f.playerId);

    const suitors = teams.map((teamId, order) => ({ teamId, order, gain: ovr - weakestTop(teamId) }))
      .filter(x => x.gain >= STAR_PURSUIT.minUpgrade && !teamsBusy.has(x.teamId) && hasPlace(x.teamId))
      .filter(x => {
        const last = off.cpuAttempts?.[`${next}:${x.teamId}:${f.playerId}`];
        const n = last?.n ?? 0;
        return !inRejectionCooldown(last, date) && (n < MAX_ATTEMPTS || (!!last && diffDays(last.lastDate, date) >= RETRY_DAYS));
      })
      .sort((a, b) => b.gain - a.gain || a.order - b.order);

    trace?.push(`${f.playerId} ovr ${ovr} ask ${ask} suitors ${suitors.map(x => x.teamId + ':' + x.gain).join(',')}`);
    let done = false;
    // First look for a suitor who can sign him as things stand; only then let a suitor clear room.
    for (const allowTrade of [false, true]) for (const { teamId } of allowTrade ? suitors.slice(0, STAR_PURSUIT.suitorsPerStar) : suitors) {
      if (done) break;
      const route = () => {
        const st = signing.state(teamId);
        let inputs = routeInputs.get(st);
        if (!inputs) {
          const withHolds = teamSalary(st.books, next, lf, { offseason: true });
          inputs = { withHolds,
            budgetRoom: budget(next, teamId, lf.tax) - teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false }) };
          routeInputs.set(st, inputs);
        }
        const { withHolds, budgetRoom } = inputs;
        if (budgetRoom < ask) return { offer: null, needRoom: 0, st, budgetOk: false };
        const ownerAllows = inputs.ownerAllows ??= ownerSpendingConstraintChecker(save, teamId, next);
        const exceptions = inputs.exceptions ??= availableSigningExceptions(withHolds, lf, { usedCapRoom: st.usedCapRoom, baeUsedLastSeason: st.baeUsedLastSeason, hardCap: st.hardCap })
          .filter(e => e.type !== 'MINIMUM').map(e => ({ type: e.type, usable: Math.min(e.usableAmount, e.amount - (st.exceptionUsed[e.type] ?? 0)) }));
        const tries: SupportedMechanism[] = [];
        if (withHolds + ask <= lf.cap) tries.push('CAP_ROOM');
        for (const t of EXCEPTION_ORDER) if (exceptions.some(e => e.type === t && e.usable >= ask)) tries.push(t);
        const years = Math.min(p.age !== null && p.age >= 31 ? 1 : 2, proveItMaxYears([ask], market, daysOpen, lf.ntMLE) ?? Infinity);
        for (const mechanism of tries) {
          const o: FaOffer = { id: `offer-${next}-${teamId}-${f.playerId}-${(off.cpuAttempts?.[`${next}:${teamId}:${f.playerId}`]?.n ?? 0) + 1}`,
            season: next, playerId: f.playerId, teamId, mechanism, salaries: Array<number>(years).fill(ask), raisePct: 0, status: 'PENDING',
            createdDate: date, decidedDate: null, explanation: null, contractId: null };
          const sp: SigningPlayer = { playerId: f.playerId, yos: p.nextYos, birdRights: (f.priorTeamId === teamId ? f.birdLevel : 'NONE') as BirdRightsLevel,
            ...waivedSigningEvidence(save, f.playerId, next, date) };
          const ps = prior.get(f.playerId);
          if (ps !== undefined) sp.priorSalary = ps;
          const v = checkSigning(offerContract(save, o), sp, st, nsf, avg, date);
          if (v.violations.some(x => !(x.code === 'SIGNING_WINDOW_CLOSED' && moratorium))) continue;
          if (!ownerAllows(v.postSalary).allowed) continue;
          // A star must not take the hard-cap space the mandatory roster needs (the same reservation the fill pass applies to optional upgrades):
          // an exception signing can trigger a hard cap, and the rollover fill (one-year minimums to 14 standard) must still fit under it.
          const pendingStd = allOffers.filter(x => x.teamId === teamId && x.status === 'PENDING' && x.mechanism !== 'TWO_WAY_SLOT');
          const stillOpen = Math.max(0, CPU_TARGET.standard - (places.get(teamId)?.standard ?? 0) - pendingStd.length - 1);
          if (v.postSalary + pendingStd.reduce((a, x) => a + x.salaries[0]!, 0) + stillOpen * minSalary(10, lf) > hardCapLine(v.hardCapAfter, lf)) continue;
          return { offer: o, needRoom: 0, st, budgetOk: true };
        }
        return { offer: null, needRoom: Math.max(0, withHolds + ask - lf.cap), st, budgetOk: true };
      };
      let r = route();
      trace?.push(`  ${teamId} trade=${allowTrade} offer=${r.offer?.mechanism ?? 'none'} needRoom=${r.needRoom} budgetOk=${r.budgetOk}`);
      // Tier 2a: renounce the cap holds of its own other unsigned free agents when that opens a legal route (cap room or an
      // exception that holds were blocking); undone unless the star's offer then becomes legal.
      if (!r.offer && r.budgetOk && allowTrade) {
        const own = r.st.books.capHolds.filter(h => h.playerId !== f.playerId && fas.some(x => x.playerId === h.playerId && x.priorTeamId === teamId))
          .sort((a, b) => b.amount - a.amount || a.playerId.localeCompare(b.playerId));
        if (own.length) {
          const restoreRoomMemo = roomMemoRollbackGuard(save, roomMemo);
          const restoreSigning = signing.beginTrial();
          save.sqlite.exec('SAVEPOINT star_holds');
          let n = 0;
          const events: OffseasonEvent[] = [];
          for (const h of own) { const rr = renounceTeamHoldDeferred(save, ctx, teamId, h.playerId); if (rr.applied) n++; if (rr.event) events.push(rr.event); }
          const r2 = n ? route() : r;
          // The RENOUNCE events are written only for a kept trial (a rolled-back one never needs them): same events, same order.
          if (r2.offer) { recordEvents(save, events); save.sqlite.exec('RELEASE star_holds'); result.holdsRenounced += n; r = r2; }
          else { save.sqlite.exec('ROLLBACK TO star_holds; RELEASE star_holds'); restoreRoomMemo(); restoreSigning(); }
        }
      }
      if (!r.offer && r.budgetOk && r.needRoom > 0 && allowTrade && result.roomTrades < STAR_PURSUIT.maxRoomTradesPerDay) {
        // Tier 2: nobody could sign him directly, so this suitor clears the room first.
        if (cpuRoomTrade(save, date, teamId, r.needRoom, undefined, roomMemo)) { result.roomTrades++; r = route(); }
      }
      if (!r.offer) continue;
      created[r.offer.id] = r.offer;
      starsWithPending.add(f.playerId);
      teamsBusy.add(teamId);
      result.offers++;
      done = true;
    }
  }
  if (result.offers) writeOffseasonSettings(save, o => ({ ...o, offers: { ...o.offers, ...created } }));
  return result;
}
