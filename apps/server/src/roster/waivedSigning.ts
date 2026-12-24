import { buildLeagueCalendar, minSalary } from '@nba/cba';
import { contract, contractYear, freeAgent, player, rosterSlot, rotationPlan, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { averageSalary, nextSeasonFinancials } from '../offseason/financials.js';
import { commitSigning, offerContract, teamSigningState, type FaOffer } from '../offseason/freeAgency.js';
import { offseasonContext } from '../offseason/options.js';
import { liveYearsFrom } from '../offseason/rosterTrim.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { clearSavedActiveLists } from '../season/activeLists.js';
import { liveSessionManager } from '../season/liveSession.js';
import { currentCapYearBooks } from './twoWayConversion.js';
import { capYearOf } from './waive.js';
import { waivedSigningEvidence } from './waivedEvidence.js';
import { checkDatedSigning, datedSigningPlan } from './datedSigning.js';

export class WaivedSigningError extends Error {
  constructor(readonly statusCode: 400 | 409 | 422 | 503, readonly code: string, message: string) { super(message); }
}

/** One-year minimum agreement, with dated pay and separate veteran reimbursement. */
export function signWaivedPlayer(save: SaveHandle, playerId: string, body?: unknown) {
  if (typeof playerId !== 'string' || !/^[\w.:-]{1,200}$/.test(playerId) ||
    (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length))) {
    throw new WaivedSigningError(400, 'INVALID_REQUEST', 'Name a player; this one-year minimum agreement accepts an empty body.');
  }
  try {
    return save.sqlite.transaction(() => {
      const ctx = offseasonContext(save);
      if (!ctx.userTeamId) throw new WaivedSigningError(409, 'NO_USER_TEAM', 'This save has no managed team.');
      const teamId = ctx.userTeamId;
      const year = capYearOf(ctx.date);
      const cal = buildLeagueCalendar(year);
      if (ctx.seasonComplete || ctx.date < cal.keyDates.regularSeasonStart || ctx.date > cal.keyDates.regularSeasonEnd) {
        throw new WaivedSigningError(409, 'SIGNING_WINDOW_CLOSED', 'Waived-player minimum agreements are available during the regular season.');
      }
      if (liveSessionManager.getActiveSession()) throw new WaivedSigningError(409, 'LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
      const evidence = waivedSigningEvidence(save, playerId, year, ctx.date);
      if (evidence.waivedThisSeasonSalary === undefined) throw new WaivedSigningError(422, 'NOT_WAIVED_THIS_SEASON', 'No regular-season waiver exists for this player.');
      const fas = save.db.select().from(freeAgent).where(eq(freeAgent.playerId, playerId)).all();
      const fa = fas.find(f => !f.signedContractId && f.type === 'UFA' && (f.season === year || f.season === year + 1));
      const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
      const active = save.db.select().from(contract).where(and(eq(contract.playerId, playerId), isNull(contract.terminatedDate))).all().filter(c => {
        const accepted = readAcceptedCommitments(save, { contractId: c.id });
        return accepted.blockers.length || accepted.commitments.some(a => !a.terminated && a.schedule.some(y => y.season >= year)) ||
          liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all(), year).length;
      });
      if (!fa || !p || p.retiredSeason !== null || active.length || save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, playerId)).get()) {
        throw new WaivedSigningError(409, 'ALREADY_SIGNED', 'The player must be an unsigned, non-retired unrestricted free agent without another live contract.');
      }
      const nsf = nextSeasonFinancials(save, year);
      if (!nsf) throw new WaivedSigningError(422, 'BOOKS_EVIDENCE_UNAVAILABLE', `Missing ${year} league financials.`);
      const offer: FaOffer = { id: `waived-sign-${year}-${playerId}`, playerId, teamId, season: year, mechanism: 'MINIMUM',
        salaries: [minSalary(p.yos, nsf.lf)], raisePct: 0, status: 'ACCEPTED', createdDate: ctx.date, decidedDate: ctx.date, explanation: null, contractId: null };
      const priced = datedSigningPlan(save, offerContract(save, offer), p.yos, nsf, ctx.date);
      if (priced.blockers.length) throw new WaivedSigningError(422, priced.blockers[0]!.code, priced.blockers[0]!.detail);
      const k = priced.contract;
      const current = currentCapYearBooks(save, teamId, year);
      const state = { ...teamSigningState(save, teamId, year - 1), hardCap: current.hardCap,
        books: { ...current.books, deadMoney: [...current.books.deadMoney, { season: year, amount: current.reservedSalary }] } };
      const v = checkDatedSigning(k, { playerId, yos: p.yos, birdRights: 'NONE', ...evidence }, state, nsf, averageSalary(save, year), ctx.date);
      if (!v.legal) throw new WaivedSigningError(422, v.violations[0]!.code, v.violations.map(x => `${x.code}: ${x.detail}`).join('; '));
      const owner = checkOwnerSpendingConstraint(save, teamId, v.postSalary, year);
      if (!owner.allowed) throw new WaivedSigningError(422, 'OWNER_SPENDING_LIMIT_EXCEEDED', owner.reason ?? 'The owner spending limit prevents this signing.');
      // The existing waiver path creates the upcoming offseason row. Materialize the current row under this lock.
      const currentFa = fas.find(f => f.season === year);
      const rights = { type: 'UFA' as const, priorTeamId: fa.priorTeamId, birdLevel: 'NONE' as const, capHoldId: null, signedContractId: null };
      if (currentFa?.signedContractId) {
        const prior = save.db.select().from(contract).where(eq(contract.id, currentFa.signedContractId)).get();
        if (!prior || prior.playerId !== playerId || !prior.terminatedDate || prior.terminatedDate > ctx.date) {
          throw new WaivedSigningError(409, 'ALREADY_SIGNED', 'The current listing does not reference a verified ended signing.');
        }
        // A subsequent waiver reopens the upcoming listing; reopen its ended current-season signing too.
        save.db.update(freeAgent).set(rights).where(eq(freeAgent.id, currentFa.id)).run();
      } else if (!currentFa) save.db.insert(freeAgent).values({ id: `fa-${year}-${playerId}`, playerId, season: year, ...rights }).run();
      const contractId = commitSigning(save, nsf, offer, v, ctx.date, k);
      // Close the upcoming offseason listing too: the same player cannot be sold twice.
      save.db.update(freeAgent).set({ signedContractId: contractId }).where(and(eq(freeAgent.playerId, playerId), isNull(freeAgent.signedContractId))).run();
      clearSavedActiveLists(save, [teamId]);
      save.db.update(rotationPlan).set({ autoSubs: true, updatedAt: ctx.date }).where(and(eq(rotationPlan.teamId, teamId), isNull(rotationPlan.gameId))).run();
      const ledgerId = `sign-${contractId}`;
      save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: ctx.date, date: ctx.date,
        season: year, phase: ctx.phase as typeof transactionLedger.$inferInsert.phase, type: 'SIGN', teamId, teamIds: [teamId], playerIds: [playerId], pickIds: [],
        salaryDelta: v.postSalary - v.preSalary, cashDelta: 0, contractId,
        notes: `Dated minimum agreement (CBA I §1(kk), IV §6(h), VII §3(f)): ${priced.minimum.remainingDays}/${priced.minimum.totalDays} regular-season days; pay $${k.years[0]!.baseSalary}, cap charge $${k.years[0]!.reimbursedCapHit ?? k.years[0]!.baseSalary}.` }).run();
      return { applied: true as const, contractId, playerId, teamId, date: ctx.date, salary: k.years[0]!.baseSalary, ledgerId };
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new WaivedSigningError(503, 'SAVE_BUSY', 'The save is busy; nothing changed.');
    throw error;
  }
}
