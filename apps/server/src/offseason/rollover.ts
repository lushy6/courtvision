import { captureRolloverServiceHeads, recordRolloverServiceInTransaction } from '../contracts/nativeHistoryWriters.js';
import { ensureExtensionWindowsInTransaction } from '../contracts/extensionWindows.js';
import { buildLeagueCalendar, hardCapLine, phaseAt, rosterLimitsOn, teamSalary } from '@nba/cba';
import { addDays, deriveSeed, diffDays, type IsoDate } from '@nba/core';
import { contract, contractYear, game, inboxMessage, leagueCalendar, leagueFinancials, offerSheet, person, rosterSlot, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import { progressPickInventory } from '../save/pickInventory.js';
import { draftReadiness } from '../draft/service.js';
import { seasonFinancials, type SeasonFinancials } from '../save/financials.js';
import { financialsFromRow, SaveReader } from '../save/readModel.js';
import { declinedContractsBy } from '../save/liveContractYears.js';
import { readRosterCounts } from '../save/rosterCounts.js';
import { generateSchedule } from '../season/schedule.js';
import { processRecoveries } from '../season/health.js';
import { annualDevelopment } from './annualDevelopment.js';
import { enterRetiredCoaches } from '../coaching/retiredPipeline.js';
import { settleCoachContracts } from '../coaching/contracts.js';
import { developCoaches } from '../coaching/development.js';
import { teamSigningState } from './freeAgency.js';
import { offerSheetProposals, userMatchDecisionsDue } from './offerSheets.js';
import { offseasonContext } from './options.js';
import { offseasonReadiness } from './service.js';
import { prepareRollover, type RolloverActions } from './rosterTrim.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { OffseasonError, type OffseasonBlocker, type OffseasonReadiness } from './types.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { hasDueExtensionOffers, respondToExtensionOffersInTransaction } from '../contracts/extensionResponses.js';
import { reconcileAcceptedExtensionsInTransaction, type ExtensionSettlementResult } from '../contracts/extensionSettlement.js';
import { assertExtensionActivationResolved, ExtensionCommitmentError } from '../save/extensionCommitments.js';

import { reviewOwnerSeason } from '../franchise/ownerMandates.js';
import { archiveFranchiseSeason } from '../history/franchiseHistory.js';
import { holdJerseyRetirementCeremonies } from '../history/jerseyRetirement.js';

export interface RolloverResult { season: number; nextSeason: number; applied: boolean; gamesScheduled: number }

/** Use the same representation for the readiness round-trip and the committed row. */
function rolloverFinancialRow(fin: Extract<SeasonFinancials, { ok: true }>): typeof leagueFinancials.$inferSelect {
  const lf = fin.lf;
  return { season: lf.season, cap: lf.cap, floor: lf.floor, tax: lf.tax, apron1: lf.apron1, apron2: lf.apron2,
    ntMle: lf.ntMLE, tpMle: lf.tpMLE, roomMle: lf.roomMLE, bae: lf.bae, taxBracketSize: lf.taxBracketSize,
    taxRates: { standard: [...lf.taxRatesStandard], repeater: [...lf.taxRatesRepeater] }, tradeBufferLow: lf.tradeBufferLow, tradeBreakHigh: lf.tradeBreakHigh,
    tradeCushion: lf.tradeCushion, roomCushion: lf.roomCushion, cashLimit: lf.cashLimit, stretchCapPct: lf.stretchCap / lf.cap,
    maxPct: { '25': lf.maxSalary.yos0to6 / lf.cap, '30': lf.maxSalary.yos7to9 / lf.cap, '35': lf.maxSalary.yos10plus / lf.cap },
    minSalaryByYos: [...lf.minSalaryByYOS], rookieScale: fin.rookieScale as number[][], twoWaySalary: lf.twoWaySalary, avgSalary: fin.avgSalary || null,
    isProjection: fin.projected, projectedBri: null, actualBri: null, exhibit10Bonus: null, estimatedAvgSalary: null, capGrowthMaxPct: null };
}

export interface RolloverReadiness extends OffseasonReadiness {
  /** What the rollover transition (CPU roster trim, offer lapse) does first; readiness describes the state after it. null off the last offseason day. */
  rolloverActions: RolloverActions | null;
}

const PREVIEW_ROLLBACK = Symbol('ROLLOVER_PREVIEW_ROLLBACK');

/**
 * Real readiness only. The injectable display/calendar callback is never a rollover authority.
 * On the last offseason day it runs the same transition as `startNextSeason` (CPU roster trim,
 * pending offers lapse) inside an IMMEDIATE transaction that is always rolled back, then checks
 * the resulting state, so GET readiness and the rollover cannot disagree. Writes nothing.
 */
export function rolloverReadiness(save: SaveHandle): RolloverReadiness {
  let out: RolloverReadiness | undefined;
  try {
    save.sqlite.transaction(() => {
      const rolloverActions = prepareRollover(save);
      const settlement = settleExtensionsForRollover(save);
      out = { ...readinessAfterTransition(save, rolloverActions, settlement), rolloverActions };
      throw PREVIEW_ROLLBACK;
    }).immediate();
  } catch (error) {
    if (error !== PREVIEW_ROLLBACK) {
      if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
      throw error;
    }
  }
  return out!;
}

/**
 * Settle accepted extensions starting next season, inside the rollover transition (after prepareRollover, before
 * readiness), identically for the rolled-back preview and the real rollover. U1 GAME_SIMULATED_CAP_AUTHORITY_V1:
 * the next-season figures rollover persists (and readiness verifies round-trip) count as the official cap.
 * U2 GAME_SIMULATED_YOS_AUTHORITY_V1: the yos annualDevelopment writes later in this same transaction.
 */
function settleExtensionsForRollover(save: SaveHandle): ExtensionSettlementResult[] {
  const ctx = offseasonContext(save);
  ensureExtensionWindowsInTransaction(save,ctx.nextSeason,ctx.date);
  const fin = seasonFinancials(save, ctx.nextSeason);
  const locked = fin.ok && isDeepStrictEqual(financialsFromRow(rolloverFinancialRow(fin)), fin.lf) ? fin : undefined;
  return reconcileAcceptedExtensionsInTransaction(save, ctx.nextSeason, { rollover: { endingSeason: ctx.season, ...(locked ? { lockedFinancials: locked } : {}) } });
}

/** G4: accepted extensions whose first season has arrived must be settled; book errors become blockers, never a 500. */
function extensionActivationBlockers(save: SaveHandle, nextSeason: number, settlement: readonly ExtensionSettlementResult[]) {
  let raw: ExtensionCommitmentError['blockers'] = [];
  try { assertExtensionActivationResolved(save, nextSeason); }
  catch (error) { if (!(error instanceof ExtensionCommitmentError)) throw error; raw = error.blockers; }
  const covered = new Set<string>();
  const blockers: OffseasonBlocker[] = raw.map(b => {
    const player = (save.sqlite.prepare('SELECT player_id FROM contract WHERE id=?').get(b.contractId) as { player_id: string } | undefined)?.player_id;
    if (b.code === 'EXTENSION_ACTIVATION_UNRESOLVED' && player) covered.add(player);
    const why = settlement.find(s => s.extensionId === b.extensionId)?.diagnostics ?? [];
    return { code: b.code, entityId: player ?? b.contractId,
      detail: `${b.detail} (extension ${b.extensionId}, contract ${b.contractId}).${why.length ? ` Missing/conflicting authority: ${why.map(d => `${d.code}: ${d.detail}`).join(' ')}` : ''}` };
  });
  return { blockers, covered };
}

/** The readiness checks proper, against the save as it stands. */
function readinessAfterTransition(save: SaveHandle, actions: RolloverActions | null = null, settlement: readonly ExtensionSettlementResult[] = []): OffseasonReadiness {
  const ctx = offseasonContext(save);
  const extension = extensionActivationBlockers(save, ctx.nextSeason, settlement);
  let r: OffseasonReadiness;
  try { r = offseasonReadiness(save, draftReadiness(save, ctx.nextSeason)); }
  catch (error) {
    if (!(error instanceof ExtensionCommitmentError)) throw error;
    // QO/expiry readiness also reads canonical obligations. The activation gate reports the same
    // integrity failures below; malformed compensation must remain a blocker, never a preview 500.
    r = { season: ctx.season, nextSeason: ctx.nextSeason, canStartNextSeason: false,
      blockers: error.blockers.filter(b => !extension.blockers.some(x => x.code === b.code && x.detail.includes(b.extensionId)))
        .map(b => ({ code: b.code, entityId: b.contractId, detail: `${b.detail} (extension ${b.extensionId}, contract ${b.contractId}).` })) };
  }
  const blockers = [...r.blockers];
  const undermanned: OffseasonBlocker[] = [];
  blockers.push(...extension.blockers);
  const cal = buildLeagueCalendar(ctx.nextSeason);
  if (ctx.date !== addDays(cal.keyDates.trainingCampOpen, -1)) blockers.push({ code: 'ROLLOVER_DATE_REQUIRED', detail: `Advance the offseason to the day before training camp (${addDays(cal.keyDates.trainingCampOpen, -1)}).` });
  const fin = seasonFinancials(save, ctx.nextSeason);
  if (fin.ok && !isDeepStrictEqual(financialsFromRow(rolloverFinancialRow(fin)), fin.lf)) blockers.push({
    code: 'FINANCIALS_NOT_PERSISTABLE',
    detail: 'Next-season financial authority cannot round-trip through the saved league financials unchanged. Correct its source inputs before rollover.',
  });
  if (fin.ok && (!Array.isArray(fin.rookieScale) || fin.rookieScale.length !== 30
    || !fin.rookieScale.every(row => Array.isArray(row) && row.length >= 4 && row.every(n => typeof n === 'number' && Number.isFinite(n) && n > 0)))) blockers.push({ code: 'ROOKIE_SCALE_MISSING', detail: 'The next-season rookie scale is not saved. Advancing the offseason calendar saves a labelled GAME projection anchored on the secondary-sourced, user-approved 2026-27 scale (not official) from the saved cap chain; if this persists, the saved cap inputs conflict and must be restored.' });
  const ended = declinedContractsBy(save, ctx.nextSeason);
  const rows = save.db.select({ c: contract, y: contractYear }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contractYear.season, ctx.nextSeason), isNull(contract.terminatedDate))).all().filter(r => !ended.has(r.c.id));
  const slots = save.db.select().from(rosterSlot).all();
  const limits = rosterLimitsOn(cal, cal.keyDates.regularSeasonStart);
  // The activation gate above reports invalid commitments; counts still describe occupied player places.
  const counts = readRosterCounts(save, ctx.nextSeason).counts;
  // Counts and roster slots alone cannot certify the denormalized contract books.
  // Refuse inconsistent imported/restored terms rather than carrying them into a new season.
  for (const { c, y } of rows) {
    const amounts = [y.baseSalary, y.capHit, y.taxHit, y.guaranteeAmount, y.likelyBonus, y.unlikelyBonus,
      ...(y.leagueReimbursement === null ? [] : [y.leagueReimbursement])];
    if (y.teamId !== c.teamId || amounts.some(n => !Number.isSafeInteger(n) || n < 0)) blockers.push({
      code: 'CONTRACT_YEAR_INVALID', entityId: y.id,
      detail: `${y.id} must have the live contract's team and nonnegative whole-dollar salary, cap, tax, guarantee, bonus and reimbursement amounts.`,
    });
  }
  for (const t of save.db.select().from(team).all()) {
    const { standard = 0, twoWay: tw = 0 } = counts.get(t.id) ?? {};
    // Ruling 2026-11-14 (c): below 14 standard (after the CPU fill and replacement free agents) is a GAME_CONVENTION
    // warning, never a rollover block; roster maximums still block.
    const overLimit = standard > limits.standardMax || tw > limits.twoWayMax || standard + tw > limits.totalMax;
    if (standard < 14 || overLimit) (overLimit ? blockers : undermanned).push({ code: overLimit ? 'ROSTER_NOT_SEASON_READY' : 'ROSTER_UNDERMANNED_ROLLOVER_WARNING', entityId: t.id,
      detail: `${t.id} has ${standard} standard and ${tw} two-way contracts; starting the season requires 14–${limits.standardMax} standard and at most ${limits.twoWayMax} two-way contracts.`
        + (t.id === ctx.userTeamId && standard > limits.standardMax ? ` CPU teams are trimmed to ${limits.standardMax} automatically at rollover; your roster is not. Trade or waive players from your roster to reach ${limits.standardMax}.` : '')
        + (t.id === ctx.userTeamId && standard < 14 ? ' CPU teams are filled to 14 with one-year minimum contracts automatically at rollover; your roster is not. Sign free agents to reach 14.' : '')
        + (actions?.shortAfterFill.find(x => x.teamId === t.id) ? ` Pre-rollover minimum fill could not reach 14: ${actions.shortAfterFill.find(x => x.teamId === t.id)!.reason}` : '') });
    let st: ReturnType<typeof teamSigningState>;
    try { st = teamSigningState(save, t.id, ctx.season); }
    catch (error) {
      if (error instanceof OffseasonError && error.code === 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE') {
        blockers.push({ code: error.code, entityId: t.id, detail: error.message });
        continue;
      }
      if (!(error instanceof ExtensionCommitmentError)) throw error;
      // Same blockers already reported by the activation gate; never a thrown 500.
      for (const b of error.blockers) if (!blockers.some(x => x.code === b.code && x.detail.includes(b.extensionId))) blockers.push({ code: b.code, entityId: b.contractId, detail: `${b.detail} (extension ${b.extensionId}, contract ${b.contractId}).` });
      continue;
    }
    if (fin.ok &&teamSalary(st.books, ctx.nextSeason, fin.lf, { offseason: true }) > hardCapLine(st.hardCap, fin.lf)) blockers.push({ code: 'HARD_CAP_EXCEEDED', entityId: t.id, detail: `${t.id} exceeds its recorded hard cap.` });
  }
  const seen = new Set<string>();
  const playerName = (id: string) => {
    const row = save.db.select({ first: person.firstName, last: person.lastName }).from(person).where(eq(person.id, id)).get();
    return row ? `${row.first} ${row.last}`.trim() || 'An unnamed player' : 'An unnamed player';
  };
  for (const { c } of rows) {
    const expected = c.type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD';
    const actual = slots.filter(s => s.playerId === c.playerId);
    if (seen.has(c.playerId) || actual.length !== 1 || actual[0]!.teamId !== c.teamId || actual[0]!.slotType !== expected) blockers.push({ code: 'ROSTER_CONTRACT_MISMATCH', entityId: c.playerId, detail: `${playerName(c.playerId)} has a roster spot that does not match their next-season contract.` });
    seen.add(c.playerId);
  }
  // An unresolved accepted extension replaces the misleading "no next-season contract" entry for its player.
  for (const slot of slots.filter(s => !seen.has(s.playerId) && !extension.covered.has(s.playerId))) blockers.push({ code: 'ROSTER_CONTRACT_MISMATCH', entityId: slot.playerId, detail: `${playerName(slot.playerId)} is on the roster but has no active contract for next season.` });
  if (Object.values(offseasonSettings(save).offers ?? {}).some(o => o.season === ctx.nextSeason && o.status === 'PENDING')) blockers.push({ code: 'OFFERS_PENDING', detail: 'Pending offers must be answered or withdrawn before starting the next season.' });
  if (offerSheetProposals(save).some(p => p.season === ctx.nextSeason && p.status === 'PENDING') ||
    save.db.select().from(offerSheet).where(eq(offerSheet.status, 'PENDING')).get()) {
    blockers.push({ code: 'OFFER_SHEETS_PENDING', detail: 'Pending offer sheets must be answered, matched or withdrawn before starting the next season.' });
  }
  if (userMatchDecisionsDue(save, { ...ctx, date: '9999-12-31' }).length) {
    blockers.push({ code: 'OFFER_SHEET_MATCH_DECISION', detail: 'Match or decline the signed offer sheets for your restricted free agents.' });
  }
  const warnings = undermanned.map(w => ({ ...w, detail: `GAME_CONVENTION:ROSTER_UNDERMANNED_ROLLOVER_V1: ${w.detail} The season starts anyway (ruling 2026-11-14).` }));
  return { ...r, blockers, ...(warnings.length ? { warnings } : {}), canStartNextSeason: blockers.length === 0 };
}

