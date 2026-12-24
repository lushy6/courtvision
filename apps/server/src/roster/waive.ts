import { buildLeagueCalendar, isActionAllowed, phaseAt, rosterLimitsOn, waivePlayer, type Contract, type LeagueCalendar } from '@nba/cba';
import { addDays, diffDays, type IsoDate } from '@nba/core';
import { contract, contractYear, deadMoney, inboxMessage, person, roleAssignment, rosterSlot, rotationPlan, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { currentSeasonRow, draftGateReason, draftOrder, onClockSlot } from '../draft/order.js';
import { rosterCounts } from '../offseason/cpuFreeAgency.js';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { offseasonContext, seasonLabel, type OffseasonContext } from '../offseason/options.js';
import { liveYearsFrom, owedOnWaive, waiveBeforeSeason, type TrimCandidate, type WaivePlan } from '../offseason/rosterTrim.js';
import { liveSessionManager } from '../season/liveSession.js';
import { assertExtensionTerminationSupported, ExtensionTerminationError, readExtensionTerminationBlockers } from '../contracts/extensionTermination.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { ExtensionCommitmentError } from '../save/extensionCommitments.js';

/**
 * User waive action (work-queue Item 8). The writes reuse `waiveBeforeSeason` (offseason/rosterTrim.ts):
 * dead money, contract termination, roster slot, unrestricted free agency, ledger row and event. This
 * module adds what the user path needs around it: ownership and lock checks, the in-season dead-money
 * schedule, the optional stretch (from `@nba/cba`), the inbox item and one IMMEDIATE transaction.
 *
 * Dead money per remaining season (cap year Y = the cap year of the waive date):
 *  - seasons after Y, and Y itself before opening night: `owedOnWaive` (the stored guarantee; an
 *    exercised option is guaranteed, an undecided team option is not), exactly as the CPU trim books it;
 *  - Y after the Jan 7 waive-for-guarantee date: the full base salary (`@nba/cba` `guaranteedRemaining`:
 *    a contract still on the roster then is fully guaranteed);
 *  - Y from opening night through Jan 7: the larger of the guarantee and the salary earned through
 *    waiver clearance (`proratedEarned`). See `WAIVER_PERIOD_DAYS`.
 * A terminated contract leaves the cap books from Y on (`SaveReader.teamContracts`), so the Y row is the
 * whole season charge, not the unpaid remainder: a guaranteed player's cap hit stays exactly where it was.
 */

/**
 * GAME convention (work-queue Item 8; approved by user 2026-11-11): a waived player is paid through
 * a two-day waiver period, so an in-season waive before Jan 7 charges the salary earned from opening
 * night through the waive date plus two days, as a share of the regular-season days. Matches the
 * CBA's 48-hour waiver period (CBA Art. II §4(l)).
 */
export const WAIVER_PERIOD_DAYS = 2;

export type WaiveErrorCode =
  | 'INVALID_REQUEST' | 'NO_USER_TEAM' | 'CONTRACT_NOT_FOUND' | 'NOT_USER_CONTRACT' | 'ALREADY_WAIVED' | 'CONTRACT_NOT_LIVE'
  | 'CONTRACT_EXPIRING' | 'MULTIPLE_CONTRACTS' | 'TWO_WAY_UNSUPPORTED' | 'GUARANTEE_DATA_MISSING' | 'LIVE_GAME_ACTIVE'
  | 'DRAFT_IN_PROGRESS' | 'CALENDAR_LOCKED' | 'STRETCH_UNAVAILABLE' | 'STRETCH_LIMIT' | 'SAVE_BUSY'
  | 'ACCEPTED_EXTENSION_TERMINATION_UNSUPPORTED';

export class WaiveError extends Error {
  constructor(readonly statusCode: 400 | 403 | 404 | 409 | 422 | 503, readonly code: WaiveErrorCode, message: string) {
    super(message);
    this.name = 'WaiveError';
  }
}

export interface WaiveDeadMoneyDto { season: number; amount: number; stretched: boolean }

export interface WaiveYearDto {
  season: number;
  baseSalary: number;
  capHit: number;
  guaranteeType: string;
  guaranteeAmount: number;
  /** What this season costs as dead money before any stretch. */
  owed: number;
  /** How `owed` was set. */
  basis: 'GUARANTEE' | 'OPTION_EXERCISED' | 'TEAM_OPTION_UNDECIDED' | 'FULL_AFTER_GUARANTEE_DATE' | 'PRORATED_EARNED';
}

export interface WaivePreviewDto {
  contractId: string;
  playerId: string;
  playerName: string;
  teamId: string;
  date: string;
  /** The cap year of the waive date: contract years from it on leave the books. */
  capYear: number;
  years: WaiveYearDto[];
  /** Dead money if waived normally. */
  deadMoney: WaiveDeadMoneyDto[];
  totalDeadMoney: number;
  stretch: { available: boolean; reason: string | null; legal: boolean; violations: string[]; deadMoney: WaiveDeadMoneyDto[] };
  roster: { season: number; standardBefore: number; standardAfter: number; standardMax: number };
  notes: string[];
}

export interface WaiveResultDto {
  applied: true;
  contractId: string;
  playerId: string;
  teamId: string;
  date: string;
  stretched: boolean;
  deadMoney: WaiveDeadMoneyDto[];
  totalDeadMoney: number;
  ledgerId: string;
  inboxId: string;
  /** The free-agent season row the player now sits in, as an unrestricted free agent. */
  freeAgentSeason: number;
  roster: WaivePreviewDto['roster'];
}

export interface WaiveOptionDto { playerId: string; contractId: string | null; waivable: boolean; reason: string | null }
export interface TeamWaiveOptionsDto { teamId: string; isUserTeam: boolean; players: WaiveOptionDto[] }

type YearRow = typeof contractYear.$inferSelect;
type ContractRow = typeof contract.$inferSelect;

const money = (n: number) => `$${(n / 1e6).toFixed(2)}M`;
/** The cap year (July 1 to June 30) a date falls in, labelled by its start year. */
export const capYearOf = (date: string) => { const y = Number(date.slice(0, 4)); return date >= `${y}-07-01` ? y : y - 1; };

/** Salary earned from opening night through waiver clearance (see `WAIVER_PERIOD_DAYS`). */
export function proratedEarned(baseSalary: number, date: string, cal: LeagueCalendar): number {
  const { regularSeasonStart: start, regularSeasonEnd: end } = cal.keyDates;
  if (date < start) return 0;
  const total = diffDays(start, end) + 1;
  const clears = addDays(date, WAIVER_PERIOD_DAYS);
  const served = Math.min(total, diffDays(start, clears < end ? clears : end) + 1);
  return Math.round(baseSalary * served / total);
}

/** Why a stored guarantee cannot be trusted (fail closed), or null. Amounts must agree with the type. */
export function guaranteeProblem(y: YearRow): string | null {
  const whole = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!whole(y.baseSalary) || !whole(y.guaranteeAmount)) return 'has no whole-dollar salary or guaranteed amount';
  switch (y.guaranteeType) {
    case 'FULL': return y.guaranteeAmount >= y.baseSalary ? null : 'is marked fully guaranteed but its guaranteed amount is below the salary';
    case 'NONE': return y.guaranteeAmount === 0 ? null : 'is marked non-guaranteed but carries a guaranteed amount';
    case 'PARTIAL': return y.guaranteeAmount > 0 && y.guaranteeAmount < y.baseSalary ? null : 'is marked partially guaranteed without a partial amount';
    default: return 'has no guarantee type';
  }
}

