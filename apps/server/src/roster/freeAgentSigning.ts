import { buildLeagueCalendar, mechanismTermLimits, minSalary, teamSalary, type SigningPlayer } from '@nba/cba';
import { contract, contractYear, freeAgent, player, rosterSlot, rotationPlan, transactionLedger, type SaveHandle } from '@nba/schema';
import { diffDays } from '@nba/core';
import { and, eq, gt, gte, isNull } from 'drizzle-orm';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { averageSalary, nextSeasonFinancials } from '../offseason/financials.js';
import {
  commitSigning, offerContract, parseOffer, priorTwoWaySeasons, scheduleFor, teamSigningState, TWO_WAY_MAX_YOS,
  type FaOffer, type SupportedMechanism,
} from '../offseason/freeAgency.js';
import { askEase, askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, proveItMaxYears, PROVE_IT, PUBLIC_DEMAND } from '../offseason/market.js';
import { offseasonContext } from '../offseason/options.js';
import { offseasonSettings } from '../offseason/store.js';
import { readAcceptedCommitments } from '../save/extensionCommitments.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { SaveReader } from '../save/readModel.js';
import { clearSavedActiveLists } from '../season/activeLists.js';
import { liveSessionManager } from '../season/liveSession.js';
import { currentCapYearBooks } from './twoWayConversion.js';
import { capYearOf } from './waive.js';
import { waivedSigningEvidence } from './waivedEvidence.js';
import { liveYearsFrom } from '../offseason/rosterTrim.js';
import { checkDatedSigning, datedSigningPlan } from './datedSigning.js';
import { marketSchemeFits } from '../offseason/marketScouting.js';
import { getCoachProfile } from '../coaching/coachService.js';
import { loadTactics } from '../save/gamePlan.js';

/**
 * Regular-cap-year free agency: players still unsigned after the offseason roll over into the new cap
 * year and stay on the market. The managed team signs them with the SAME legality engine as offseason
 * offers (`checkSigning`, owner budget, hard cap, roster limits, exceptions) but the answer is immediate:
 * a player signs on the spot when the offer meets his (fully eased, seeded) ask, otherwise the page says why not.
 * CPU rules are untouched; this is a user-side door onto the unchanged market.
 */
export class FreeAgentSigningError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409 | 422 | 503, readonly code: string, message: string) { super(message); }
}

const m$ = (n: number) => `$${(n / 1e6).toFixed(2)}M`;
const MECHANISMS = ['MINIMUM', 'CAP_ROOM', 'ROOM_MLE', 'NT_MLE', 'TP_MLE', 'BAE', 'TWO_WAY_SLOT'] as const;
const RANGES: Record<(typeof MECHANISMS)[number], string> = { ROOM_MLE: 'Room exception', NT_MLE: 'Non-taxpayer MLE', TP_MLE: 'Taxpayer MLE', BAE: 'Bi-annual exception', CAP_ROOM: 'Cap room', MINIMUM: 'Minimum contract', TWO_WAY_SLOT: 'Two-way slot' };

interface Window { ctx: ReturnType<typeof offseasonContext>; teamId: string; year: number; nsf: NonNullable<ReturnType<typeof nextSeasonFinancials>>; }

function openWindow(save: SaveHandle): Window | { closed: string } {
  const ctx = offseasonContext(save);
  if (!ctx.userTeamId) return { closed: 'This save has no managed team.' };
  if (ctx.seasonComplete) return { closed: `The ${ctx.nextSeason}-${String(ctx.nextSeason + 1).slice(2)} season has not started. Use the offseason free-agency desk until the league rolls over.` };
  const year = capYearOf(ctx.date);
  const nsf = nextSeasonFinancials(save, year);
  if (!nsf) return { closed: `There are no ${year}-${String(year + 1).slice(2)} financial figures yet.` };
  return { ctx, teamId: ctx.userTeamId, year, nsf };
}

