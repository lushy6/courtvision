import { ensureExtensionWindowsInTransaction } from '../contracts/extensionWindows.js';
import { deadlineReminderGate } from '../season/deadlineReminders.js';
import { settlePendingPickRightsInTransaction } from '../season/pickRights.js';
import { settleCoachContracts } from '../coaching/contracts.js';
import { recordAgencyFriction } from '../agencies/service.js';
import { buildLeagueCalendar, phaseAt } from '@nba/cba';
import { runExtensionDayBoundaryInTransaction } from '../contracts/extensionLifecycle.js';
import { isCpuExtensionGenerationDate, runCpuExtensionGenerationInTransaction } from '../contracts/cpuExtensions.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { addDays, diffDays, type IsoDate } from '@nba/core';
import { saveMeta, season, type SaveHandle } from '@nba/schema';
import { savedMetaColumns } from '../save/settingsMemo.js';
import { progressPickInventory } from '../save/pickInventory.js';
import { eq } from 'drizzle-orm';
import { resolveCpuRookieRights, type RookieOptions } from '../draft/rookies.js';
import { draftSelectionsComplete } from '../draft/service.js';
import { publishDraftRumors } from '../draft/rumors.js';
import { DraftActionError, simulateDraft } from '../draft/select.js';
import { ensureProjectedRookieScale, rookieScaleLabel } from '../save/financials.js';
import { ensureCapProjection, nextSeasonFinancials } from './financials.js';
import { cpuOffers } from './cpuFreeAgency.js';
import { starPursuit } from './starPursuit.js';
import { signingStateMemo } from './signingStateMemo.js';
import { expireContracts, respondToOffers } from './freeAgency.js';
import { buildMarketModel } from './market.js';
import { listOffseasonOptions, offseasonContext, resolveOptionDeadlines, seasonLabel, type OffseasonContext } from './options.js';
import { cpuOfferSheets, resolveOfferSheets, respondToOfferSheets, userMatchDecisionsDue } from './offerSheets.js';
import { respondToQualifyingOffers } from './qoAcceptance.js';
import { listQualifyingOffers, remindQualifyingOffers, resolveQoDeadline } from './qualifyingOffers.js';
import { recordEvents, type OffseasonEvent } from './store.js';
import { runCpuTradeOffseasonDay } from '../transactions/cpuTrades.js';
import { OffseasonError, type DraftReadinessProvider } from './types.js';

export type OffseasonAdvanceMode = 'day' | 'week' | 'milestone' | 'phase';
export const OFFSEASON_ADVANCE_MODES: readonly OffseasonAdvanceMode[] = ['day', 'week', 'milestone', 'phase'];

const AUTOMATION_PHASES: Partial<Record<OffseasonContext['phase'], string>> = {
  POST_FINALS_PRE_DRAFT: 'Pre-draft', DRAFT: 'Draft', PRE_FREE_AGENCY: 'Contract decisions',
  MORATORIUM: 'Free-agency moratorium', FREE_AGENCY_OPEN: 'Free agency', OFFSEASON_LATE: 'Late offseason',
};

export function offseasonPhaseAutomation(ctx: OffseasonContext) {
  const label = AUTOMATION_PHASES[ctx.phase];
  if (!ctx.seasonComplete || !ctx.userTeamId || !label) return null;
  const cal = buildLeagueCalendar(ctx.date < `${ctx.nextSeason}-07-01` ? ctx.season : ctx.nextSeason);
  const phase = cal.phaseRanges.find(range => range.phase === ctx.phase);
  if (!phase) return null;
  const target = ctx.phase === 'OFFSEASON_LATE' ? phase.end : addDays(phase.end, 1);
  return target > ctx.date ? { phase: ctx.phase, label, target } : null;
}