/** Dead money one live contract year costs on a waive dated `date` in cap year `capYear`. */
export function owedForYear(y: YearRow, date: string, capYear: number, cal: LeagueCalendar): Pick<WaiveYearDto, 'owed' | 'basis'> {
  const base = owedOnWaive(y);
  const basis: WaiveYearDto['basis'] = y.optionExercised === true ? 'OPTION_EXERCISED'
    : y.optionExercised === null && (y.optionType === 'TEAM' || y.optionType === 'ROOKIE_TEAM_OPTION') ? 'TEAM_OPTION_UNDECIDED' : 'GUARANTEE';
  if (y.season !== capYear || date < cal.keyDates.regularSeasonStart) return { owed: base, basis };
  if (date > cal.keyDates.waiveForGuarantee) return { owed: y.baseSalary, basis: 'FULL_AFTER_GUARANTEE_DATE' };
  const earned = proratedEarned(y.baseSalary, date, cal);
  return earned > base ? { owed: earned, basis: 'PRORATED_EARNED' } : { owed: base, basis };
}

interface Plan {
  ctx: OffseasonContext;
  c: ContractRow;
  playerName: string;
  capYear: number;
  years: WaiveYearDto[];
  normal: WaiveDeadMoneyDto[];
  stretch: WaivePreviewDto['stretch'];
  roster: WaivePreviewDto['roster'];
  notes: string[];
}

