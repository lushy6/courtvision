import {
  buildLeagueCalendar, hardCapLine, phaseAt, phaseInfo, quoteUnilateralConversion, rosterLimitsOn, stricterHardCap, teamSalary,
  type Contract, type ConversionQuote, type GuaranteeType, type SigningViolationCode, type TeamBooks,
} from '@nba/cba';
import type { IsoDate } from '@nba/core';
import {
  capException, capHold, contract, contractYear, freeAgent, player, rosterSlot, season, teamSeasonSnapshot, transactionLedger, twoWayConversion, type SaveHandle,
} from '@nba/schema';
import { and, asc, desc, eq } from 'drizzle-orm';
import { ExtensionCommitmentError, readAcceptedCommitments } from '../save/extensionCommitments.js';
import { seasonFinancials } from '../save/financials.js';
import { offerSheetReservations } from '../save/offerSheetReservations.js';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { SaveReader } from '../save/readModel.js';
import { canonicalJson } from '../season/replay.js';
import { liveSessionManager } from '../season/liveSession.js';
import {
  clearSavedActiveLists, dayFacts, gameLifecycle, lastRegularSeasonGame, playerTwoWayUsage, sha256, standardContractCount, waiverPostseasonStatus,
} from '../season/activeLists.js';
import { capYearOf } from './waive.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';

type ConversionPlanQuote = Omit<ConversionQuote, 'blockers'> & {
  blockers: { code: ConversionQuote['blockers'][number]['code'] | 'OWNER_SPENDING_LIMIT_EXCEEDED'; detail: string }[];
};

/**
 * Unilateral two-way → standard conversion (CBA II §11(f), Task 4A). The team keeps the ORIGINAL remaining
 * term and protection; the player earns the applicable minimum from the conversion day inclusive. The
 * predecessor two-way is superseded (terminated on the effective date) and linked to a new STANDARD minimum
 * successor; no waiver, free-agent or dead-money artifact is created. There is no years/salary choice.
 */

export type ConversionErrorCode =
  | 'INVALID_REQUEST' | 'NO_USER_TEAM' | 'CONTRACT_NOT_FOUND' | 'NOT_USER_CONTRACT' | 'CONTRACT_NOT_LIVE' | 'LIVE_GAME_ACTIVE'
  | 'STALE_VERSION' | 'IDEMPOTENCY_CONFLICT' | 'ALREADY_CONVERTED' | 'BOOKS_EVIDENCE_UNAVAILABLE' | 'SAVE_BUSY'
  | ConversionPlanQuote['blockers'][number]['code']
  // Plan 1B negotiated replacement: signing-authority refusals and offer lifecycle.
  | SigningViolationCode | 'PLAYER_EVIDENCE_MISSING' | 'OFFER_NOT_FOUND' | 'OFFER_PENDING' | 'OFFER_CLOSED';

export class ConversionError extends Error {
  constructor(readonly statusCode: 400 | 403 | 404 | 409 | 422 | 503, readonly code: ConversionErrorCode, message: string,
    readonly blockers: readonly { code: string; detail: string }[] = []) {
    super(message);
    this.name = 'ConversionError';
  }
}

export interface ConversionPreviewDto {
  contractId: string;
  playerId: string;
  teamId: string;
  date: string;
  capYear: number;
  mode: 'UNILATERAL';
  originalTerm: { season: number; baseSalary: number; guaranteeType: string; guaranteeAmount: number }[];
  quote: ConversionPlanQuote;
  ownerSpending: ReturnType<typeof checkOwnerSpendingConstraint>;
  payroll: { teamSalaryBefore: number; teamSalaryAfter: number; hardCap: string; hardCapLine: number | null; tax: number; apron1: number; apron2: number };
  deadline: { gameId: string; date: string; lifecycle: string; clockSource: 'SIMULATED_SCHEDULE' } | null;
  twoWayUsage: { used: number | null; limit: number | null; state: string; source: string };
  postseason: { waiverEvidenceEligible: boolean; codes: string[]; timelyIfConvertedNow: boolean };
  negotiatedWorkflowAvailable: true;
  expectedVersion: string;
}

export interface ConversionResultDto {
  applied: true;
  conversionId: string;
  contractId: string;
  predecessorContractId: string;
  roster: { standardBefore: number; standardAfter: number };
  payroll: { teamSalaryBefore: number; teamSalaryAfter: number; capHitDelta: number };
  postseasonEligibility: { eligible: boolean; codes: string[] };
  ledgerId: string;
}

