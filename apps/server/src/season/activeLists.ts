import { createHash } from 'node:crypto';
import {
  ACTIVE_LIST_MIN,
  buildLeagueCalendar,
  postseasonWaiverEligibility,
  resolveOfficialActiveList,
  twoWayAllowance,
  type ActiveListBlocker,
  type ActiveListCandidate,
  type ActiveListContext,
  type ActiveListPlan,
  type LeagueCalendar,
  type OfficialPurpose,
  type TwoWayUsage,
} from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import type { GameResult } from '@nba/engine';
import {
  activeListChoice,
  contract,
  contractYear,
  game,
  gameClock,
  gameRosterCommit,
  gameRosterMember,
  player,
  playerTwoWaySeasonUsage,
  rosterSlot,
  saveMeta,
  teamActiveListDay,
  teamTwoWaySeasonUsage,
  transactionLedger,
  twoWayConversion,
  twoWayUsageCoverage,
  type SaveHandle,
} from '@nba/schema';
import { and, asc, desc, eq, isNull, lt, or, sql, sum } from 'drizzle-orm';
import { gLeagueAssignments } from '../development/programs.js';
import { loadRotation } from '../save/gamePlan.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { SaveReader } from '../save/readModel.js';

/**
 * Server side of Task 4A: loads facts for the pure `@nba/cba` active-list rules, resolves both official
 * lists inside the existing day/game writer transaction, and writes immutable receipts and charges.
 * Nothing here reads a wall clock; dates are the simulation clock.
 */

export const USAGE_PROVENANCE = 'SIMULATED_FROM_OPENING';