function draftInProgress(save: SaveHandle): boolean {
  if (draftGateReason(save)) return false;
  const slots = draftOrder(save, currentSeasonRow(save)!.season + 1);
  return slots.some(s => s.status === 'MADE') && onClockSlot(slots) !== null;
}

/** Every check and number of a waive, read-only. Throws `WaiveError` for anything that blocks it. */
function planWaive(save: SaveHandle, contractId: string, buyoutAmount?: number, actor?: { teamId: string; date: IsoDate }): Plan {
  if (typeof contractId !== 'string' || !/^[\w.:-]{1,200}$/.test(contractId)) throw new WaiveError(400, 'INVALID_REQUEST', 'Name a contract id.');
  const ctx = offseasonContext(save);
  if (actor) {
    ctx.userTeamId = actor.teamId;
    ctx.date = actor.date;
    ctx.season = capYearOf(actor.date);
    ctx.phase = phaseAt(buildLeagueCalendar(ctx.season), actor.date);
    // Daily CPU buyouts release into this season's market; the offseason writer uses nextSeason for its FA row.
    ctx.nextSeason = ctx.season;
    ctx.seasonComplete = false;
  }
  if (!ctx.userTeamId) throw new WaiveError(409, 'NO_USER_TEAM', 'This save has no managed team.');
  const c = save.db.select().from(contract).where(eq(contract.id, contractId)).get();
  if (!c) throw new WaiveError(404, 'CONTRACT_NOT_FOUND', `Contract ${contractId} not found.`);
  if (save.db.select({ id: transactionLedger.id }).from(transactionLedger).where(eq(transactionLedger.id, `waive-${c.id}`)).get()) {
    throw new WaiveError(409, 'ALREADY_WAIVED', 'This contract was already waived; nothing was changed.');
  }
  if (c.teamId !== ctx.userTeamId) throw new WaiveError(403, 'NOT_USER_CONTRACT', 'You can only waive players under contract with your own team.');
  if (c.terminatedDate) throw new WaiveError(409, 'CONTRACT_NOT_LIVE', `This contract ended on ${c.terminatedDate}.`);
  if (c.type === 'TWO_WAY') throw new WaiveError(422, 'TWO_WAY_UNSUPPORTED', 'Releasing two-way contracts is not supported yet (their dead money does not count against the cap the same way).');

  const date = ctx.date;
  try { assertExtensionTerminationSupported(save, c.id, date); }
  catch (error) {
    if (error instanceof ExtensionTerminationError) throw new WaiveError(422, error.code, error.message);
    throw error;
  }
  const capYear = capYearOf(date);
  const cal = buildLeagueCalendar(capYear);
  if (!isActionAllowed(cal, 'WAIVE', date)) throw new WaiveError(409, 'CALENDAR_LOCKED', `Waivers are closed on ${date}.`);
  if (liveSessionManager.getActiveSession()) throw new WaiveError(409, 'LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
  if (draftInProgress(save)) throw new WaiveError(409, 'DRAFT_IN_PROGRESS', 'The draft is under way. Waive players before the first pick or after the last one.');

  const rows = save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all();
  const live = liveYearsFrom(rows, capYear);
  if (!live.length) throw new WaiveError(409, 'CONTRACT_NOT_LIVE', `This contract has no ${seasonLabel(capYear)} or later season left to waive.`);
  // GAME convention (Item 8): after the regular season, a contract that ends this cap year expires on
  // June 30 anyway; waiving it would only race the qualifying-offer and expiry steps.
  if (date > cal.keyDates.regularSeasonEnd && live.every(y => y.season === capYear)) {
    throw new WaiveError(422, 'CONTRACT_EXPIRING', `This contract expires on ${cal.keyDates.capYearEnd}; there is nothing left to waive.`);
  }
  const others = save.db.select().from(contract).where(and(eq(contract.playerId, c.playerId), isNull(contract.terminatedDate))).all()
    .filter(o => o.id !== c.id && liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, o.id)).all(), capYear).length);
  if (others.length) throw new WaiveError(422, 'MULTIPLE_CONTRACTS', `This player has another live contract (${others.map(o => o.id).join(', ')}); waiving one deal of several is not supported yet.`);
  for (const y of live) {
    const why = guaranteeProblem(y);
    if (why) throw new WaiveError(422, 'GUARANTEE_DATA_MISSING', `The ${seasonLabel(y.season)} season of this contract ${why}. The dead money cannot be computed, so nothing was changed.`);
  }

  const years: WaiveYearDto[] = live.map(y => ({ season: y.season, baseSalary: y.baseSalary, capHit: y.capHit, guaranteeType: y.guaranteeType,
    guaranteeAmount: y.guaranteeAmount, ...owedForYear(y, date, capYear, cal) }));
  const normal = years.filter(y => y.owed > 0).map(y => ({ season: y.season, amount: y.owed, stretched: false }));
  if (buyoutAmount !== undefined) {
    const total = normal.reduce((a, d) => a + d.amount, 0);
    if (!Number.isSafeInteger(buyoutAmount) || buyoutAmount <= 0 || buyoutAmount > total) throw new WaiveError(400, 'INVALID_REQUEST', 'Buyout amount must be a positive whole-dollar amount no greater than the remaining waiver guarantee.');
    let cumulative = 0, allocated = 0;
    for (const d of normal) {
      cumulative += d.amount;
      const target = Number(BigInt(buyoutAmount) * BigInt(cumulative) / BigInt(total));
      d.amount = target - allocated;
      allocated = target;
    }
  }

  // Stretch provision: the `@nba/cba` rule, fed the owed schedule as a fully guaranteed contract.
  const stretch: WaivePreviewDto['stretch'] = { available: false, reason: null, legal: false, violations: [], deadMoney: [] };
  const lf = nextSeasonFinancials(save, capYear)?.lf;
  if (!normal.length) stretch.reason = 'No guaranteed money is left to stretch.';
  else if (!lf) stretch.reason = `No ${seasonLabel(capYear)} league financials to check the stretch limit against.`;
  else {
    const owed: Contract = { id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, mechanism: c.mechanism,
      years: normal.map(d => ({ season: d.season, baseSalary: d.amount, guarantee: { type: 'FULL', amount: d.amount }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 })) };
    const existing = save.db.select().from(deadMoney).where(eq(deadMoney.teamId, c.teamId)).all()
      .map(d => ({ season: d.season, amount: d.amount, stretched: d.isStretched }));
    const r = waivePlayer(owed, date, cal, lf, { stretch: true, existingDeadMoney: existing });
    const rowsOut = r.deadMoney.map(d => ({ season: d.season, amount: d.amount, stretched: d.stretched ?? false }));
    if (!rowsOut.some(d => d.stretched)) stretch.reason = 'Only this season is owed, and after August 31 the current season cannot be stretched.';
    else Object.assign(stretch, { available: true, legal: r.legal, violations: r.violations.map(v => v.detail), deadMoney: rowsOut });
  }

  const rosterSeason = ctx.seasonComplete ? ctx.nextSeason : capYear;
  const rosterCal = buildLeagueCalendar(rosterSeason);
  const standardMax = ctx.seasonComplete || date < cal.keyDates.regularSeasonStart
    ? rosterLimitsOn(rosterCal, rosterCal.keyDates.regularSeasonStart).standardMax
    : rosterLimitsOn(cal, date).standardMax;
  const standardBefore = rosterCounts(save, rosterSeason).get(c.teamId)?.standard ?? 0;
  const counted = live.some(y => y.season === rosterSeason);
  const roster = { season: rosterSeason, standardBefore, standardAfter: standardBefore - (counted ? 1 : 0), standardMax };

  const notes: string[] = ['There is no waiver-claim system yet: the player clears waivers unclaimed and becomes an unrestricted free agent without Bird rights.'];
  if (c.dataQuality?.guarantee === 'DERIVED') notes.push('This contract\'s partial guarantee is an import estimate (DERIVED: 50% of salary where the source only says "partially guaranteed").');
  if (years.some(y => y.basis === 'PRORATED_EARNED')) notes.push(`${seasonLabel(capYear)}: the guarantee is below the salary already earned, so the earned salary through waiver clearance counts (GAME convention, Item 8).`);
  if (years.some(y => y.basis === 'FULL_AFTER_GUARANTEE_DATE')) notes.push(`${seasonLabel(capYear)}: after ${cal.keyDates.waiveForGuarantee} the whole season salary is guaranteed.`);
  if (roster.standardAfter < 14 && roster.standardBefore >= 14) notes.push(`Your roster drops to ${roster.standardAfter} standard contracts; a season-ready roster needs at least 14.`);

  const p = save.db.select().from(person).where(eq(person.id, c.playerId)).get();
  const playerName = p ? `${p.firstName} ${p.lastName}`.trim() : c.playerId;
  return { ctx, c, playerName, capYear, years, normal, stretch, roster, notes };
}