interface Plan {
  dto: ConversionPreviewDto;
  successor: Contract;
  effectiveDate: IsoDate;
  phase: ReturnType<typeof phaseAt>;
}

const successorId = (predecessorId: string) => `conv-${predecessorId}`;

/** Current-cap-year conversion books; no offseason season+1 or signing-player YOS adjustment. */
export function currentCapYearBooks(save: SaveHandle, teamId: string, capYear: number) {
  const reader = new SaveReader(save);
  const accepted = readAcceptedCommitments(save, { teamId });
  if (accepted.blockers.length) throw new ExtensionCommitmentError(accepted.blockers);
  const committedPlayers = new Set(accepted.commitments.filter(c => !c.terminated && c.schedule.some(y => y.season === capYear)).map(c => c.playerId));
  const holds = save.db.select({ h: capHold, fa: freeAgent }).from(capHold).leftJoin(freeAgent, eq(freeAgent.capHoldId, capHold.id))
    .where(and(eq(capHold.teamId, teamId), eq(capHold.season, capYear), eq(capHold.renounced, false))).all()
    .filter(({ fa }) => !fa?.signedContractId)
    .filter(({ h, fa }) => !(fa && fa.season === capYear && fa.priorTeamId === teamId && fa.playerId === h.playerId && committedPlayers.has(fa.playerId)
      && ['FULL_BIRD', 'EARLY_BIRD', 'NON_BIRD', 'ROOKIE_SCALE_FA'].includes(h.kind)))
    .map(({ h }) => ({ playerId: h.playerId ?? h.id, amount: h.amount, renounced: false }));
  const reserved = offerSheetReservations(save, capYear, { teamId });
  const snap = save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, teamId), eq(teamSeasonSnapshot.season, capYear))).get();
  let hardCap = snap?.hardCapLevel ?? 'NONE';
  // Conservative CBA default: used exceptions and pending NT-MLE sheets cannot shed their hard cap
  // even when the snapshot has not yet incorporated them.
  for (const e of save.db.select().from(capException).where(and(eq(capException.teamId, teamId), eq(capException.season, capYear))).all()) {
    if (e.remainingAmount < e.originalAmount || e.usedBy.length) hardCap = stricterHardCap(hardCap, e.hardCapOnUse);
  }
  if (reserved.some(r => r.mechanism === 'NT_MLE')) hardCap = stricterHardCap(hardCap, 'APRON1');
  const books: TeamBooks = {
    contracts: reader.teamContracts(teamId), deadMoney: reader.teamDeadMoney(teamId),
    capHolds: [...holds, ...reserved.map(r => ({ playerId: r.playerId, amount: r.amount, renounced: false }))],
  };
  return { books, hardCap, reservedSalary: reserved.reduce((total, r) => total + r.amount, 0) };
}