export function offseasonMilestones(ctx: Pick<OffseasonContext, 'season' | 'nextSeason' | 'date'>) {
  const current = buildLeagueCalendar(ctx.season).keyDates;
  const next = buildLeagueCalendar(ctx.nextSeason).keyDates;
  return [
    { label: 'Draft', date: current.draftNight1 },
    { label: 'Option deadline', date: current.optionDeadline },
    { label: 'Free agency negotiations open', date: next.capYearStart },
    { label: 'Moratorium ends; signings allowed', date: next.moratoriumEnd },
    { label: 'Training camp (needs the next season)', date: next.trainingCampOpen },
  ].filter(milestone => milestone.date > ctx.date);
}

export interface OffseasonAdvanceResult {
  from: string;
  to: string;
  daysAdvanced: number;
  stoppedReason: 'COMPLETED' | 'DRAFT_PENDING' | 'ROLLOVER_REQUIRED' | 'USER_DECISIONS_PENDING';
  stopDetail: string | null;
  events: OffseasonEvent[];
  draftPicksMade?: number;
}

/**
 * The offseason calendar inside the current season row. Each day is one IMMEDIATE transaction
 * that re-reads the save, fires that day's events and moves the date; a failure rolls back the
 * whole day. Events carry stable per-season ids, so a replayed day can never apply twice.
 *
 *  - any day: the next-season cap projection (drawn once) if no published figures exist
 *  - option deadlines: player/CPU decisions on the deadline, the user's undecided options lapse after it
 *  - after draft night: requires a complete draft (draft readiness callback), otherwise the calendar waits
 *  - July 1: contracts expire, free agents and cap holds are created, the MORATORIUM begins
 *  - from the end of the moratorium: free agents answer offers made on earlier days
 *  - training camp needs the next season row (D3 rollover), so the calendar stops before it
 */
