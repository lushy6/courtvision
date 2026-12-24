import { buildLeagueCalendar, hardCapLine, minSalary, rosterLimitsOn, teamSalary } from '@nba/cba';
import { noteExtensionMutationInTransaction } from '../contracts/extensionLifecycle.js';
import { assertExtensionTerminationSupported } from '../contracts/extensionTermination.js';
import { addDays, diffDays } from '@nba/core';
import { capHold, contract, contractYear, deadMoney, freeAgent, inboxMessage, rosterSlot, saveMeta, team, transactionLedger, type CalendarPhase, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { SaveReader } from '../save/readModel.js';
import { readAcceptedCommitments, ExtensionCommitmentError } from '../save/extensionCommitments.js';
import { rosterCounts } from './cpuFreeAgency.js';
import { nextSeasonFinancials } from './financials.js';
import { commitSigning, teamSigningState, validateOffer, type FaOffer } from './freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, offerValue, playerProfiles, type MarketModel, type PlayerProfile } from './market.js';
import { lapsePendingOfferSheets, type LapsedOfferSheet } from './offerSheets.js';
import { respondToQualifyingOffers } from './qoAcceptance.js';
import { qualifyingOfferConventionDate } from './qoDeadline.js';
import { offseasonContext, seasonLabel, type OffseasonContext } from './options.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings, type OffseasonEvent } from './store.js';
import { evaluateRetirements } from '../retirement/service.js';
import { deductAnnualFacilityUpkeep } from '../franchise/facilityService.js';
import { clearSavedActiveLists } from '../season/activeLists.js';
import { generateReplacementFreeAgents, REPLACEMENT_FA_CONVENTION } from './replacementFreeAgents.js';
import { readNamespace, writeNamespace } from '../save/namespaceStore.js';
import { savedMetaColumns } from '../save/settingsMemo.js';

/**
 * Pre-rollover transition (user rulings 2026-11-07, "secondary-sourced, user-approved", cited by the
 * user as CBA Art. XXIX §12, citation unverified). Runs only on the last offseason day, inside the
 * same IMMEDIATE transaction as the rollover (or the rolled-back readiness preview), so readiness
 * always describes the post-transition state:
 *
 *  0. Evaluate retirement against the ending-season evidence before counting next-season rosters.
 *  1. CPU roster trim: every CPU team above the regular-season standard maximum (15) waives its
 *     lowest-retention standard contracts until it is at 15. This season's first-round rookie-scale
 *     signings are never cut. Guaranteed money left on a cut deal becomes dead money. Never the user.
 *  2. Pending offers lapse: an FA offer still PENDING for next season can no longer be answered
 *     (the next day is training camp), so it becomes LAPSED. FA offers reserve no cap room; the
 *     lapse frees the team's pending-slot count in the CPU roster fill.
 *  3. Pending offer sheets lapse (`lapsePendingOfferSheets`), releasing their room reservations.
 *  4. CPU minimum fill to 14 standard contracts (`cpuMinimumFill`), including owner checks. Never the user.
 *  5. Charge committed annual facility upkeep with durable team/season expense receipts.
 */

export type TrimTier = 1 | 2 | 3;
export const TRIM_TIER_LABEL: Record<TrimTier, string> = {
  1: 'non-guaranteed or partially guaranteed contract',
  2: 'one-year or expiring minimum contract',
  3: 'lowest OVR plus potential',
};

export interface TrimCandidate {
  teamId: string;
  playerId: string;
  contractId: string;
  tier: TrimTier;
  /** Public overall (media board for players with prospect provenance), 0 when unknown. */
  ovr: number;
  /** Public potential, or the public overall when no potential is public. */
  potential: number;
  /** Guaranteed money still owed from next season on: the dead money a cut books. */
  guaranteedRemaining: number;
}

export interface TrimCut extends TrimCandidate { deadMoney: { season: number; amount: number; stretched?: boolean }[] }

/**
 * A caller-computed waive (work-queue Item 8, the user waive action). `fromSeason` is the cap year
 * of the waive date: contract years from it on leave the books. `deadMoney` replaces the
 * pre-season `owedOnWaive` schedule (an in-season proration or a stretch from `@nba/cba`).
 * Without a plan, `waiveBeforeSeason` behaves exactly as the pre-rollover trim always has.
 */
export interface WaivePlan {
  fromSeason: number;
  deadMoney: { season: number; amount: number; stretched: boolean }[];
}

export interface RolloverActions {
  retirements: ReturnType<typeof evaluateRetirements>;
  facilityUpkeep: { teamId: string; amount: number }[];
  cuts: TrimCut[];
  lapsedOffers: { offerId: string; teamId: string; playerId: string; mechanism: string; user: boolean }[];
  /** CPU teams still above the maximum after every waivable contract was considered (fallback territory). */
  overLimitAfterTrim: { teamId: string; standard: number; reason?: string }[];
  /** Offer sheets still pending that lapsed (user ruling 2026-11-07), with any reservation released. */
  lapsedOfferSheets: LapsedOfferSheet[];
  /** One-year minimum signings by the CPU safety net to reach 14 standard contracts. */
  fills: RolloverFill[];
  /** CPU teams the safety net could not bring to 14 (FA pool exhausted); readiness keeps a blocker. */
  shortAfterFill: { teamId: string; standard: number; reason: string }[];
}

const money = (n: number) => `$${(n / 1e6).toFixed(2)}M`;

/** The last offseason day: the only day the rollover can run, and so the only day this transition applies. */
export function isRolloverDay(ctx: OffseasonContext): boolean {
  return ctx.seasonComplete && ctx.date === addDays(buildLeagueCalendar(ctx.nextSeason).keyDates.trainingCampOpen, -1);
}

export function seasonStandardMax(nextSeason: number): number {
  const cal = buildLeagueCalendar(nextSeason);
  return rosterLimitsOn(cal, cal.keyDates.regularSeasonStart).standardMax;
}

/**
 * Whether a contract is protected from the trim: a rookie-scale deal for this offseason's draft.
 * Rookie-scale contracts are signed only for first-round rights (second-round rights stay unsigned).
 */
export function isProtectedRookie(c: { type: string; startSeason: number }, nextSeason: number): boolean {
  return c.type === 'ROOKIE_SCALE' && c.startSeason === nextSeason;
}

type YearRow = typeof contractYear.$inferSelect;

/**
 * Money a team still owes on one contract year if it waives the player before the season.
 * An exercised option year is treated as guaranteed; an undecided team option year is not (the team
 * would simply decline it). Other years use their stored guarantee.
 */
export function owedOnWaive(y: YearRow): number {
  if (y.optionExercised === true) return y.baseSalary;
  if (y.optionExercised === null && (y.optionType === 'TEAM' || y.optionType === 'ROOKIE_TEAM_OPTION')) return 0;
  return Math.min(y.baseSalary, y.guaranteeAmount);
}

/** Live years of a contract from `from` on, stopping at a declined option. */
export function liveYearsFrom(years: YearRow[], from: number): YearRow[] {
  const out: YearRow[] = [];
  for (const y of [...years].sort((a, b) => a.season - b.season)) {
    if (y.season < from) continue;
    if (y.optionExercised === false) break;
    out.push(y);
  }
  return out;
}

/** Every live next-season standard contract of a team, ranked for the trim (first = cut first). Read-only. */
export function rankTrimCandidates(save: SaveHandle, teamId: string, nextSeason: number): { standard: number; protectedCount: number; ranked: TrimCandidate[]; skippedAccepted: string[] } {
  const ended = declinedContractsBy(save, nextSeason);
  const rows = save.db.select({ c: contract, y: contractYear }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(and(eq(contract.teamId, teamId), isNull(contract.terminatedDate))).all();
  const byContract = new Map<string, { c: typeof contract.$inferSelect; years: YearRow[] }>();
  for (const { c, y } of rows) {
    if (ended.has(c.id)) continue;
    (byContract.get(c.id) ?? byContract.set(c.id, { c, years: [] }).get(c.id)!).years.push(y);
  }
  const live = [...byContract.values()].filter(({ c, years }) => c.type !== 'TWO_WAY' && years.some(y => y.season === nextSeason));
  const accepted = readAcceptedCommitments(save, { teamId });
  if (accepted.blockers.length) throw new ExtensionCommitmentError(accepted.blockers);
  // Unsupported accepted guarantee termination belongs to I2. Never let this count repair waive it.
  const protectedPlayers = new Set(accepted.commitments.filter(c => !c.terminated && c.schedule.some(y => y.season >= nextSeason)).map(c => c.playerId));
  const identities = new Map<string, number>();
  for (const { c } of live) identities.set(c.playerId, (identities.get(c.playerId) ?? 0) + 1);
  const open = live.filter(({ c }) => !isProtectedRookie(c, nextSeason) && !protectedPlayers.has(c.playerId) && identities.get(c.playerId) === 1);
  const ratings = new SaveReader(save).publicRatings(open.map(({ c }) => c.playerId));
  const ranked = open.map(({ c, years }): TrimCandidate => {
    const remaining = liveYearsFrom(years, nextSeason);
    const first = remaining[0]!;
    const guaranteedRemaining = remaining.reduce((a, y) => a + owedOnWaive(y), 0);
    const minimum = c.type === 'MINIMUM' || c.mechanism === 'MINIMUM';
    const tier: TrimTier = owedOnWaive(first) < first.baseSalary ? 1 : minimum && remaining.length === 1 ? 2 : 3;
    const r = ratings.get(c.playerId);
    const ovr = r?.overall ?? 0;
    return { teamId, playerId: c.playerId, contractId: c.id, tier, ovr, potential: r?.potential ?? ovr, guaranteedRemaining };
  }).sort(compareCandidates);
  const occupied = new Set(live.map(({ c }) => c.playerId));
  for (const c of accepted.commitments) if (!c.terminated && c.schedule.some(y => y.season === nextSeason)) occupied.add(c.playerId);
  const standard = occupied.size;
  return { standard, protectedCount: standard - open.length, ranked, skippedAccepted: [...protectedPlayers].sort() };
}

/**
 * Lowest retention first. Tier 1 and 2: lowest OVR; tier 3: lowest OVR plus potential. Ties: the
 * smallest guaranteed money remaining (the dead-cap penalty), then player id, then contract id.
 */
export function compareCandidates(a: TrimCandidate, b: TrimCandidate): number {
  const key = (c: TrimCandidate) => (c.tier === 3 ? c.ovr + c.potential : c.ovr);
  return a.tier - b.tier || key(a) - key(b) || a.guaranteedRemaining - b.guaranteedRemaining
    || a.playerId.localeCompare(b.playerId) || a.contractId.localeCompare(b.contractId);
}

/**
 * Waive one contract before the season: dead money for every guaranteed season left, the contract
 * terminated (its years stay as history), the roster slot removed and the player an unrestricted
 * free agent without Bird rights. There is no waiver-claim system yet, so the player clears
 * unclaimed. Call inside a transaction.
 */
export function waiveBeforeSeason(save: SaveHandle, ctx: OffseasonContext, cand: TrimCandidate, reason: string, plan?: WaivePlan): TrimCut {
  const { season: s, nextSeason: next, date } = ctx;
  assertExtensionTerminationSupported(save, cand.contractId, date, cand.playerId);
  noteExtensionMutationInTransaction(save, { date, kind: 'WAIVE', sourceId: cand.contractId, contractIds: [cand.contractId], playerIds: [cand.playerId] });
  clearSavedActiveLists(save, [cand.teamId]);
  const from = plan?.fromSeason ?? next;
  const years = liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, cand.contractId)).all(), from);
  const dead: TrimCut['deadMoney'] = plan
    ? plan.deadMoney.filter(d => d.amount > 0).map(d => ({ ...d }))
    : years.map(y => ({ season: y.season, amount: owedOnWaive(y) })).filter(d => d.amount > 0);
  for (const d of dead) {
    save.db.insert(deadMoney).values({ id: `dm-waive-${cand.contractId}-${d.season}`, teamId: cand.teamId, playerId: cand.playerId, contractId: cand.contractId,
      season: d.season, amount: d.amount, isStretched: d.stretched ?? false, source: 'WAIVE', setOffApplied: 0 }).run();
  }
  const ended = save.db.update(contract).set({ terminatedDate: date }).where(and(eq(contract.id, cand.contractId), isNull(contract.terminatedDate))).run().changes;
  if (ended !== 1) throw new Error(`waive: contract ${cand.contractId} is not live`);
  save.db.delete(rosterSlot).where(and(eq(rosterSlot.playerId, cand.playerId), eq(rosterSlot.teamId, cand.teamId))).run();

  const fa = save.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, cand.playerId), eq(freeAgent.season, next))).get();
  if (fa) {
    // An earlier hold for this player is hidden only by the signed contract on this row: give it up
    // explicitly so reopening the row cannot put it back on anyone's books.
    if (fa.capHoldId) save.db.update(capHold).set({ renounced: true, renounceDate: date }).where(and(eq(capHold.id, fa.capHoldId), eq(capHold.renounced, false))).run();
    save.db.update(freeAgent).set({ type: 'UFA', priorTeamId: cand.teamId, birdLevel: 'NONE', capHoldId: null, signedContractId: null }).where(eq(freeAgent.id, fa.id)).run();
  } else {
    save.db.insert(freeAgent).values({ id: `fa-${next}-${cand.playerId}`, playerId: cand.playerId, season: next, type: 'UFA', priorTeamId: cand.teamId, birdLevel: 'NONE', capHoldId: null }).run();
  }

  const nextYear = years.find(y => y.season === from);
  const deadNext = dead.find(d => d.season === from)?.amount ?? 0;
  const total = dead.reduce((a, d) => a + d.amount, 0);
  save.db.insert(transactionLedger).values({
    id: `waive-${cand.contractId}`, transactionId: `waive-${cand.contractId}`, seq: 0, timestamp: date, date, season: s, phase: ctx.phase as CalendarPhase,
    type: 'WAIVE', teamId: cand.teamId, teamIds: [cand.teamId], playerIds: [cand.playerId], pickIds: [],
    salaryDelta: deadNext - (nextYear?.capHit ?? 0), cashDelta: 0, exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: cand.contractId,
    notes: `${reason} · dead money ${money(total)}${dead.length ? ` (${dead.map(d => `${seasonLabel(d.season)} ${money(d.amount)}${d.stretched ? ' stretched' : ''}`).join(', ')})` : ''} · cleared waivers unclaimed (no claim system yet)` + waiverSalaryNote(save, cand.contractId, date),
  }).run();
  recordEvents(save, [{ id: `${s}:WAIVE:${cand.playerId}`, season: s, date, kind: 'WAIVE', entityId: cand.playerId,
    summary: `${cand.teamId} waived ${cand.playerId} (${cand.contractId}): ${reason}. Dead money ${money(total)}; unrestricted free agent.` }]);
  return { ...cand, deadMoney: dead };
}