export function waivePreview(save: SaveHandle, contractId: string): WaivePreviewDto {
  const p = planWaive(save, contractId);
  return { contractId: p.c.id, playerId: p.c.playerId, playerName: p.playerName, teamId: p.c.teamId, date: p.ctx.date, capYear: p.capYear,
    years: p.years, deadMoney: p.normal, totalDeadMoney: p.normal.reduce((a, d) => a + d.amount, 0), stretch: p.stretch, roster: p.roster, notes: p.notes };
}

function parseBody(raw: unknown): { stretch: boolean } {
  if (raw === undefined || raw === null) return { stretch: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new WaiveError(400, 'INVALID_REQUEST', 'The body must be a JSON object.');
  const { stretch, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length) throw new WaiveError(400, 'INVALID_REQUEST', `Unknown field(s): ${Object.keys(rest).join(', ')}.`);
  if (stretch !== undefined && typeof stretch !== 'boolean') throw new WaiveError(400, 'INVALID_REQUEST', 'stretch must be true or false.');
  return { stretch: stretch ?? false };
}

/**
 * Waive one of the user's contracts in ONE immediate transaction: every check is repeated under the
 * write lock, then dead money, termination, slot, free agency, ledger and event (`waiveBeforeSeason`),
 * then the rotation and inbox. Any failure rolls the whole waive back. A replay is refused (ALREADY_WAIVED).
 */
export function waiveContract(save: SaveHandle, contractId: string, rawBody?: unknown): WaiveResultDto {
  return terminateContract(save, contractId, rawBody);
}

function terminateContract(save: SaveHandle, contractId: string, rawBody?: unknown, buyoutAmount?: number, actor?: { teamId: string; date: IsoDate }): WaiveResultDto {
  const { stretch } = parseBody(rawBody);
  try {
    return save.sqlite.transaction((): WaiveResultDto => {
      const p = planWaive(save, contractId, buyoutAmount, actor);
      if (stretch && !p.stretch.available) throw new WaiveError(422, 'STRETCH_UNAVAILABLE', p.stretch.reason ?? 'The stretch provision does not apply.');
      if (stretch && !p.stretch.legal) throw new WaiveError(422, 'STRETCH_LIMIT', p.stretch.violations.join(' '));
      const dead = stretch ? p.stretch.deadMoney : p.normal;
      const total = dead.reduce((a, d) => a + d.amount, 0);
      const cand: TrimCandidate = { teamId: p.c.teamId, playerId: p.c.playerId, contractId: p.c.id, tier: 3, ovr: 0, potential: 0, guaranteedRemaining: total };
      const plan: WaivePlan = { fromSeason: p.capYear, deadMoney: dead };
      waiveBeforeSeason(save, p.ctx, cand, `waived by ${p.c.teamId} (${actor ? 'CPU action' : 'user action'})${stretch ? ', stretch provision' : ''}`, plan);
      if (buyoutAmount !== undefined) {
        const row = save.db.select().from(transactionLedger).where(eq(transactionLedger.id, `waive-${p.c.id}`)).get()!;
        save.db.update(transactionLedger).set({ type: 'BUYOUT', notes: `GAME_CONVENTION: player accepts buyout amount ${buyoutAmount}; proportional remaining-year allocation. ${row.notes}` }).where(eq(transactionLedger.id, row.id)).run();
        save.db.update(deadMoney).set({ source: 'BUYOUT' }).where(eq(deadMoney.contractId, p.c.id)).run();
      }
      const date = p.ctx.date;
      save.db.update(roleAssignment).set({ endedAt: date }).where(and(eq(roleAssignment.playerId, p.c.playerId), isNull(roleAssignment.endedAt))).run();
      // Auto-coaching rebuilds the standing rotation from the new roster (as after a trade).
      save.db.update(rotationPlan).set({ autoSubs: true, updatedAt: date }).where(and(eq(rotationPlan.teamId, p.c.teamId), isNull(rotationPlan.gameId))).run();
      if (save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, p.c.playerId)).get()) throw new Error(`waive: ${p.c.playerId} still holds a roster slot`);
      const inboxId = `waive-${p.c.id}`;
      const lines = dead.map(d => `${seasonLabel(d.season)}: ${money(d.amount)}${d.stretched ? ' (stretched)' : ''}`);
      save.db.insert(inboxMessage).values({ id: inboxId, date, category: 'LEAGUE', from: 'League office',
        subject: `${p.playerName} waived`,
        body: `${p.playerName} cleared waivers unclaimed and is now an unrestricted free agent. Dead money: ${money(total)}${lines.length ? ` (${lines.join('; ')})` : ' (none)'}.`
          + ` Standard contracts: ${p.roster.standardAfter} of ${p.roster.standardMax}.`,
        actions: [], read: false, resolved: false }).run();
      return { applied: true, contractId: p.c.id, playerId: p.c.playerId, teamId: p.c.teamId, date, stretched: stretch, deadMoney: dead, totalDeadMoney: total,
        ledgerId: `waive-${p.c.id}`, inboxId, freeAgentSeason: p.ctx.nextSeason, roster: p.roster };
    }).immediate();
  } catch (error) {
    if ((error as { code?: unknown }).code === 'SQLITE_BUSY' || String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) {
      throw new WaiveError(503, 'SAVE_BUSY', 'The save is busy with another change. Nothing was changed; try again.');
    }
    throw error;
  }
}