export function advanceOffseason(save: SaveHandle, draft: DraftReadinessProvider, mode: OffseasonAdvanceMode, rookies: RookieOptions = {}, expectedPhase?: string): OffseasonAdvanceResult {
  if (!OFFSEASON_ADVANCE_MODES.includes(mode)) throw new OffseasonError(400, 'INVALID_REQUEST', `mode must be one of ${OFFSEASON_ADVANCE_MODES.join(', ')}`);
  const start = offseasonContext(save);
  if (!start.seasonComplete) throw new OffseasonError(409, 'SEASON_NOT_COMPLETE', `The ${seasonLabel(start.season)} season, including the Finals, is not finished.`);
  const automation = mode === 'phase' ? offseasonPhaseAutomation(start) : null;
  if (mode === 'phase' && (!automation || automation.phase !== expectedPhase)) {
    throw new OffseasonError(409, 'PHASE_CHANGED', 'This phase is no longer available for automation. Review the current offseason phase.');
  }
  const milestone = mode === 'milestone' ? offseasonMilestones(start)[0] : undefined;
  const target = automation?.target ?? milestone?.date;
  const days = target ? diffDays(start.date as IsoDate, target) : mode === 'week' ? 7 : 1;
  const events: OffseasonEvent[] = [];
  let stopped: OffseasonAdvanceResult['stoppedReason'] = 'COMPLETED';
  let stopDetail: string | null = null;
  let moved = 0;
  let draftPicksMade: number | undefined;
  const deadlineBlocked = deadlineReminderGate(save, start.date);
  for (let i = 0; i < days; i++) {
    if (deadlineBlocked(offseasonContext(save).date)) {
      stopped = 'USER_DECISIONS_PENDING';
      stopDetail = 'A contract deadline requires your review. Open Inbox to resolve it or explicitly dismiss the reminder.';
      break;
    }
    // Milestone skips stop even when clicked on a decision deadline. An explicit one-day advance can lapse it.
    if (!automation && (mode === 'milestone' || i > 0) && lapsesUserDecisions(save)) {
      stopped = 'USER_DECISIONS_PENDING';
      stopDetail = 'You have team options or qualifying offers due today. Decide them, or advance one day to let them lapse.';
      break;
    }
    // The user's own matching decision is never made for them: stop before any write rather than
    // let today's deadline pass undecided (applies to a single explicit day as well).
    const due = userMatchDecisionsDue(save);
    if (due.length) {
      stopped = 'USER_DECISIONS_PENDING';
      stopDetail = `${due.length} offer sheet${due.length === 1 ? '' : 's'} for your restricted free agents must be matched or declined today (deadline ${due.map(r => r.matchDeadline).sort()[0]}). The calendar will not decide for you.`;
      break;
    }
    if (i === 0 && automation?.phase === 'DRAFT' && !draftSelectionsComplete(draft(save, start.nextSeason), start.nextSeason)) {
      try {
        const result = simulateDraft(save, 'automate');
        draftPicksMade = result.made;
        if (result.stoppedReason !== 'COMPLETE') {
          stopped = 'DRAFT_PENDING';
          stopDetail = result.reason ?? 'Review the picks still pending in the Draft Room.';
          break;
        }
      } catch (error) {
        if (!(error instanceof DraftActionError)) throw error;
        if (error.statusCode === 503) throw new OffseasonError(503, 'SAVE_BUSY', error.message);
        stopped = 'DRAFT_PENDING';
        stopDetail = error.message;
        break;
      }
    }
    const outcome = advanceOneDay(save, draft, rookies, automation?.phase);
    if (typeof outcome === 'string') {
      stopped = outcome;
      stopDetail = outcome === 'DRAFT_PENDING'
        ? `The ${start.nextSeason} draft must be complete before the calendar moves past draft night.`
        : outcome === 'USER_DECISIONS_PENDING' ? 'Some contract decisions need your review before the calendar can advance.'
        : `Training camp begins with the ${seasonLabel(start.nextSeason)} season. Review readiness to start the next season.`;
      break;
    }
    events.push(...outcome);
    moved++;
    if (deadlineBlocked(offseasonContext(save).date)) {
      stopped = 'USER_DECISIONS_PENDING';
      stopDetail = 'A contract deadline requires your review. Open Inbox to resolve it or explicitly dismiss the reminder.';
      break;
    }
  }
  const to = offseasonContext(save).date;
  if (stopped === 'COMPLETED' && milestone?.date === to) stopDetail = `Reached the next milestone: ${milestone.label}.`;
  if (stopped === 'COMPLETED' && automation?.target === to) stopDetail = `${automation.label} automation complete.`;
  return { from: start.date, to, daysAdvanced: moved, stoppedReason: stopped, stopDetail, events,
    ...(draftPicksMade === undefined ? {} : { draftPicksMade }) };
}

const DRAFT_PENDING = Symbol('DRAFT_PENDING');
const AUTOMATION_DECISION_PENDING = Symbol('AUTOMATION_DECISION_PENDING');

type DayOutcome = OffseasonEvent[] | 'DRAFT_PENDING' | 'ROLLOVER_REQUIRED';