/** The CPU pre-rollover cut pass (deterministic: teams by id, candidates by `compareCandidates`). Call inside a transaction. */
export function cpuRosterTrim(save: SaveHandle, ctx: OffseasonContext): Pick<RolloverActions, 'cuts' | 'overLimitAfterTrim'> {
  const max = seasonStandardMax(ctx.nextSeason);
  const cuts: TrimCut[] = [];
  const overLimitAfterTrim: RolloverActions['overLimitAfterTrim'] = [];
  for (const { id: teamId } of save.db.select({ id: team.id }).from(team).all().sort((a, b) => a.id.localeCompare(b.id))) {
    if (teamId === ctx.userTeamId) continue;
    const { standard, ranked, skippedAccepted } = rankTrimCandidates(save, teamId, ctx.nextSeason);
    if (standard <= max) continue;
    const mine = ranked.slice(0, standard - max).map(c => waiveBeforeSeason(save, ctx, c,
      `pre-rollover roster trim to ${max} standard contracts (tier ${c.tier}: ${TRIM_TIER_LABEL[c.tier]})`));
    cuts.push(...mine);
    const left = standard - mine.length;
    const reason = skippedAccepted.length ? `Cannot waive accepted extension obligations for ${skippedAccepted.join(', ')} until their guaranteed termination is supported.` : undefined;
    if (left > max) overLimitAfterTrim.push({ teamId, standard: left, ...(reason ? { reason } : {}) });
    const dead = mine.reduce((a, c) => a + c.deadMoney.reduce((x, d) => x + d.amount, 0), 0);
    recordEvents(save, [{ id: `${ctx.season}:ROSTER_TRIM:${teamId}`, season: ctx.season, date: ctx.date, kind: 'ROSTER_TRIM', entityId: teamId,
      summary: `${teamId} trimmed from ${standard} to ${left} standard contracts before ${seasonLabel(ctx.nextSeason)} (${mine.length} waived, ${money(dead)} dead money).`
        + (reason ? ` Skipped: ${reason}` : '')
        + (left > max ? ` Still above ${max}: remaining player places are protected or have inconsistent contract identities.` : '') }]);
  }
  return { cuts, overLimitAfterTrim };
}