function buyoutBody(raw: unknown): { amount: number; stretch: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WaiveError(400, 'INVALID_REQUEST', 'Provide amount and optional stretch.');
  const { amount, ...rest } = raw as Record<string, unknown>;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) throw new WaiveError(400, 'INVALID_REQUEST', 'amount must be a positive whole-dollar guarantee.');
  return { amount, ...parseBody(rest) };
}

export function buyoutPreview(save: SaveHandle, contractId: string, raw: unknown) {
  const { amount, stretch } = buyoutBody(raw);
  const p = planWaive(save, contractId, amount);
  if (stretch && (!p.stretch.available || !p.stretch.legal)) throw new WaiveError(422, 'STRETCH_UNAVAILABLE', p.stretch.reason ?? p.stretch.violations.join('; '));
  const dead = stretch ? p.stretch.deadMoney : p.normal;
  const seasons = [...new Set([...p.years.map(y => y.season), ...dead.map(d => d.season)])].sort();
  const capSavingsBySeason = seasons.map(season => ({ season, amount: (p.years.find(y => y.season === season)?.capHit ?? 0) - (dead.find(d => d.season === season)?.amount ?? 0) }));
  return { contractId, amount, remainingGuarantee: p.years.reduce((a, y) => a + y.owed, 0), deadMoney: dead,
    totalDeadMoney: dead.reduce((a, d) => a + d.amount, 0), capSavingsBySeason, capSavings: capSavingsBySeason.reduce((a, d) => a + d.amount, 0),
    notes: ['GAME_CONVENTION: player accepts; amount replaces the remaining waiver guarantee, allocated proportionally by season with cumulative whole-dollar rounding.'] };
}