/** One offseason day's writes. Callers run it inside an IMMEDIATE transaction (committed or always rolled back). */
function runDay(save: SaveHandle, draft: DraftReadinessProvider, rookies: RookieOptions, automatedPhase?: OffseasonContext['phase'], preview = false): DayOutcome {
  const before = offseasonContext(save);
  if (!before.seasonComplete) throw new OffseasonError(409, 'SEASON_NOT_COMPLETE', 'The season is not finished.');
  const s = before.season;
  const cal = buildLeagueCalendar(s);
  const calNext = buildLeagueCalendar(s + 1);
  const d = addDays(before.date as IsoDate, 1);
  if (d >= calNext.keyDates.trainingCampOpen) return 'ROLLOVER_REQUIRED';

  const scheduledPhase = d <= cal.keyDates.capYearEnd ? phaseAt(cal, d) : phaseAt(calNext, d);
  // A Finals sweep can finish before the calendar's nominal playoff end date.
  // The persisted champion remains authoritative when moving into the offseason.
  const phase = scheduledPhase === 'PLAYOFFS' ? 'POST_FINALS_PRE_DRAFT' : scheduledPhase;
  const automated = automatedPhase === before.phase;
  const out: OffseasonEvent[] = [];
  if (automated && lapsesUserDecisions(save, before)) {
    const financials = nextSeasonFinancials(save, s + 1)?.lf ?? null;
    const model = buildMarketModel(save, s);
    out.push(...resolveOptionDeadlines(save, before, financials, model, { automateUser: true }),
      ...resolveQoDeadline(save, before, financials, model, true));
    if (lapsesUserDecisions(save, before)) throw AUTOMATION_DECISION_PENDING;
  }
  const meta = savedMetaColumns(save);
  // Publish the reached cap-year calendar before any due response reads that year at its noon.
  if (d === calNext.keyDates.capYearStart) ensureExtensionWindowsInTransaction(save,s+1,d);
  // Close extension continuity from yesterday's noon to today's BEFORE the date moves (begin requires the
  // saved day index to still be the from-day), and so before options, QOs, expiration and FA.
  runExtensionDayBoundaryInTransaction(save, { fromDate: before.date, toDate: d, fromDayIndex: meta.dayIndex, kind: 'offseason-day' });
  save.db.update(saveMeta).set({ currentDate: d, dayIndex: meta.dayIndex + 1 }).run();
  save.db.update(season).set({ phase }).where(eq(season.season, s)).run();
  if (d === cal.keyDates.draftNight1) settlePendingPickRightsInTransaction(save, s);
  if (d === calNext.keyDates.capYearStart) settleCoachContracts(save, d);
  progressPickInventory(save);
  if (!preview) publishDraftRumors(save, s, d, cal.keyDates);
  // P11-1: agency relationship receipts (idempotent; also assigns new draftees/prospects to agents).
  recordAgencyFriction(save, d);
  const ctx = offseasonContext(save);

  const projection = ensureCapProjection(save, ctx);
  if (projection) {
    const e = { id: `${s}:CAP_PROJECTION:${s + 1}`, season: s, date: d, kind: 'CAP_PROJECTION', summary: `Projected ${seasonLabel(s + 1)} cap $${projection.lf.cap.toLocaleString('en-US')} (growth ${(projection.growth * 100).toFixed(2)}%).` };
    recordEvents(save, [e]);
    out.push(e);
  }
  const scale = ensureProjectedRookieScale(save, s + 1);
  if (scale.created) {
    const e = { id: `${s}:ROOKIE_SCALE_PROJECTION:${s + 1}`, season: s, date: d, kind: 'ROOKIE_SCALE_PROJECTION',
      summary: `Persisted projected GAME rookie scale for ${seasonLabel(s + 1)}: ${rookieScaleLabel(scale.projection!)}; saved cap sources and rounding provenance.` };
    recordEvents(save, [e]);
    out.push(e);
  }
  // CPU extension generation at the start of this actual date (saved date/phase already moved, projections
  // ensured), before rookie rights, options, QOs, expiration, signings and trades. The last day before rollover
  // has no supported next-noon response, so it is excluded by policy (no orphan pending CPU offers).
  if (isCpuExtensionGenerationDate(d)) runCpuExtensionGenerationInTransaction(save, { clock: extensionClock(d), dayIndex: meta.dayIndex + 1, allowOffers: d !== addDays(calNext.keyDates.trainingCampOpen, -1) });
  // Resolve only CPU-held rights, using the same scale provider as the draft routes.
  // A draft blocker rolls the entire day back, including these nested writes.
  resolveCpuRookieRights(save, s + 1, { ...rookies, includeUser: automated && before.phase === 'DRAFT' });
  if (d > cal.keyDates.draftNight2) {
    if (!draftSelectionsComplete(draft(save, s + 1), s + 1)) throw DRAFT_PENDING;
  }
  const nsf = nextSeasonFinancials(save, s + 1);
  const model = buildMarketModel(save, s);
  const automateToday = automated && phase === automatedPhase;
  out.push(...resolveOptionDeadlines(save, ctx, nsf?.lf ?? null, model, { automateUser: automateToday }));
  remindQualifyingOffers(save, ctx);
  out.push(...resolveQoDeadline(save, ctx, nsf?.lf ?? null, model, automateToday));
  if (d >= calNext.keyDates.capYearStart) {
    const expired = expireContracts(save, ctx, nsf);
    recordEvents(save, expired);
    out.push(...expired);
  }
  // Prior teams decide yesterday's signed sheets, players answer proposals, then QO acceptance.
  out.push(...resolveOfferSheets(save, model));
  out.push(...respondToOfferSheets(save, model));
  out.push(...respondToQualifyingOffers(save, model));
  if (nsf && d >= calNext.keyDates.moratoriumEnd) out.push(...respondToOffers(save, ctx, nsf, d, model));
  // On the last offseason day no later day exists to answer a new offer (user ruling 2026-11-07),
  // so CPU teams make no new offers or offer sheets; anything still pending lapses at rollover.
  const lastDay = d === addDays(calNext.keyDates.trainingCampOpen, -1);
  // CPU front offices make offers after today's answers; players answer them on a later day.
  if (nsf && d >= calNext.keyDates.capYearStart && !lastDay) {
    // Only this transaction's adjacent CPU passes share books. Any write in the
    // fill pass invalidates them before star pursuit reads them; preview owns a
    // separate memo and runs in its original position after the actual day.
    const signing = signingStateMemo(save, s);
    cpuOffers(save, ctx, nsf, d, model, automateToday, signing);
    if (!preview) starPursuit(save, ctx, nsf, d, model, undefined, signing);
  }
  // The readiness preview skips star pursuit: it never throws (no blocker to report) and its writes are rolled back anyway.
  // CPU offer sheets after today's answers and roster offers; players answer them on a later day.
  if (!lastDay) cpuOfferSheets(save, model);
  // CPU-initiated trades after the draft and once free agency opens (trade AI slice 2; GAME windows).
  out.push(...runCpuTradeOffseasonDay(save, s, d));
  return out;
}