/** Every next-season FA offer still pending lapses (players cannot answer after the last offseason day). Call inside a transaction. */
export function lapsePendingOffers(save: SaveHandle, ctx: OffseasonContext): RolloverActions['lapsedOffers'] {
  const pending = Object.values(offseasonSettings(save).offers ?? {}).filter(o => o.season === ctx.nextSeason && o.status === 'PENDING')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!pending.length) return [];
  const explanation = `Lapsed unanswered: ${seasonLabel(ctx.nextSeason)} training camp opened before the player responded.`;
  const updates: Record<string, FaOffer> = Object.fromEntries(pending.map(o => [o.id, { ...o, status: 'LAPSED', decidedDate: ctx.date, explanation }]));
  writeOffseasonSettings(save, off => ({ ...off, offers: { ...off.offers, ...updates } }));
  const events: OffseasonEvent[] = pending.map(o => ({ id: `${ctx.season}:OFFER_LAPSED:${o.id}`, season: ctx.season, date: ctx.date, kind: 'OFFER_LAPSED', entityId: o.playerId,
    summary: `${o.teamId}'s ${o.mechanism} offer to ${o.playerId} (${o.id}, made ${o.createdDate}) lapsed unanswered at rollover.` }));
  recordEvents(save, events);
  for (const o of pending.filter(o => o.teamId === ctx.userTeamId)) {
    save.db.insert(inboxMessage).values({ id: `offer-lapsed-${o.id}`, date: ctx.date, category: 'AGENT', from: 'League office',
      subject: `Offer to ${o.playerId} lapsed`, body: explanation, actions: [], read: false, resolved: false }).run();
  }
  return pending.map(o => ({ offerId: o.id, teamId: o.teamId, playerId: o.playerId, mechanism: o.mechanism, user: o.teamId === ctx.userTeamId }));
}