export class ActiveListBlockedError extends Error {
  readonly code = 'ACTIVE_LIST_BLOCKED' as const;
  readonly statusCode = 422 as const;
  constructor(readonly gameId: string, readonly teamId: string, readonly blockers: readonly ActiveListBlocker[]) {
    super(`Game ${gameId}: ${teamId} cannot field an official Active List (${blockers.map((b) => `${b.code}: ${b.detail}`).join('; ')}). Nothing was played.`);
    this.name = 'ActiveListBlockedError';
  }
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Official purpose of a stored game, or null for games outside the official list rules (preseason). */
export function officialPurpose(seasonType: string): OfficialPurpose | null {
  if (seasonType === 'REGULAR_SEASON' || seasonType === 'CUP_FINAL') return 'REGULAR_SEASON';
  if (seasonType === 'PLAY_IN') return 'PLAY_IN';
  if (seasonType === 'PLAYOFFS') return 'PLAYOFFS';
  return null;
}

/** Same health reading as the snapshot builder: listed but unavailable players never enter the engine. */
export const isHealthyStatus = (injuryStatus: string) => !/^(out|inactive|suspended|injured|doubtful)\b/i.test(injuryStatus);

/** Coverage boundary: this save simulates `season` from its opener, so its own receipts are complete evidence. */
export function recordUsageCoverage(save: SaveHandle, season: number, recordedOn: IsoDate): void {
  if (save.db.select().from(twoWayUsageCoverage).where(eq(twoWayUsageCoverage.season, season)).get()) return;
  const start = buildLeagueCalendar(season).keyDates.regularSeasonStart;
  save.db.insert(twoWayUsageCoverage).values({ season, source: 'SIMULATED_FROM_OPENING', coverageStart: start, recordedOn }).run();
}

export const CONVENTION_PROVENANCE = 'GAME_CONVENTION';

/**
 * Ruling 4A5: a save without a coverage row (created before 4A, or migrated) seeds two-way usage by
 * convention: 0 used from the first processed day (never before the opener), allowance prorated from it.
 */
function conventionStart(save: SaveHandle, season: number, from: IsoDate): IsoDate {
  const opener = buildLeagueCalendar(season).keyDates.regularSeasonStart;
  return (from > opener ? from : opener) as IsoDate;
}

/** Persist the GAME_CONVENTION boundary on the first processed day of a save that has none. Writer transaction only. */
export function recordConventionCoverage(save: SaveHandle, season: number, date: IsoDate): void {
  if (save.db.select().from(twoWayUsageCoverage).where(eq(twoWayUsageCoverage.season, season)).get()) return;
  // Only a season whose schedule already exists (created before 4A); a schedule created in-save records
  // SIMULATED_FROM_OPENING itself, and an offseason day must never pre-empt that.
  if (!save.db.select({ id: game.id }).from(game).where(eq(game.season, season)).get()) return;
  save.db.insert(twoWayUsageCoverage).values({ season, source: CONVENTION_PROVENANCE, coverageStart: conventionStart(save, season, date), recordedOn: date }).run();
}

/** Facts shared by every list resolved on one date. */
export interface DayFacts {
  season: number;
  date: IsoDate;
  cal: LeagueCalendar;
  coverageStart: IsoDate;
  coverageSource: string;
  gLeague: ReadonlySet<string>;
  /** Live commit only: health read under the writer lock, before day-start recovery. */
  injuryStatuses?: ReadonlyMap<string, string>;
}

export function dayFacts(save: SaveHandle, season: number, date: IsoDate): DayFacts {
  const cov = save.db.select().from(twoWayUsageCoverage).where(eq(twoWayUsageCoverage.season, season)).get();
  // No row yet: the read is what the next processed day (the save's current date) will persist.
  const current = save.db.select({ d: saveMeta.currentDate }).from(saveMeta).get()?.d as IsoDate | undefined;
  const coverageStart = (cov?.coverageStart ?? conventionStart(save, season, current ?? date)) as IsoDate;
  return { season, date, cal: buildLeagueCalendar(season), coverageStart, coverageSource: cov?.source ?? CONVENTION_PROVENANCE, gLeague: new Set(gLeagueAssignments(save, date).keys()) };
}

interface LiveContract { id: string; playerId: string; type: string; signedDate: string }

function liveContracts(save: SaveHandle, teamId: string, season: number): LiveContract[] {
  const declined = declinedContractsBy(save, season);
  return save.db.select({ id: contract.id, playerId: contract.playerId, type: contract.type, signedDate: contract.signedDate, startSeason: contract.startSeason })
    .from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(and(eq(contract.teamId, teamId), isNull(contract.terminatedDate), eq(contractYear.season, season)))
    .orderBy(asc(contract.startSeason), asc(contract.id)).all()
    .filter((c) => !declined.has(c.id));
}

/** Live Standard League Contracts (distinct players) at tipoff: injured and away players included. */
export function standardContractCount(save: SaveHandle, teamId: string, season: number): number {
  return new Set(liveContracts(save, teamId, season).filter((c) => c.type !== 'TWO_WAY').map((c) => c.playerId)).size;
}

export interface PlayerUsage extends TwoWayUsage { signingDate: IsoDate | null; persisted: boolean; opening: number | null; cutoff: IsoDate | null }

export function playerTwoWayUsage(save: SaveHandle, facts: DayFacts, playerId: string, signedDate: IsoDate): PlayerUsage {
  const receipts = Number(save.db.select({ n: sum(gameRosterMember.playerCharge) }).from(gameRosterMember)
    .where(and(eq(gameRosterMember.playerId, playerId), eq(gameRosterMember.season, facts.season))).get()?.n ?? 0);
  const row = save.db.select().from(playerTwoWaySeasonUsage)
    .where(and(eq(playerTwoWaySeasonUsage.season, facts.season), eq(playerTwoWaySeasonUsage.playerId, playerId))).get();
  if (row) {
    const known = row.state === 'COMPLETE' && row.openingUsed !== null && row.allowance !== null;
    return { used: known ? row.openingUsed! + receipts : null, limit: row.allowance, state: known ? 'COMPLETE' : row.state, source: row.source,
      signingDate: row.signingDate as IsoDate | null, persisted: true, opening: row.openingUsed, cutoff: row.cutoffDate as IsoDate };
  }
  // Coverage (simulated from the opener, or the 4A5 GAME_CONVENTION seed): imported roster players count from
  // 0 at max(coverage start, signing date), and the allowance is prorated from that date.
  const signingDate = (signedDate > facts.coverageStart ? signedDate : facts.coverageStart) as IsoDate;
  return { used: receipts, limit: twoWayAllowance(signingDate, facts.cal), state: 'COMPLETE', source: facts.coverageSource,
    signingDate, persisted: false, opening: 0, cutoff: facts.coverageStart };
}

export function teamUnder15Usage(save: SaveHandle, facts: DayFacts, teamId: string): ActiveListContext['teamUnder15'] {
  const receipts = Number(save.db.select({ n: sum(gameRosterMember.under15Charge) }).from(gameRosterMember)
    .where(and(eq(gameRosterMember.teamId, teamId), eq(gameRosterMember.season, facts.season))).get()?.n ?? 0);
  const row = save.db.select().from(teamTwoWaySeasonUsage)
    .where(and(eq(teamTwoWaySeasonUsage.season, facts.season), eq(teamTwoWaySeasonUsage.teamId, teamId))).get();
  if (row) return row.state === 'COMPLETE' && row.openingUsed !== null
    ? { used: row.openingUsed + receipts, state: 'COMPLETE', source: row.source }
    : { used: null, state: row.state, source: row.source };
  return { used: receipts, state: 'COMPLETE', source: facts.coverageSource };
}

function shortfallEvidence(save: SaveHandle, facts: DayFacts, teamId: string): ActiveListContext['shortfall'] {
  const days = save.db.select({ date: teamActiveListDay.date }).from(teamActiveListDay)
    .where(and(eq(teamActiveListDay.season, facts.season), eq(teamActiveListDay.teamId, teamId), eq(teamActiveListDay.shortfall, true), lt(teamActiveListDay.date, facts.date)))
    .orderBy(desc(teamActiveListDay.date)).all().map((r) => r.date);
  let consecutive = 0;
  let cursor = facts.date;
  for (const d of days) {
    if (d !== addDays(cursor, -1)) break;
    consecutive++;
    cursor = d as IsoDate;
  }
  return { complete: true, consecutiveDaysBefore: consecutive, totalDaysBefore: days.length };
}

/**
 * March 1 waiver evidence for one player this cap year (By-Laws 6.05): every waiver/buyout request must be
 * ELIGIBLE. A zoned timestamp decides to the minute; otherwise the date does (March 1 on time, ruling 4A5).
 */
export function waiverPostseasonStatus(save: SaveHandle, facts: DayFacts, playerId: string): { eligible: boolean; codes: string[] } {
  const k = facts.cal.keyDates;
  const waivers = save.db.select({ contractId: transactionLedger.contractId, date: transactionLedger.date, timestamp: transactionLedger.timestamp }).from(transactionLedger)
    .where(and(or(eq(transactionLedger.type, 'WAIVE'), eq(transactionLedger.type, 'BUYOUT')),
      sql`${transactionLedger.date} >= ${k.capYearStart} and ${transactionLedger.date} <= ${k.capYearEnd}`,
      sql`exists (select 1 from json_each(${transactionLedger.playerIds}) where value = ${playerId})`)).all();
  const codes: string[] = waivers.map((w) => postseasonWaiverEligibility({ season: facts.season, requestAt: /T.*(Z|[+-]\d{2}:\d{2})$/.test(w.timestamp) ? w.timestamp : null, requestDate: w.date as IsoDate }))
    .filter((r) => r.status !== 'ELIGIBLE').map((r) => r.code);
  const ended = save.db.select().from(contract).where(eq(contract.playerId, playerId)).all()
    .filter(c => c.terminatedDate && c.terminatedDate >= k.regularSeasonStart && c.terminatedDate <= k.regularSeasonEnd && c.terminatedDate <= facts.date);
  const conversions = save.db.select().from(twoWayConversion).where(eq(twoWayConversion.playerId, playerId)).all();
  // Ordinary trades retain the live contract. Supported conversions end a predecessor without waiving it.
  if (ended.some(c => !waivers.some(w => w.contractId === c.id) &&
    !conversions.some(r => c.type === 'TWO_WAY' && r.predecessorContractId === c.id && r.effectiveDate === c.terminatedDate))) {
    codes.push('WAIVER_HISTORY_UNAVAILABLE');
  }
  return { eligible: codes.length === 0, codes };
}

function postseasonEligible(save: SaveHandle, facts: DayFacts, playerId: string, c: LiveContract, lastRegularGameDate: string | null): boolean {
  if (!waiverPostseasonStatus(save, facts, playerId).eligible) return false;
  if (save.db.select({ id: twoWayConversion.id }).from(twoWayConversion).where(eq(twoWayConversion.successorContractId, c.id)).get()) return true;
  // PROVISIONAL: a contract signed on or after the team's final regular-season game date is not proven timely.
  if (lastRegularGameDate && c.signedDate >= lastRegularGameDate && c.signedDate >= facts.cal.keyDates.regularSeasonStart) return false;
  return true;
}

export function lastRegularSeasonGame(save: SaveHandle, season: number, teamId: string) {
  return save.db.select().from(game)
    .where(and(eq(game.season, season), eq(game.seasonType, 'REGULAR_SEASON'), or(eq(game.homeTeamId, teamId), eq(game.awayTeamId, teamId))))
    .orderBy(desc(game.date), desc(game.id)).get() ?? null;
}

export interface TeamListInput { ctx: ActiveListContext; noContract: string[]; usage: Map<string, PlayerUsage>; contracts: Map<string, LiveContract> }

/** Load one team's list context for `gameId` (any id for duty-day evaluation). Read-only. */
export function loadTeamListContext(save: SaveHandle, facts: DayFacts, teamId: string, gameId: string, purpose: OfficialPurpose): TeamListInput {
  const slots = save.db.select({ slot: rosterSlot, pl: player }).from(rosterSlot).innerJoin(player, eq(player.personId, rosterSlot.playerId))
    .where(and(eq(rosterSlot.teamId, teamId), isNull(player.retiredSeason))).orderBy(asc(rosterSlot.playerId)).all();
  const live = liveContracts(save, teamId, facts.season);
  const byPlayer = new Map<string, LiveContract>();
  for (const c of live) if (!byPlayer.has(c.playerId)) byPlayer.set(c.playerId, c);
  const plan = loadRotation(save, teamId);
  const planIndex = new Map((plan ?? []).map((e, i) => [e.playerId, i]));
  const ratings = new SaveReader(save).ratings(slots.map((s) => s.pl.personId));
  const lastGame = purpose === 'REGULAR_SEASON' ? null : lastRegularSeasonGame(save, facts.season, teamId)?.date ?? null;
  const candidates: ActiveListCandidate[] = [];
  const noContract: string[] = [];
  const usage = new Map<string, PlayerUsage>();
  for (const { slot, pl } of slots) {
    const c = byPlayer.get(pl.personId);
    if (!c) { noContract.push(pl.personId); continue; }
    const kind = c.type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD';
    const candidate: ActiveListCandidate = {
      playerId: pl.personId, contractId: c.id, contractKind: kind, withTeam: !facts.gLeague.has(pl.personId),
      canPlay: !slot.isInactive && isHealthyStatus(facts.injuryStatuses?.get(pl.personId) ?? pl.injuryStatus),
      priority: planIndex.get(pl.personId) ?? 1000 + (100 - (ratings.get(pl.personId)?.overall ?? 0)),
    };
    if (purpose !== 'REGULAR_SEASON' && kind === 'STANDARD') candidate.postseasonEligible = postseasonEligible(save, facts, pl.personId, c, lastGame);
    if (kind === 'TWO_WAY') {
      const u = playerTwoWayUsage(save, facts, pl.personId, c.signedDate as IsoDate);
      usage.set(pl.personId, u);
      candidate.twoWayUsage = { used: u.used, limit: u.limit, state: u.state, source: u.source };
    }
    candidates.push(candidate);
  }
  const ctx: ActiveListContext = {
    gameId, teamId, season: facts.season, date: facts.date, purpose, candidates,
    standardContractsAtTipoff: new Set(live.filter((c) => c.type !== 'TWO_WAY').map((c) => c.playerId)).size,
    teamUnder15: teamUnder15Usage(save, facts, teamId),
    shortfall: shortfallEvidence(save, facts, teamId),
  };
  return { ctx, noContract, usage, contracts: byPlayer };
}

export interface ResolvedTeamList extends TeamListInput {
  plan: ActiveListPlan;
  /** sha256 of the plan fingerprint: the list's expectedVersion. */
  version: string;
  selection: 'STAFF' | 'USER';
}

/**
 * The owner's saved list when it still commits; otherwise (ruling 4A5) the staff builder's list with a
 * SAVED_LIST_INVALID_FALLBACK diagnostic naming the saved list's blockers. Never halts on a stale saved list:
 * the staff list uses the emergency fallback, so only a roster that cannot dress five at all blocks the game.
 */
export function planForChoice(ctx: ActiveListContext, savedIds: readonly string[] | undefined): { plan: ActiveListPlan; selection: 'STAFF' | 'USER' } {
  if (!savedIds) return { plan: resolveOfficialActiveList(ctx, undefined, { emergency: true }), selection: 'STAFF' };
  const saved = resolveOfficialActiveList(ctx, [...savedIds]);
  if (saved.committable) return { plan: saved, selection: 'USER' };
  const staff = resolveOfficialActiveList(ctx, undefined, { emergency: true });
  const codes = [...new Set(saved.blockers.map((b) => b.code))];
  return {
    plan: { ...staff, warnings: [{ code: 'SAVED_LIST_INVALID_FALLBACK', detail: `The saved Active List is no longer valid (${codes.join(', ')}); the staff list was used instead.`, blockers: codes }, ...staff.warnings] },
    selection: 'STAFF',
  };
}

export function savedChoice(save: SaveHandle, gameId: string, teamId: string) {
  return save.db.select().from(activeListChoice).where(and(eq(activeListChoice.gameId, gameId), eq(activeListChoice.teamId, teamId))).get();
}

/** Resolve one team's list for a game: the owner's saved choice when it still commits, else staff selection. */
export function resolveTeamList(save: SaveHandle, facts: DayFacts, teamId: string, gameId: string, purpose: OfficialPurpose): ResolvedTeamList {
  const input = loadTeamListContext(save, facts, teamId, gameId, purpose);
  const { plan, selection } = planForChoice(input.ctx, savedChoice(save, gameId, teamId)?.activeIds);
  return { ...input, plan, version: sha256(plan.fingerprint), selection };
}

/**
 * Ruling 4A5: a trade, waive, conversion or new injury on a team clears that team's saved lists for games that
 * have not tipped off, so the staff builder takes over until the owner saves again. Caller's transaction only.
 */
export function clearSavedActiveLists(save: SaveHandle, teamIds: readonly string[]): number {
  let cleared = 0;
  for (const teamId of new Set(teamIds)) {
    const rows = save.db.select({ gameId: activeListChoice.gameId }).from(activeListChoice).innerJoin(game, eq(game.id, activeListChoice.gameId))
      .where(and(eq(activeListChoice.teamId, teamId), eq(game.status, 'SCHEDULED'))).all();
    for (const r of rows) {
      if (save.db.select().from(gameClock).where(eq(gameClock.gameId, r.gameId)).get()?.lifecycle === 'IN_PROGRESS') continue;
      save.db.delete(activeListChoice).where(and(eq(activeListChoice.gameId, r.gameId), eq(activeListChoice.teamId, teamId))).run();
      cleared++;
    }
  }
  return cleared;
}

/** Both lists for a game, or ActiveListBlockedError (the caller's transaction then rolls the day back). */
export function resolveGameLists(save: SaveHandle, facts: DayFacts, g: typeof game.$inferSelect): { home: ResolvedTeamList; away: ResolvedTeamList; purpose: OfficialPurpose } | null {
  const purpose = officialPurpose(g.seasonType);
  if (!purpose) return null;
  const home = resolveTeamList(save, facts, g.homeTeamId, g.id, purpose);
  const away = resolveTeamList(save, facts, g.awayTeamId, g.id, purpose);
  for (const side of [home, away]) if (!side.plan.committable) throw new ActiveListBlockedError(g.id, side.ctx.teamId, side.plan.blockers);
  return { home, away, purpose };
}

/** Exact list identities for a live session (start) and its commit (revalidated under the writer lock). */
export interface LiveListLock { teamId: string; version: string }

function upsertClock(save: SaveHandle, g: typeof game.$inferSelect, purpose: OfficialPurpose, patch: Partial<typeof gameClock.$inferInsert> & Pick<typeof gameClock.$inferInsert, 'lifecycle'>): void {
  const existing = save.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get();
  if (existing) save.db.update(gameClock).set(patch).where(eq(gameClock.gameId, g.id)).run();
  else save.db.insert(gameClock).values({ gameId: g.id, season: g.season, purpose, scheduledStartAt: null, clockSource: 'SIMULATED_SCHEDULE', ...patch }).run();
}

/** Durable tipoff marker for a live start: abandoning cannot reopen deadlines that close at tipoff. Never charges. */
export function markLiveTipoff(save: SaveHandle, gameId: string, date: IsoDate): void {
  const g = save.db.select().from(game).where(eq(game.id, gameId)).get();
  const purpose = g ? officialPurpose(g.seasonType) : null;
  if (!g || !purpose) return;
  const clock = save.db.select().from(gameClock).where(eq(gameClock.gameId, gameId)).get();
  if (clock && clock.lifecycle !== 'PRE_TIPOFF') return;
  upsertClock(save, g, purpose, { lifecycle: 'IN_PROGRESS', tipoffDate: date });
}

/** Lifecycle evidence for a game: no row = PRE_TIPOFF unless the stored game is already FINAL. */
export function gameLifecycle(save: SaveHandle, g: typeof game.$inferSelect): 'PRE_TIPOFF' | 'IN_PROGRESS' | 'FINAL' {
  if (g.status === 'FINAL') return 'FINAL';
  return save.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get()?.lifecycle ?? 'PRE_TIPOFF';
}

/**
 * Immutable receipts + charges for one FINAL official game, in the caller's writer transaction. Validates
 * that every engine identity (starters, logs) came from that side's approved playing pool.
 */
export function writeRosterReceipts(save: SaveHandle, g: typeof game.$inferSelect, facts: DayFacts, lists: { home: ResolvedTeamList; away: ResolvedTeamList; purpose: OfficialPurpose }, r: GameResult): void {
  for (const side of [lists.home, lists.away]) {
    const pool = new Set(side.plan.playingEligibleIds);
    const logs = r.playerLogs.filter((p) => p.teamId === side.ctx.teamId);
    const bad = logs.filter((p) => !pool.has(p.playerId));
    if (bad.length) throw new Error(`Game ${g.id}: ${side.ctx.teamId} used players outside its approved playing pool (${bad.map((p) => p.playerId).join(', ')}).`);
    if (logs.filter((p) => p.started).length !== 5) throw new Error(`Game ${g.id}: ${side.ctx.teamId} must start exactly five listed players.`);
  }
  for (const side of [lists.home, lists.away]) {
    const { plan, ctx } = side;
    const charges = new Map(plan.twoWayCharges.map((c) => [c.playerId, c]));
    for (const c of plan.twoWayCharges) {
      if (c.playerBefore + 1 > c.playerLimit) throw new Error(`Game ${g.id}: two-way ${c.playerId} would exceed ${c.playerLimit}.`);
      const u = side.usage.get(c.playerId);
      if (u && !u.persisted) {
        // First charge this season: freeze the signed-term allowance lineage (trade/re-sign never resets it).
        save.db.insert(playerTwoWaySeasonUsage).values({ season: facts.season, playerId: c.playerId, openingUsed: u.opening, state: u.state, source: u.source,
          cutoffDate: u.cutoff ?? facts.date, signingDate: u.signingDate, allowance: u.limit, allowanceSource: u.source }).run();
        u.persisted = true;
      }
    }
    if (charges.size && plan.teamUnder15Before !== null && !save.db.select().from(teamTwoWaySeasonUsage)
      .where(and(eq(teamTwoWaySeasonUsage.season, facts.season), eq(teamTwoWaySeasonUsage.teamId, ctx.teamId))).get()) {
      save.db.insert(teamTwoWaySeasonUsage).values({ season: facts.season, teamId: ctx.teamId, openingUsed: 0, state: 'COMPLETE', source: ctx.teamUnder15.source, cutoffDate: facts.coverageStart }).run();
    }
    save.db.insert(gameRosterCommit).values({
      gameId: g.id, teamId: ctx.teamId, season: facts.season, date: facts.date, purpose: lists.purpose, ruleVersion: plan.ruleVersion,
      inputHash: side.version, selection: side.selection, activeIds: plan.activeIds, playingIds: plan.playingEligibleIds,
      designations: [...plan.designations, ...side.noContract.map((playerId) => ({ playerId, contractId: 'NONE', designation: 'INACTIVE', canPlay: false, reasonCodes: ['NO_LIVE_CONTRACT'] }))],
      standardContracts: plan.standardContractsAtTipoff, twoWayCharges: plan.twoWayCharges,
      teamUnder15Before: plan.teamUnder15Before, teamUnder15After: plan.teamUnder15After,
      listReasonCodes: plan.listReasonCodes, warnings: plan.warnings, provenance: facts.coverageSource,
    }).run();
    const members = plan.designations.map((d) => {
      const charge = charges.get(d.playerId);
      const kind = ctx.candidates.find((c) => c.playerId === d.playerId)!.contractKind;
      return {
        gameId: g.id, playerId: d.playerId, teamId: ctx.teamId, season: facts.season, designation: d.designation, contractId: d.contractId,
        contractKind: kind, canPlay: d.canPlay, playerCharge: charge ? 1 : 0, under15Charge: charge?.under15Charge ?? 0,
      };
    });
    if (members.length) save.db.insert(gameRosterMember).values(members).run();
  }
  upsertClock(save, g, lists.purpose, { lifecycle: 'FINAL', finalDate: facts.date, tipoffDate: save.db.select().from(gameClock).where(eq(gameClock.gameId, g.id)).get()?.tipoffDate ?? facts.date });
}

/**
 * Duty-list evidence for one processed regular-season date, game day or not: a row for each team whose
 * legal list would be below 12. A cheap count skips teams with 12+ standard contracts with the team.
 */
export function recordDutyDay(save: SaveHandle, facts: DayFacts): void {
  const k = facts.cal.keyDates;
  if (facts.date < k.regularSeasonStart || facts.date > k.regularSeasonEnd) return;
  const teams = save.db.select({ teamId: rosterSlot.teamId }).from(rosterSlot).groupBy(rosterSlot.teamId).all().map((t) => t.teamId);
  for (const teamId of teams) {
    const withTeam = liveContracts(save, teamId, facts.season).filter((c) => c.type !== 'TWO_WAY' && !facts.gLeague.has(c.playerId));
    if (new Set(withTeam.map((c) => c.playerId)).size >= ACTIVE_LIST_MIN) continue;
    const { ctx } = loadTeamListContext(save, facts, teamId, `duty:${facts.date}`, 'REGULAR_SEASON');
    const size = resolveOfficialActiveList(ctx).activeIds.length;
    if (size >= ACTIVE_LIST_MIN) continue;
    const exists = save.db.select().from(teamActiveListDay).where(and(eq(teamActiveListDay.season, facts.season), eq(teamActiveListDay.teamId, teamId), eq(teamActiveListDay.date, facts.date))).get();
    if (!exists) save.db.insert(teamActiveListDay).values({ season: facts.season, teamId, date: facts.date, eligibleMembers: size, shortfall: true, source: 'DAY_LOOP' }).run();
  }
}