/** Unsigned, unretired unrestricted free agents in this cap year. */
function marketRows(save: SaveHandle, year: number) {
  const held = new Set(offseasonSettings(save).qoHeld?.[year] ?? []);
  const listings = save.db.select().from(freeAgent).all();
  const current = listings.filter(f => f.season === year);
  const unavailable = new Set(save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).all().map(r => r.id));
  const excluded = new Set([...held, ...current.map(f => f.playerId),
    ...listings.filter(f => f.type !== 'UFA' && !f.signedContractId).map(f => f.playerId),
    ...unavailable]);
  const today = savedMetaColumns(save).currentDate;
  const live = save.db.select({ c: contract, y: contractYear }).from(contract)
    .innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(and(isNull(contract.terminatedDate), gte(contractYear.season, year))).all();
  for (const { c, y } of live) if ((!c.termEnd || c.termEnd >= today) && liveYearsFrom([y], year).length) unavailable.add(c.playerId);
  const accepted = readAcceptedCommitments(save);
  for (const c of accepted.commitments) if (!c.terminated && c.schedule.some(y => y.season >= year)) unavailable.add(c.playerId);
  for (const id of unavailable) excluded.add(id);
  // An import may contain known unsigned veterans without a free_agent row. Discover
  // them read-only; never promote unrated placeholders or unsigned rookie rights.
  // Unknown accepted-contract evidence prevents inferred eligibility altogether.
  const candidates = accepted.blockers.length ? [] : save.db.select({ id: player.personId }).from(player)
    .where(and(isNull(player.retiredSeason), gt(player.yos, 0))).all().filter(p => !excluded.has(p.id));
  const ratings = new SaveReader(save).publicRatings(candidates.map(p => p.id));
  const inferred: (typeof freeAgent.$inferSelect)[] = candidates.filter(p => ratings.get(p.id)?.overall != null).map(p => ({
    id: `fa-${year}-${p.id}`, playerId: p.id, season: year, type: 'UFA', priorTeamId: null,
    birdLevel: 'NONE', capHoldId: null, signedContractId: null,
  }));
  return [...current, ...inferred]
    .filter(f => !unavailable.has(f.playerId))
    .filter(f => !f.signedContractId)
    .filter(f => f.type === 'UFA' && !held.has(f.playerId));
}

function teamState(save: SaveHandle, teamId: string, year: number) {
  const current = currentCapYearBooks(save, teamId, year);
  return { ...teamSigningState(save, teamId, year - 1), hardCap: current.hardCap,
    books: { ...current.books, deadMoney: [...current.books.deadMoney, { season: year, amount: current.reservedSalary }] } };
}

function publicAsk(save: SaveHandle, w: Window, p: NonNullable<ReturnType<typeof playerProfiles> extends Map<string, infer V> ? V : never>, model: ReturnType<typeof buildMarketModel>) {
  const min = minSalary(Math.max(0, p.nextYos - 1), w.nsf.lf);
  const daysOpen = Math.max(0, diffDays(buildLeagueCalendar(w.year).keyDates.moratoriumEnd, w.ctx.date));
  const market = Math.max(min, marketSalary(model, p, w.nsf.lf));
  const ceiling = daysOpen >= 18 ? w.nsf.lf.ntMLE : undefined;
  let ask = Math.max(min, Math.ceil(market * PUBLIC_DEMAND * askEase(daysOpen, p.ovr) / 1000) * 1000);
  if (ceiling !== undefined && ask > ceiling) ask = Math.max(min, ceiling);
  return { min, market, ask, daysOpen };
}