/**
 * Two-way contracts a team could release to open a two-way slot (user ruling 2026-11-07,
 * acceptance-time guard for two-way QOs): live next-season TWO_WAY contracts whose next-season year
 * is not fully guaranteed, lowest public OVR first, then the smaller dead money, then player id.
 * A fully guaranteed two-way deal (such as an accepted two-way QO) is never a candidate. Read-only.
 */
export function rankTwoWayRelease(save: SaveHandle, teamId: string, nextSeason: number): TrimCandidate[] {
  const ended = declinedContractsBy(save, nextSeason);
  const live = save.db.select().from(contract).where(and(eq(contract.teamId, teamId), eq(contract.type, 'TWO_WAY'), isNull(contract.terminatedDate))).all()
    .filter(c => !ended.has(c.id))
    .map(c => ({ c, years: liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all(), nextSeason) }))
    .filter(({ years }) => years[0]?.season === nextSeason && owedOnWaive(years[0]) < years[0].baseSalary);
  const ratings = new SaveReader(save).publicRatings(live.map(({ c }) => c.playerId));
  return live.map(({ c, years }): TrimCandidate => {
    const ovr = ratings.get(c.playerId)?.overall ?? 0;
    return { teamId, playerId: c.playerId, contractId: c.id, tier: 1, ovr, potential: ratings.get(c.playerId)?.potential ?? ovr,
      guaranteedRemaining: years.reduce((a, y) => a + owedOnWaive(y), 0) };
  }).sort((a, b) => a.ovr - b.ovr || a.guaranteedRemaining - b.guaranteedRemaining || a.playerId.localeCompare(b.playerId) || a.contractId.localeCompare(b.contractId));
}