/** Every check and number of a conversion, read-only. Throws ConversionError for missing/forbidden subjects. */
function planConversion(save: SaveHandle, contractId: unknown, actor?: { teamId: string; date: IsoDate }): Plan {
  if (typeof contractId !== 'string' || !/^[\w.:-]{1,200}$/.test(contractId)) throw new ConversionError(400, 'INVALID_REQUEST', 'Name a contract id.');
  const meta = savedMetaColumns(save);
  if (!actor && !meta.userTeamId) throw new ConversionError(409, 'NO_USER_TEAM', 'This save has no managed team.');
  const c = save.db.select().from(contract).where(eq(contract.id, contractId)).get();
  if (!c) throw new ConversionError(404, 'CONTRACT_NOT_FOUND', `Contract ${contractId} not found.`);
  if (c.teamId !== (actor?.teamId ?? meta.userTeamId)) throw new ConversionError(403, 'NOT_USER_CONTRACT', 'You can only convert two-way contracts of your own team.');
  if (c.terminatedDate) throw new ConversionError(409, 'CONTRACT_NOT_LIVE', `This contract ended on ${c.terminatedDate}.`);
  const date = actor?.date ?? meta.currentDate as IsoDate;
  const capYear = capYearOf(date);
  const cal = buildLeagueCalendar(capYear);
  const latestSeason = save.db.select({ s: season.season }).from(season).orderBy(desc(season.season)).get()!.s;
  const facts = dayFacts(save, latestSeason, date);
  const years = save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).orderBy(asc(contractYear.season)).all();
  const originalTerm = years.filter((y) => y.season >= capYear)
    .map((y) => ({ season: y.season, baseSalary: y.baseSalary, guaranteeType: y.guaranteeType as GuaranteeType, guaranteeAmount: y.guaranteeAmount }));
  const yos = save.db.select({ yos: player.yos }).from(player).where(eq(player.personId, c.playerId)).get()?.yos;

  const minimumScales: { season: number; byYos: number[]; source: string }[] = [];
  for (const y of originalTerm) {
    const fin = seasonFinancials(save, y.season);
    if (fin.ok) minimumScales.push({ season: y.season, byYos: [...fin.lf.minSalaryByYOS], source: `${fin.source}${fin.projected ? ':PROJECTED' : ''}` });
  }
  const fin = seasonFinancials(save, capYear);
  if (!fin.ok) throw new ConversionError(422, 'BOOKS_EVIDENCE_UNAVAILABLE', `No ${capYear} league financials to price the conversion.`);
  let state: ReturnType<typeof currentCapYearBooks>;
  try { state = currentCapYearBooks(save, c.teamId, capYear); }
  catch (error) {
    if (error instanceof ExtensionCommitmentError) throw new ConversionError(422, 'BOOKS_EVIDENCE_UNAVAILABLE', `Team books cannot be verified: ${error.message}`);
    throw error;
  }
  const offseason = phaseInfo(phaseAt(cal, date)).capHoldsApply;
  // Pending sheets remain reserved in-season too; offseason teamSalary already includes them as holds.
  const reservedSalary = offseason ? 0 : state.reservedSalary;
  const books = { ...state.books, contracts: state.books.contracts.filter((x) => x.id !== c.id) };
  const base = teamSalary(books, capYear, fin.lf, { offseason }) + reservedSalary;
  const before = teamSalary(state.books, capYear, fin.lf, { offseason }) + reservedSalary;
  const line = state.hardCap === 'NONE' ? null : hardCapLine(state.hardCap, fin.lf);

  // The team's own last REGULAR_SEASON game in this cap year; no schedule evidence fails closed.
  const last = capYear === latestSeason ? lastRegularSeasonGame(save, capYear, c.teamId) : null;
  const lastClock = last ? { gameId: last.id, lifecycle: gameLifecycle(save, last), scheduledStartAt: null, clockSource: 'SIMULATED_SCHEDULE' as const } : null;
  const quote: ConversionPlanQuote = quoteUnilateralConversion({
    date, calendar: cal, yos: typeof yos === 'number' ? yos : null,
    contract: { id: c.id, playerId: c.playerId, teamId: c.teamId, type: c.type, years: originalTerm },
    minimumScales, lastRegularSeasonGame: lastClock,
    standardContracts: standardContractCount(save, c.teamId, capYear), standardMax: rosterLimitsOn(cal, date).standardMax,
    hardCapLine: line, teamSalaryBefore: base,
  });
  const successor: Contract = {
    id: successorId(c.id), playerId: c.playerId, teamId: c.teamId, type: 'MINIMUM', mechanism: 'MINIMUM',
    years: quote.years.map((y) => {
      const pay = y.season === capYear && quote.currentSeason ? quote.currentSeason.standardPay : y.baseSalary;
      return { season: y.season, baseSalary: pay, guarantee: { type: y.guaranteeType, amount: y.guaranteeType === 'FULL' ? pay : Math.min(y.guaranteeAmount, pay) }, option: 'NONE', likelyBonus: 0, unlikelyBonus: 0 };
    }),
  };
  const after = teamSalary({ ...books, contracts: [...books.contracts, successor] }, capYear, fin.lf, { offseason }) + reservedSalary;
  const ownerSpending = checkOwnerSpendingConstraint(save, c.teamId, after, capYear);
  if (!ownerSpending.allowed) {
    quote.ok = false;
    quote.blockers.push({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED', detail: ownerSpending.reason ?? 'The owner spending limit prevents this conversion.' });
  }
  const usage = playerTwoWayUsage(save, facts, c.playerId, c.signedDate as IsoDate);
  const waiver = waiverPostseasonStatus(save, facts, c.playerId);
  const dto: Omit<ConversionPreviewDto, 'expectedVersion'> = {
    contractId: c.id, playerId: c.playerId, teamId: c.teamId, date, capYear, mode: 'UNILATERAL', originalTerm, quote, ownerSpending,
    payroll: { teamSalaryBefore: before, teamSalaryAfter: after, hardCap: state.hardCap, hardCapLine: line, tax: fin.lf.tax, apron1: fin.lf.apron1, apron2: fin.lf.apron2 },
    deadline: last ? { gameId: last.id, date: last.date, lifecycle: lastClock!.lifecycle, clockSource: 'SIMULATED_SCHEDULE' } : null,
    twoWayUsage: { used: usage.used, limit: usage.limit, state: usage.state, source: usage.source },
    postseason: { waiverEvidenceEligible: waiver.eligible, codes: waiver.codes, timelyIfConvertedNow: lastClock?.lifecycle === 'PRE_TIPOFF' },
    negotiatedWorkflowAvailable: true,
  };
  return { dto: { ...dto, expectedVersion: sha256(canonicalJson(dto)) }, successor, effectiveDate: date, phase: phaseAt(cal, date) };
}

/** Read-only preview: original remaining term/protection, pay split, books, deadline clock, evidence and version. */
export function conversionPreview(save: SaveHandle, contractId: unknown): ConversionPreviewDto {
  return planConversion(save, contractId).dto;
}

interface Command { contractId: string; expectedVersion: string; idempotencyKey: string; mode: 'UNILATERAL' }

function parseCommand(pathId: string, raw: unknown): Command {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConversionError(400, 'INVALID_REQUEST', 'The body must be a JSON object.');
  const { contractId, expectedVersion, idempotencyKey, mode, ...rest } = raw as Record<string, unknown>;
  // No user-chosen years, salary or options: any extra field is refused, not ignored.
  if (Object.keys(rest).length) throw new ConversionError(400, 'INVALID_REQUEST', `Unknown field(s): ${Object.keys(rest).join(', ')}.`);
  if (contractId !== pathId) throw new ConversionError(400, 'INVALID_REQUEST', 'contractId must match the contract in the path.');
  if (mode !== 'UNILATERAL') throw new ConversionError(400, 'INVALID_REQUEST', 'mode must be UNILATERAL (negotiated replacement is a separate workflow).');
  if (typeof expectedVersion !== 'string' || !/^[0-9a-f]{64}$/.test(expectedVersion)) throw new ConversionError(400, 'INVALID_REQUEST', 'expectedVersion must be the version returned by the preview.');
  if (typeof idempotencyKey !== 'string' || !/^[\w.:-]{8,128}$/.test(idempotencyKey)) throw new ConversionError(400, 'INVALID_REQUEST', 'idempotencyKey must be 8–128 safe characters.');
  return { contractId, expectedVersion, idempotencyKey, mode };
}

function resultFromReceipt(save: SaveHandle, r: typeof twoWayConversion.$inferSelect): ConversionResultDto {
  const q = r.quote as unknown as ConversionPreviewDto;
  return {
    applied: true, conversionId: r.id, contractId: r.successorContractId, predecessorContractId: r.predecessorContractId,
    roster: { standardBefore: q.quote.roster.standardBefore, standardAfter: q.quote.roster.standardAfter },
    payroll: { teamSalaryBefore: q.payroll.teamSalaryBefore, teamSalaryAfter: q.payroll.teamSalaryAfter, capHitDelta: q.quote.capHitDelta },
    postseasonEligibility: { eligible: q.postseason.waiverEvidenceEligible && q.postseason.timelyIfConvertedNow, codes: q.postseason.codes },
    ledgerId: r.ledgerId,
  };
}

/** Convert in ONE immediate transaction; the quote is recomputed under the lock and must match the preview version. */
export function convertTwoWay(save: SaveHandle, contractId: string, raw: unknown): ConversionResultDto {
  return commitConversion(save, contractId, raw);
}

/** Trusted daily CPU caller; uses the same quote, version check and atomic writes as the user. */
export function convertCpuTwoWay(save: SaveHandle, contractId: string, teamId: string, date: IsoDate): ConversionResultDto {
  if (!save.sqlite.inTransaction || teamId === savedMetaColumns(save).userTeamId) throw new Error('CPU conversion requires a CPU team and day transaction');
  const actor = { teamId, date };
  const preview = planConversion(save, contractId, actor).dto;
  return commitConversion(save, contractId, { contractId, expectedVersion: preview.expectedVersion, idempotencyKey: `cpu-convert-${contractId}`, mode: 'UNILATERAL' }, actor);
}

function commitConversion(save: SaveHandle, contractId: string, raw: unknown, actor?: { teamId: string; date: IsoDate }): ConversionResultDto {
  const cmd = parseCommand(contractId, raw);
  const requestHash = sha256(canonicalJson(cmd));
  try {
    return save.sqlite.transaction((): ConversionResultDto => {
      const prior = save.db.select().from(twoWayConversion).where(eq(twoWayConversion.idempotencyKey, cmd.idempotencyKey)).get();
      if (prior) {
        if (prior.requestHash !== requestHash) throw new ConversionError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key was already used for a different conversion.');
        return resultFromReceipt(save, prior);
      }
      if (save.db.select().from(twoWayConversion).where(eq(twoWayConversion.predecessorContractId, cmd.contractId)).get()) {
        throw new ConversionError(409, 'ALREADY_CONVERTED', 'This two-way contract was already converted.');
      }
      if (liveSessionManager.getActiveSession()) throw new ConversionError(409, 'LIVE_GAME_ACTIVE', 'Finish or abandon the live game before changing the roster.');
      const p = planConversion(save, cmd.contractId, actor);
      if (p.dto.expectedVersion !== cmd.expectedVersion) throw new ConversionError(409, 'STALE_VERSION', 'The contract, roster, books or deadline changed since the preview. Reload it and try again.');
      if (!p.dto.quote.ok) {
        const first = p.dto.quote.blockers[0]!;
        throw new ConversionError(first.code === 'CONVERSION_WINDOW_CLOSED' ? 409 : 422, first.code, p.dto.quote.blockers.map((b) => b.detail).join(' '), p.dto.quote.blockers);
      }
      const { dto, successor, effectiveDate } = p;
      const ledgerId = `convert-${dto.contractId}`;
      const conversionId = `conversion-${dto.contractId}`;
      // Predecessor superseded on the effective date (original rows untouched); successor STANDARD minimum from that day.
      save.db.update(contract).set({ terminatedDate: effectiveDate }).where(eq(contract.id, dto.contractId)).run();
      save.db.insert(contract).values({
        id: successor.id, playerId: successor.playerId, teamId: successor.teamId, type: 'MINIMUM', mechanism: 'MINIMUM', signedDate: effectiveDate,
        startSeason: dto.capYear, tradeKickerPct: null, tradeKickerMaxAmount: null, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false,
        poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false, terminatedDate: null, dataQuality: null,
      }).run();
      for (const y of successor.years) {
        save.db.insert(contractYear).values({
          id: `${successor.id}-${y.season}`, contractId: successor.id, teamId: successor.teamId, season: y.season, baseSalary: y.baseSalary, capHit: y.baseSalary, taxHit: y.baseSalary,
          guaranteeType: y.guarantee.type, guaranteeAmount: y.guarantee.amount, guaranteeTriggerDates: null, optionType: 'NONE', optionDeadline: null, optionExercised: null,
          likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false, leagueReimbursement: null,
        }).run();
      }
      // The standard slot replaces the two-way slot (not an added place); the display cache keeps its history.
      save.db.update(rosterSlot).set({ slotType: 'STANDARD', since: effectiveDate }).where(eq(rosterSlot.playerId, dto.playerId)).run();
      clearSavedActiveLists(save, [dto.teamId]);
      save.db.insert(transactionLedger).values({
        id: ledgerId, transactionId: ledgerId, seq: 0, timestamp: effectiveDate, date: effectiveDate, season: dto.capYear, phase: p.phase, type: 'CONVERT_TWO_WAY',
        teamId: dto.teamId, teamIds: [dto.teamId], playerIds: [dto.playerId], pickIds: [], salaryDelta: dto.quote.capHitDelta, cashDelta: 0,
        exceptionUsed: null, hardCapTriggered: null, tradeId: null, contractId: successor.id, notes: 'Unilateral two-way conversion (CBA II §11(f)); original term retained.',
      }).run();
      save.db.insert(twoWayConversion).values({
        id: conversionId, season: dto.capYear, teamId: dto.teamId, playerId: dto.playerId, predecessorContractId: dto.contractId, successorContractId: successor.id,
        mode: 'UNILATERAL', idempotencyKey: cmd.idempotencyKey, requestHash, quoteHash: dto.expectedVersion, quote: dto as unknown as Record<string, unknown>,
        originalTerm: dto.originalTerm, effectiveDate, noticeClockSource: 'SIMULATED_SCHEDULE',
        currentSeasonStandardPay: dto.quote.currentSeason?.standardPay ?? 0, currentSeasonTwoWayPay: dto.quote.currentSeason?.twoWayPay ?? 0,
        ruleVersion: dto.quote.ruleVersion, ledgerId,
      }).run();
      return resultFromReceipt(save, save.db.select().from(twoWayConversion).where(eq(twoWayConversion.id, conversionId)).get()!);
    }).immediate();
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new ConversionError(503, 'SAVE_BUSY', 'The save is busy with another change. Nothing was changed; try again.');
    throw error;
  }
}