export function freeAgentMarketView(save: SaveHandle) {
  const w = openWindow(save);
  if ('closed' in w) return { open: false as const, reason: w.closed, team: null, players: [] };
  const rows = marketRows(save, w.year);
  const offensiveScheme = loadTactics(save, w.teamId).offensiveScheme ?? getCoachProfile(save, w.teamId).preferredScheme;
  const fits = marketSchemeFits(save, rows.map(r => r.playerId), offensiveScheme);
  const profiles = playerProfiles(save, rows.map(r => r.playerId), w.ctx.date);
  const model = buildMarketModel(save, w.year - 1);
  const st = teamState(save, w.teamId, w.year);
  const avg = averageSalary(save, w.year);
  const payroll = teamSalary(st.books, w.year, w.nsf.lf, { offseason: false });
  const standard = st.books.contracts.filter(c => c.type !== 'TWO_WAY').length;
  const live = liveSessionManager.getActiveSession() ? 'Finish or abandon the live game before changing the roster.' : null;
  const players = rows.map(r => {
    const p = profiles.get(r.playerId);
    if (!p) return null;
    const { min, ask } = publicAsk(save, w, p, model);
    const yos = p.nextYos - 1;
    const salary = Math.max(ask, min);
    let reason: string | null = live;
    let route: SupportedMechanism | null = null;
    let firstViolation: string | null = null;
    if (!reason) for (const m of MECHANISMS) {
      if (m === 'MINIMUM' && salary > min) continue;
      if (m === 'TWO_WAY_SLOT' && (yos > TWO_WAY_MAX_YOS || salary > min)) continue;
      const priced = datedSigningPlan(save, offerContract(save, { playerId: r.playerId, teamId: w.teamId, mechanism: m, season: w.year, salaries: m === 'TWO_WAY_SLOT' ? [w.nsf.lf.twoWaySalary] : scheduleFor(salary, mechanismTermLimits(m).minYears, 0) }), yos, w.nsf, w.ctx.date);
      if (priced.blockers.length) { firstViolation ??= priced.blockers[0]!.detail; continue; }
      const k = priced.contract;
      const sp: SigningPlayer = { playerId: r.playerId, yos, birdRights: 'NONE', ...waivedSigningEvidence(save, r.playerId, w.year, w.ctx.date) };
      const v = checkDatedSigning(k, sp, st, w.nsf, avg, w.ctx.date, m === 'TWO_WAY_SLOT' ? priorTwoWaySeasons(save, r.playerId, w.teamId, w.year) : 0);
      const owner = v.legal ? checkOwnerSpendingConstraint(save, w.teamId, v.postSalary, w.year) : null;
      if (v.legal && owner?.allowed) { route = m; break; }
      firstViolation ??= owner && !owner.allowed ? owner.reason ?? 'The owner spending limit prevents this signing.' : v.violations[0]?.detail ?? null;
    }
    if (!route && !reason) reason = firstViolation ?? 'No signing route is legal for your team.';
    return { playerId: r.playerId, name: p.name, age: p.age, ovr: p.ovr, potential: p.potential, positions: p.positions ?? [], priorTeamId: r.priorTeamId,
      yos, minimumSalary: min, ask, route, reason, schemeFit: fits.get(r.playerId) ?? null };
  }).filter((x): x is NonNullable<typeof x> => x !== null).sort((a, b) => (b.ovr ?? 0) - (a.ovr ?? 0) || a.playerId.localeCompare(b.playerId));
  const lf = w.nsf.lf;
  return { open: true as const, reason: null, year: w.year, date: w.ctx.date, offensiveScheme, mechanisms: MECHANISMS.map(m => ({ id: m, label: RANGES[m] })),
    team: { teamId: w.teamId, payroll, capRoom: Math.max(0, lf.cap - payroll), standardContracts: standard, cap: lf.cap, tax: lf.tax, apron1: lf.apron1, apron2: lf.apron2, hardCap: st.hardCap },
    players };
}