/** The minimum standard roster the safety net fills CPU teams to (user ruling 2026-11-07). */
export const ROLLOVER_FILL_TARGET = 14;

export interface RolloverFill {
  teamId: string;
  playerId: string;
  contractId: string;
  salary: number;
  /** Public overall used for the ranking (0 when unknown). */
  ovr: number;
  /** WILLING: his ask was already the minimum. RELAXED: an unsigned UFA who relaxed his ask on the final day. */
  /** REPLACEMENT: a generated replacement-level free agent (ruling 2026-11-14 (b), GAME_CONVENTION). */
  basis: 'WILLING' | 'RELAXED' | 'REPLACEMENT';
}

/**
 * Pre-rollover safety net (user ruling 2026-11-07, recorded convention; the user cites the Minimum
 * Player Salary Exception, Art. VII §6(h), unverified). After the trim and the lapses, every CPU team
 * below `ROLLOVER_FILL_TARGET` standard contracts signs one-year minimum contracts until it has
 * exactly 14. Candidates are the unsigned next-season free agents whose rights are not held:
 *  1. WILLING first: players whose seeded ask (the ordinary acceptance model) is already the minimum;
 *  2. then RELAXED: the remaining unrestricted free agents, who on the final offseason day accept the
 *     one-year minimum rather than go unsigned.
 * Within each group the highest public OVR goes first (ties: player id). Teams take turns in id
 * order, one signing per turn, so no team takes the whole pool before another's first pick. Every
 * signing passes `checkSigning` (minimum exception: allowed over the cap and aprons; hard caps and
 * roster limits still apply) and is recorded as an ACCEPTED offer, a contract and an event.
 * A team the pool cannot fill is reported in `shortAfterFill`; readiness keeps its blocker.
 * Never applied to the user team. Call inside the rollover transaction or its preview.
 */