function advanceOneDay(save: SaveHandle, draft: DraftReadinessProvider, rookies: RookieOptions, automatedPhase?: OffseasonContext['phase']): DayOutcome | 'USER_DECISIONS_PENDING' {
  const run = save.sqlite.transaction((): DayOutcome => runDay(save, draft, rookies, automatedPhase));
  try {
    return run.immediate();
  } catch (error) {
    if (error === DRAFT_PENDING) return 'DRAFT_PENDING';
    if (error === AUTOMATION_DECISION_PENDING) return 'USER_DECISIONS_PENDING';
    if ((error as { code?: string }).code === 'SQLITE_BUSY') throw new OffseasonError(503, 'SAVE_BUSY', 'The save is busy with another change. Try again.');
    throw error;
  }
}

const PREVIEW_ROLLBACK = Symbol('PREVIEW_ROLLBACK');

export type OffseasonDayPreflight =
  | { ok: true; outcome: 'ADVANCES' | 'DRAFT_PENDING' | 'ROLLOVER_REQUIRED' }
  | {
    ok: false; code: string; reason: string;
    /** The write lock was held elsewhere (`SAVE_BUSY`): not a game blocker, ask again shortly. */
    retryable: boolean;
    /** A SQLite/infrastructure failure rather than a deterministic domain blocker. Never cached. */
    infrastructure: boolean;
  };

/**
 * The readiness probe's busy wait, in ms. The probe never queues behind another writer: an external
 * write lock returns `SAVE_BUSY` (retryable) at once instead of blocking the event loop for the
 * connection's normal 5 s `busy_timeout`. Real writes keep that normal timeout.
 */
export const PREFLIGHT_BUSY_TIMEOUT_MS = 0;
/** A rollback-only day can dirty more than SQLite's default 2 MiB cache (large saved histories).
 * Keep up to 64 MiB available during that trial so discarded pages need not spill to the WAL. */