export function buyoutContract(save: SaveHandle, contractId: string, raw: unknown): WaiveResultDto {
  const { amount, stretch } = buyoutBody(raw);
  return terminateContract(save, contractId, { stretch }, amount);
}

/** GAME policy: the veteran gives back 10% for release; existing buyout rules price and validate it. */
export function buyoutCpuContract(save: SaveHandle, contractId: string, teamId: string, date: IsoDate): WaiveResultDto {
  if (!save.sqlite.inTransaction || teamId === savedMetaColumns(save).userTeamId) throw new Error('CPU buyout requires a CPU team and day transaction');
  const actor = { teamId, date };
  const p = planWaive(save, contractId, undefined, actor);
  const amount = Math.floor(p.normal.reduce((sum, y) => sum + y.amount, 0) * 0.9);
  return terminateContract(save, contractId, undefined, amount, actor);
}

/** Per roster player: the live contract a waive would end, and whether it can be waived now. Read-only. */
export function teamWaiveOptions(save: SaveHandle, teamId: string): TeamWaiveOptionsDto | null {
  const ctx = offseasonContext(save);
  const slots = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, teamId)).all();
  if (!slots.length && !save.db.select().from(contract).where(eq(contract.teamId, teamId)).get()) return null;
  if (teamId !== ctx.userTeamId) return { teamId, isUserTeam: false, players: [] };
  const capYear = capYearOf(ctx.date);
  // A pending accepted term remains occupied even when no current salary row is materialized yet.
  const acceptedIds = new Set(readExtensionTerminationBlockers(save, ctx.date).map(b => b.contractId));
  const players = slots.map(s => s.playerId).sort().map((playerId): WaiveOptionDto => {
    const live = save.db.select().from(contract).where(and(eq(contract.playerId, playerId), eq(contract.teamId, teamId), isNull(contract.terminatedDate))).all()
      .filter(c => acceptedIds.has(c.id) || liveYearsFrom(save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all(), capYear).length)
      .sort((a, b) => a.startSeason - b.startSeason || a.id.localeCompare(b.id));
    const c = live[0];
    if (!c) return { playerId, contractId: null, waivable: false, reason: 'No live contract to waive.' };
    try { planWaive(save, c.id); return { playerId, contractId: c.id, waivable: true, reason: null }; }
    catch (error) {
      if (error instanceof ExtensionCommitmentError) return { playerId, contractId: c.id, waivable: false,
        reason: `Accepted extension books cannot be verified. Reconcile their authority before waiving: ${error.message}` };
      if (!(error instanceof WaiveError)) throw error;
      return { playerId, contractId: c.id, waivable: false, reason: error.message };
    }
  });
  return { teamId, isUserTeam: true, players };
}