export function cpuMinimumFill(save: SaveHandle, ctx: OffseasonContext, market?: MarketModel): Pick<RolloverActions, 'fills' | 'shortAfterFill'> {
  const { season: s, nextSeason: next, date } = ctx;
  const counts = rosterCounts(save, next);
  const short = save.db.select({ id: team.id }).from(team).all().map(t => t.id).sort()
    .filter(id => id !== ctx.userTeamId && (counts.get(id)?.standard ?? 0) < ROLLOVER_FILL_TARGET);
  if (!short.length) return { fills: [], shortAfterFill: [] };
  const nsf = nextSeasonFinancials(save, next);
  if (!nsf) return { fills: [], shortAfterFill: short.map(teamId => ({ teamId, standard: counts.get(teamId)?.standard ?? 0, reason: `No ${seasonLabel(next)} financial figures to sign minimum contracts against.` })) };
  const lf = nsf.lf;
  const held = new Set(offseasonSettings(save).qoHeld?.[next] ?? []);
  const fas = save.db.select().from(freeAgent).where(and(eq(freeAgent.season, next), isNull(freeAgent.signedContractId))).all().filter(f => !held.has(f.playerId));
  const profiles = playerProfiles(save, fas.map(f => f.playerId), date);
  const ratings = new SaveReader(save).publicRatings(fas.map(f => f.playerId));
  const model = market ?? buildMarketModel(save, s);
  const seed = savedMetaColumns(save).saveSeed;
  const daysOpen = diffDays(buildLeagueCalendar(next).keyDates.moratoriumEnd, date);
  type Cand = { playerId: string; ovr: number; basis: RolloverFill['basis']; min: number; p: PlayerProfile };
  const cands: Cand[] = [];
  for (const f of fas) {
    const p = profiles.get(f.playerId);
    if (!p || !Number.isInteger(p.nextYos)) continue;
    const min = minSalary(p.nextYos, lf);
    const ask = askingSalary(seed, next, p, marketSalary(model, p, lf), daysOpen, min);
    const willing = offerValue([min], p.age) >= ask;
    if (!willing && f.type !== 'UFA') continue;
    cands.push({ playerId: f.playerId, ovr: ratings.get(f.playerId)?.overall ?? 0, basis: willing ? 'WILLING' : 'RELAXED', min, p });
  }
  cands.sort((a, b) => Number(a.basis === 'RELAXED') - Number(b.basis === 'RELAXED') || b.ovr - a.ovr || a.playerId.localeCompare(b.playerId));

  const fills: RolloverFill[] = [];
  const failures = new Map<string, string[]>();
  // Persisted diagnostic receipt (survives rollover clearing offseason events): every refusal, bounded per team.
  const refusals: Record<string, { playerId: string; basis: string; min: number; codes: string; postSalary: number | null }[]> = {};
  const refuse = (teamId: string, c: { playerId: string; basis: string; min: number }, codes: string, postSalary: number | null) => {
    const list = refusals[teamId] ??= [];
    if (list.length < 25) list.push({ playerId: c.playerId, basis: c.basis, min: c.min, codes, postSalary });
  };
  const taken = new Set<string>();
  const need = new Map(short.map(id => [id, ROLLOVER_FILL_TARGET - (counts.get(id)?.standard ?? 0)]));
  const done = new Set<string>();
  const offers: Record<string, FaOffer> = {};
  const events: OffseasonEvent[] = [];
  const runFill = () => { while (short.some(id => !done.has(id))) {
    for (const teamId of short) {
      if (done.has(teamId)) continue;
      if (need.get(teamId)! <= 0) { done.add(teamId); continue; }
      const st = teamSigningState(save, teamId, s);
      let signed = false;
      // Hard-cap reservation (A3 soak fix, 2026-11-11): under a hard cap, a signing must leave room
      // for the team's other open spots at the cheapest minimum still available, and a team short
      // on room takes the cheapest (lowest-service) minimums first.
      const capLine = hardCapLine(st.hardCap, lf);
      const open = cands.filter(c => !taken.has(c.playerId));
      const tight = Number.isFinite(capLine)
        && capLine - teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false }) < need.get(teamId)! * minSalary(10, lf);
      const order = tight ? [...open].sort((a, b) => a.min - b.min) : open;
      for (const c of order) {
        if (taken.has(c.playerId)) continue;
        const o: FaOffer = { id: `rollover-fill-${next}-${teamId}-${c.playerId}`, season: next, playerId: c.playerId, teamId, mechanism: 'MINIMUM', salaries: [c.min],
          raisePct: 0, status: 'ACCEPTED', createdDate: date, decidedDate: date, explanation: null, contractId: null };
        const v = validateOffer(save, ctx, nsf, o, date, { rosterFloorFill: true });
        if (!v.legal) {
          const list = failures.get(teamId) ?? failures.set(teamId, []).get(teamId)!;
          if (list.length < 3) list.push(`${c.playerId}: ${v.violations.map(x => x.code).join(', ')}`);
          refuse(teamId, c, v.violations.map(x => x.code).join(','), v.postSalary);
          continue;
        }
        const others = open.filter(x => x.playerId !== c.playerId).map(x => x.min);
        const reserve = (need.get(teamId)! - 1) * (others.length ? Math.min(...others) : 0);
        // The reserve fills the open spots, so it replaces (not adds to) the incomplete-roster charges in postSalary.
        // Legality itself is still validateOffer's (v.legal above); this is only the planning check.
        const booked = teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false }) + c.min;
        if (need.get(teamId)! > 1 && booked + reserve > hardCapLine(v.hardCapAfter, lf)) {
          const list = failures.get(teamId) ?? failures.set(teamId, []).get(teamId)!;
          if (list.length < 3) list.push(`${c.playerId}: HARD_CAP_RESERVE (would leave no room under the hard cap for the other open spots)`);
          refuse(teamId, c, 'HARD_CAP_RESERVE', v.postSalary);
          continue;
        }
        const contractId = commitSigning(save, nsf, o, v, date);
        const how = c.basis === 'WILLING' ? 'his ask was already the minimum' : c.basis === 'REPLACEMENT' ? `a generated replacement-level free agent (${REPLACEMENT_FA_CONVENTION}); the pool could not fill every team`
          : 'an unsigned unrestricted free agent, he relaxed his ask on the final offseason day rather than go unsigned';
        offers[o.id] = { ...o, contractId, explanation: `Pre-rollover minimum-roster safety net (user ruling 2026-11-07): one-year minimum ${money(c.min)}; ${how}.` };
        events.push({ id: `${s}:ROLLOVER_FILL:${c.playerId}`, season: s, date, kind: 'ROLLOVER_MIN_FILL', entityId: c.playerId,
          summary: `${teamId} signed ${c.p.name} (${c.playerId}, public OVR ${c.ovr}) to a one-year minimum ${money(c.min)} (${contractId}) to reach ${ROLLOVER_FILL_TARGET} standard contracts before ${seasonLabel(next)}; ${how} (pre-rollover safety net, user ruling 2026-11-07).` });
        fills.push({ teamId, playerId: c.playerId, contractId, salary: c.min, ovr: c.ovr, basis: c.basis });
        taken.add(c.playerId);
        need.set(teamId, need.get(teamId)! - 1);
        signed = true;
        break;
      }
      if (!signed) done.add(teamId);
    }
  } };
  runFill();
  // Ruling 2026-11-14 (b): the pool ran out (or every remaining player was refused); generate exactly the shortfall.
  const remaining = short.reduce((a, id) => a + Math.max(0, need.get(id)!), 0);
  if (remaining > 0) {
    const ids = generateReplacementFreeAgents(save, next, date, remaining, seed);
    const prof = playerProfiles(save, ids, date);
    const pub = new SaveReader(save).publicRatings(ids);
    for (const id of ids) { const p = prof.get(id)!; cands.push({ playerId: id, ovr: pub.get(id)?.overall ?? 0, basis: 'REPLACEMENT', min: minSalary(p.nextYos, lf), p }); }
    for (const id of short) if (need.get(id)! > 0) done.delete(id);
    runFill();
  }
  if (Object.keys(offers).length) writeOffseasonSettings(save, off => ({ ...off, offers: { ...off.offers, ...offers } }));
  const shortAfterFill: RolloverActions['shortAfterFill'] = [];
  for (const teamId of short) {
    const added = fills.filter(f => f.teamId === teamId).length;
    const standard = (counts.get(teamId)?.standard ?? 0) + added;
    if (standard < ROLLOVER_FILL_TARGET) {
      const why = failures.get(teamId)?.length ? ` Signings refused: ${failures.get(teamId)!.join('; ')}.` : '';
      shortAfterFill.push({ teamId, standard, reason: `The free-agent pool is exhausted: no unsigned, unheld free agent can still be signed to a one-year minimum by ${teamId}.${why}` });
    }
    if (added) events.push({ id: `${s}:ROLLOVER_FILL_TEAM:${teamId}`, season: s, date, kind: 'ROLLOVER_MIN_FILL_TEAM', entityId: teamId,
      summary: `${teamId} filled from ${standard - added} to ${standard} standard contracts with ${added} one-year minimum signing(s) before ${seasonLabel(next)} (pre-rollover safety net).`
        + (standard < ROLLOVER_FILL_TARGET ? ' Still short: the free-agent pool is exhausted.' : '') });
  }
  recordEvents(save, events);
  const prior = readNamespace(save, 'rolloverFill') as { version?: number; seasons?: Record<string, unknown> } | undefined;
  writeNamespace(save, 'rolloverFill', { version: 1, seasons: { ...(prior?.version === 1 ? prior.seasons : {}), [next]: { date,
    teams: short.map(teamId => { const st = teamSigningState(save, teamId, s); return { teamId, before: counts.get(teamId)?.standard ?? 0, filled: fills.filter(f => f.teamId === teamId).length,
      hardCap: st.hardCap, line: hardCapLine(st.hardCap, lf), salary: teamSalary({ ...st.books, capHolds: [] }, next, lf, { offseason: false }), refusals: refusals[teamId] ?? [] }; }),
    shortAfterFill, poolSize: cands.length } } });
  return { fills, shortAfterFill };
}