/** Exactly one immediate transaction: stale readiness, write failures and busy saves cannot half-roll. */
export function startNextSeason(save: SaveHandle, input: unknown): RolloverResult {
  const from = (input as { season?: unknown } | null)?.season;
  if (!Number.isInteger(from) || Number(from) < 1901 || Number(from) > 9998) throw new OffseasonError(400, 'INVALID_REQUEST', 'season must name the completed season as a whole year.');
  const s = from as number, next = s + 1;
  try {
    return save.sqlite.transaction(() => {
      const off = offseasonSettings(save);
      const previous = off.rollovers?.[s];
      if (previous) return { ...previous, applied: false };
      const ctx = offseasonContext(save);
      if (ctx.season !== s) throw new OffseasonError(409, 'STALE_SEASON', `The current season is ${ctx.season}, not ${s}.`);
      archiveFranchiseSeason(save, s, ctx.date);
      // Same transition as the readiness preview; a blocker below rolls it back with everything else.
      const actions = prepareRollover(save, ctx);
      const settlement = settleExtensionsForRollover(save);
      const ready = readinessAfterTransition(save, actions, settlement);
      if (!ready.canStartNextSeason) throw new OffseasonError(409, 'ROLLOVER_BLOCKED', ready.blockers.map(b => `${b.code}: ${b.detail}`).join(' '));
      holdJerseyRetirementCeremonies(save, s, ctx.date);
      const fin = seasonFinancials(save, next);
      if (!fin.ok) throw new OffseasonError(409, 'FINANCIALS_MISSING', 'Next-season financial authority is missing.');
      const cal = buildLeagueCalendar(next);
      const meta = save.db.select().from(saveMeta).get()!;
      const teams = save.db.select().from(team).all();
      // Every generated season includes the Cup, including saves from before Cup scheduling existed.
      const schedule = generateSchedule(teams, { season: next, start: cal.keyDates.regularSeasonStart, end: cal.keyDates.regularSeasonEnd, allStarGame: cal.keyDates.allStarGame,
        seed: deriveSeed(meta.saveSeed, 'schedule', next),
        cup: { groupStart: cal.keyDates.cupGroupStart, groupEnd: cal.keyDates.cupGroupEnd, knockoutStart: cal.keyDates.cupKnockoutStart, final: cal.keyDates.cupFinal } });
      save.db.insert(season).values({ season: next, phase: phaseAt(cal, cal.keyDates.trainingCampOpen) }).run();
      progressPickInventory(save);
      // Readiness has verified that the real reader reconstructs this authority exactly.
      save.db.insert(leagueFinancials).values(rolloverFinancialRow(fin)).run();
      save.db.insert(leagueCalendar).values({ season: next, phaseRanges: [...cal.phaseRanges, ...cal.subEvents].map(r => ({ phase: r.phase, start: r.start, end: r.end })), keyDates: { ...cal.keyDates } }).run();
      // O4: multi-row inserts in schedule order (same rows and rowids as one insert per game).
      const rows = schedule.map(g => ({ id: g.id, season: next, seasonType: 'REGULAR_SEASON' as const, date: g.date, homeTeamId: g.homeTeamId, awayTeamId: g.awayTeamId,
        neutralSite: false, status: 'SCHEDULED' as const, isPlayoffs: false, isCupGame: g.cup === true, userInvolved: g.homeTeamId === meta.userTeamId || g.awayTeamId === meta.userTeamId }));
      for (let i = 0; i < rows.length; i += 200) save.db.insert(game).values(rows.slice(i, i + 200)).run();
      {
        const st = save.db.select({ settings: saveMeta.settings }).from(saveMeta).get()!.settings;
        save.db.update(saveMeta).set({ settings: { ...st, scheduleSource: { kind: 'GENERATED_CUP', season: next, cupKnockout: 'PENDING' } } }).run();
      }
      save.db.update(saveMeta).set({ currentDate: cal.keyDates.trainingCampOpen, dayIndex: meta.dayIndex + diffDays(ctx.date as IsoDate, cal.keyDates.trainingCampOpen) }).run();
      // 1C5b2: verified producer pairs + U2 expectations from pre-increment state, re-certified after the actual increment.
      const nativeService = captureRolloverServiceHeads(save, s, cal.keyDates.trainingCampOpen);
      annualDevelopment(save, s, cal.keyDates.trainingCampOpen, meta.saveSeed, meta.settings);
      new SaveReader(save).captureOpeningRatings(next);
      enterRetiredCoaches(save, next);
      settleCoachContracts(save, cal.keyDates.trainingCampOpen);
      developCoaches(save, s); // after the meta date moves, so the user's inbox note is dated training camp
      recordRolloverServiceInTransaction(save, nativeService, s, cal.keyDates.trainingCampOpen);
      // Rollover reaches a real noon too. Annual service changes invalidate tracked offers first;
      // due responses then use the same expiry/continuity rules as ordinary simulated days.
      const extensionNoon = extensionClock(cal.keyDates.trainingCampOpen);
      if (hasDueExtensionOffers(save, extensionNoon.evidenceAsOf)) respondToExtensionOffersInTransaction(save, extensionNoon);
      processRecoveries(save, cal.keyDates.trainingCampOpen, true);
      reviewOwnerSeason(save, s, cal.keyDates.trainingCampOpen);
      const result = { season: s, nextSeason: next, applied: true, gamesScheduled: schedule.length };
      writeOffseasonSettings(save, o => ({ ...o, rollovers: { ...o.rollovers, [s]: result } }));
      recordEvents(save, [{ id: `${s}:ROLLOVER`, season: s, date: cal.keyDates.trainingCampOpen, kind: 'ROLLOVER', summary: `Started ${next}-${String(next + 1).slice(2)} with ${schedule.length} scheduled games; financial authority copied unchanged.` }]);
      save.db.insert(inboxMessage).values({ id: `rollover-${s}`, date: cal.keyDates.trainingCampOpen, category: 'LEAGUE', from: 'League office', subject: `${next}-${String(next + 1).slice(2)} training camp opens`,
        body: `${schedule.length} games scheduled. Prior seasons and draft results remain in your franchise history. ${fin.projected ? 'Financials and rookie scale retain their projection labels and saved provenance.' : 'Published financial authority retained.'}`,
        actions: [], read: false, resolved: false }).run();
      return result;
    }).immediate();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
}