/** Everything a signing needs, read-only. `blockers` empty means `signFreeAgent` with the same body succeeds on this date. */
function plan(save: SaveHandle, playerId: string, raw: unknown) {
  if (typeof playerId !== 'string' || !/^[\w.:-]{1,200}$/.test(playerId)) throw new FreeAgentSigningError(400, 'INVALID_REQUEST', 'Name a player.');
  let input;
  try { input = parseOffer({ ...(raw as object), playerId }); } catch (e) { throw new FreeAgentSigningError(400, 'INVALID_OFFER', (e as Error).message); }
  if (!(MECHANISMS as readonly string[]).includes(input.mechanism)) throw new FreeAgentSigningError(400, 'INVALID_OFFER', `mechanism must be one of ${MECHANISMS.join(', ')}.`);
  const w = openWindow(save);
  if ('closed' in w) throw new FreeAgentSigningError(409, 'MARKET_CLOSED', w.closed);
  const p = save.db.select().from(player).where(eq(player.personId, playerId)).get();
  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, playerId), eq(freeAgent.season, w.year))).get()
    ?? marketRows(save, w.year).find(f => f.playerId === playerId);
  const blockers: { code: string; detail: string }[] = [];
  const gate = (code: string, detail: string) => blockers.push({ code, detail });
  if (!p || !fa) throw new FreeAgentSigningError(404, 'NOT_A_FREE_AGENT', `${playerId} is not on the ${w.year}-${String(w.year + 1).slice(2)} market.`);
  if (fa.signedContractId) gate('ALREADY_SIGNED', 'This player has already signed.');
  if (fa.type !== 'UFA') gate('NOT_UFA', 'Restricted free agents sign through offer sheets.');
  if (p.retiredSeason !== null) gate('PLAYER_RETIRED', 'Retired players cannot sign.');
  if (offseasonSettings(save).qoHeld?.[w.year]?.includes(playerId)) gate('QO_PENDING', 'His restricted rights are still held by his prior team.');
  if (liveSessionManager.getActiveSession()) gate('LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
  const live = save.db.select().from(contract).where(and(eq(contract.playerId, playerId), isNull(contract.terminatedDate))).all().filter(c =>
    (!c.termEnd || c.termEnd >= w.ctx.date) && (
      liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all(), w.year).length ||
      readAcceptedCommitments(save, { contractId: c.id }).commitments.some(a => !a.terminated && a.schedule.some(y => y.season >= w.year))));
  if (live.length || save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, playerId)).get()) gate('ALREADY_SIGNED', 'This player is already under contract.');

  const yos = p.yos;
  const twoWay = input.mechanism === 'TWO_WAY_SLOT';
  const salaries = twoWay ? [w.nsf.lf.twoWaySalary] : scheduleFor(input.firstYearSalary, input.years, input.raisePct);
  const offer: FaOffer = { id: `fa-sign-${w.year}-${playerId}`, playerId, teamId: w.teamId, season: w.year, mechanism: input.mechanism, salaries,
    raisePct: input.raisePct, status: 'ACCEPTED', createdDate: w.ctx.date, decidedDate: w.ctx.date, explanation: null, contractId: null };
  const priced = datedSigningPlan(save, offerContract(save, offer), yos, w.nsf, w.ctx.date);
  const k = priced.contract;
  for (const b of priced.blockers) gate(b.code, b.detail);
  const st = teamState(save, w.teamId, w.year);
  const sp: SigningPlayer = { playerId, yos, birdRights: 'NONE', ...waivedSigningEvidence(save, playerId, w.year, w.ctx.date) };
  const v = checkDatedSigning(k, sp, st, w.nsf, averageSalary(save, w.year), w.ctx.date, twoWay ? priorTwoWaySeasons(save, playerId, w.teamId, w.year) : 0);
  for (const x of v.violations) gate(x.code, x.detail);
  const owner = checkOwnerSpendingConstraint(save, w.teamId, v.postSalary, w.year);
  if (!owner.allowed) gate('OWNER_SPENDING_LIMIT_EXCEEDED', owner.reason ?? 'The owner spending limit prevents this signing.');

  // The player's answer: same seeded ask, easing and prove-it rule as offseason offers, evaluated for today.
  const profile = playerProfiles(save, [playerId], w.ctx.date).get(playerId);
  let answer: { accepts: boolean; ask: number | null; detail: string | null } = { accepts: false, ask: null, detail: 'His market profile is unavailable.' };
  if (profile) {
    const model = buildMarketModel(save, w.year - 1);
    const min = minSalary(yos, w.nsf.lf);
    const { market, daysOpen } = publicAsk(save, w, profile, model);
    const ask = askingSalary(savedMetaColumns(save).saveSeed, w.year, profile, market, daysOpen, min, daysOpen >= 18 ? w.nsf.lf.ntMLE : undefined);
    const value = offerValue(priced.annualizedSalaries, profile.age);
    const maxYears = twoWay ? null : proveItMaxYears(priced.annualizedSalaries, market, daysOpen, w.nsf.lf.ntMLE);
    if (twoWay) answer = ask > min ? { accepts: false, ask, detail: `${profile.name} is holding out for a standard contract (about ${m$(ask)} a year) rather than a two-way deal.` } : { accepts: true, ask, detail: null };
    else if (value < ask) answer = { accepts: false, ask, detail: `${profile.name} is looking for about ${m$(ask)} a year; this offer is worth ${m$(value)} a year to him.` };
    else if (maxYears !== null && salaries.length > maxYears) answer = { accepts: false, ask, detail: `${profile.name} will sign for this little only on a ${maxYears}-year prove-it deal (at most ${Math.round(PROVE_IT.maxShare * 100)}% of his opening demand).` };
    else answer = { accepts: true, ask, detail: null };
  }
  if (!answer.accepts && answer.detail) gate('PLAYER_DECLINES', answer.detail);
  return { w, p, fa, offer, k, v, blockers, answer, input, salaries: k.years.map(y => y.baseSalary), pricing: priced.minimum };
}