/**
 * The rollover transition. A no-op on any other day than the last offseason day. Call inside the
 * rollover transaction or the always-rolled-back readiness preview, never on its own.
 * Order: retirement, CPU trim to 15, pending offers/sheets lapse, CPU minimum fill to 14, facility upkeep.
 * The fill follows retirement and lapsed commitments so it counts the final roster.
 */
export function prepareRollover(save: SaveHandle, ctx: OffseasonContext = offseasonContext(save)): RolloverActions | null {
  if (!isRolloverDay(ctx) || offseasonSettings(save).rollovers?.[ctx.season]) return null;
  // The activation/readiness gate reports these exact canonical blockers. Do not fill/trim against
  // unknown occupied places, or turn a corrupted obligation into a thrown preview error first.
  if (readAcceptedCommitments(save).blockers.length) return null;
  const meta = save.db.select().from(saveMeta).get()!;
  const retirements = evaluateRetirements(save, ctx.season, buildLeagueCalendar(ctx.nextSeason).keyDates.trainingCampOpen, meta.saveSeed);
  const trim = cpuRosterTrim(save, ctx);
  const lapsedOffers = lapsePendingOffers(save, ctx);
  const lapsedOfferSheets = lapsePendingOfferSheets(save, ctx);
  // Resolve the convention after sheets lapse. Also handles a restored HELD response from the
  // former October-only rule when this year's final offseason boundary is earlier.
  if (ctx.date >= qualifyingOfferConventionDate(ctx.nextSeason) && ctx.date <= `${ctx.nextSeason}-10-01`) respondToQualifyingOffers(save);
  const fill = cpuMinimumFill(save, ctx);
  const facilityUpkeep = save.db.select().from(team).all().sort((a, b) => a.id.localeCompare(b.id)).map(t => ({ teamId: t.id,
    amount: deductAnnualFacilityUpkeep(save, t.id, ctx.season, buildLeagueCalendar(ctx.nextSeason).keyDates.trainingCampOpen) }));
  return { retirements, facilityUpkeep, ...trim, lapsedOffers, lapsedOfferSheets, ...fill };
}
import { waiverSalaryNote } from '../roster/waivedEvidence.js';