const PREFLIGHT_CACHE_KIB = 64 * 1024;

let previewRuns = 0;
/** Test/diagnostic counter: how many day previews (`runDay` trials) this process has run. */
export function preflightPreviewCount(): number { return previewRuns; }

/**
 * The shared preflight behind `GET /api/offseason` readiness: runs exactly the day that
 * `POST /api/offseason/advance` would run (same `runDay`, same providers) inside an IMMEDIATE
 * transaction that is always rolled back, and reports whether it would throw. Readiness and advance
 * therefore cannot drift: any fail-closed condition that would make tomorrow throw is reported here
 * with its code and message. Writes nothing (every write is rolled back).
 *
 * For this probe only, the connection's `busy_timeout` drops to `PREFLIGHT_BUSY_TIMEOUT_MS` and is
 * restored in a `finally`, so a lock held by another connection fails fast as `SAVE_BUSY`.
 * Callers wanting memoization use `cachedPreflightOffseasonDay` (`readinessCache.ts`).
 */
export function preflightOffseasonDay(save: SaveHandle, draft: DraftReadinessProvider, rookies: RookieOptions = {}): OffseasonDayPreflight {
  let outcome: DayOutcome | undefined;
  const conn = save.sqlite;
  const normalTimeout = conn.pragma('busy_timeout', { simple: true }) as number;
  const normalCache = conn.pragma('main.cache_size', { simple: true }) as number;
  const pageSize = conn.pragma('main.page_size', { simple: true }) as number;
  const cacheBytes = normalCache < 0 ? -normalCache * 1024 : normalCache * pageSize;
  try {
    conn.pragma(`busy_timeout = ${PREFLIGHT_BUSY_TIMEOUT_MS}`);
    if (cacheBytes < PREFLIGHT_CACHE_KIB * 1024) conn.pragma(`main.cache_size = -${PREFLIGHT_CACHE_KIB}`);
    previewRuns++;
    conn.transaction(() => { outcome = runDay(save, draft, rookies, undefined, true); throw PREVIEW_ROLLBACK; }).immediate();
  } catch (error) {
    if (error === DRAFT_PENDING) return { ok: true, outcome: 'DRAFT_PENDING' };
    if (error !== PREVIEW_ROLLBACK) {
      const sqliteCode = (error as { code?: unknown }).code;
      if (sqliteCode === 'SQLITE_BUSY' || sqliteCode === 'SAVE_BUSY') return { ok: false, code: 'SAVE_BUSY', reason: 'The save is busy with another change. Retry in a moment.', retryable: true, infrastructure: true };
      const code = error instanceof OffseasonError ? error.code : 'OFFSEASON_DAY_FAILED';
      const infrastructure = typeof sqliteCode === 'string' && sqliteCode.startsWith('SQLITE_');
      return { ok: false, code, reason: error instanceof Error ? error.message : String(error), retryable: false, infrastructure };
    }
  } finally {
    conn.pragma(`main.cache_size = ${normalCache}`);
    conn.pragma(`busy_timeout = ${normalTimeout}`);
  }
  return { ok: true, outcome: typeof outcome === 'string' ? outcome : 'ADVANCES' };
}

/** Would moving one more day lapse a pending user team option or qualifying offer? Read-only. */
export function lapsesUserDecisions(save: SaveHandle, ctx: OffseasonContext = offseasonContext(save)): boolean {
  if (!ctx.userTeamId) return false;
  const tomorrow = addDays(ctx.date as IsoDate, 1);
  const options = listOffseasonOptions(save, ctx).some((o) => o.decider === 'USER' && o.status === 'PENDING' && o.optionType !== 'ETO' && o.deadline < tomorrow);
  return options || listQualifyingOffers(save, ctx).some((q) => q.status === 'PENDING' && q.deadline < tomorrow);
}