export function previewFreeAgentSigning(save: SaveHandle, playerId: string, raw: unknown) {
  const { w, v, blockers, answer, salaries, offer, pricing } = plan(save, playerId, raw);
  return { submittable: blockers.length === 0, blockers, ask: answer.ask, terms: { mechanism: offer.mechanism, salaries }, pricing,
    finance: { before: v.preSalary, after: v.postSalary, delta: v.postSalary - v.preSalary, hardCapAfter: v.hardCapAfter,
      lines: { cap: w.nsf.lf.cap, tax: w.nsf.lf.tax, apron1: w.nsf.lf.apron1, apron2: w.nsf.lf.apron2 } } };
}

export function signFreeAgent(save: SaveHandle, playerId: string, raw: unknown) {
  try {
    return save.sqlite.transaction(() => {
      const { w, offer, k, v, blockers, p, fa } = plan(save, playerId, raw);
      if (blockers.length) throw new FreeAgentSigningError(422, blockers[0]!.code, blockers.map(b => b.detail).join(' '));
      if (!save.db.select().from(freeAgent).where(eq(freeAgent.id, fa.id)).get()) save.db.insert(freeAgent).values(fa).run();
      const contractId = commitSigning(save, w.nsf, offer, v, w.ctx.date, k);
      // The same player cannot be sold twice: close any upcoming-offseason listing too.
      save.db.update(freeAgent).set({ signedContractId: contractId }).where(and(eq(freeAgent.playerId, playerId), isNull(freeAgent.signedContractId))).run();
      clearSavedActiveLists(save, [w.teamId]);
      save.db.update(rotationPlan).set({ autoSubs: true, updatedAt: w.ctx.date }).where(and(eq(rotationPlan.teamId, w.teamId), isNull(rotationPlan.gameId))).run();
      const ledgerId = `sign-${contractId}`;
      save.db.insert(transactionLedger).values({ id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: w.ctx.date, date: w.ctx.date,
        season: w.year, phase: w.ctx.phase as typeof transactionLedger.$inferInsert.phase, type: 'SIGN', teamId: w.teamId, teamIds: [w.teamId], playerIds: [playerId], pickIds: [],
        salaryDelta: v.postSalary - v.preSalary, cashDelta: 0, contractId,
        notes: `Free-agent market signing (${offer.mechanism}); player accepted on the spot after meeting his ask.` }).run();
      void p;
      return { applied: true as const, contractId, playerId, teamId: w.teamId, date: w.ctx.date, mechanism: offer.mechanism, salaries: k.years.map(y => y.baseSalary), ledgerId };
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new FreeAgentSigningError(503, 'SAVE_BUSY', 'The save is busy; nothing changed.');
    throw error;
  }
}
