import { buildLeagueCalendar, rosterLimitsOn } from '@nba/cba';
import { addDays, type IsoDate } from '@nba/core';
import { type SaveHandle } from '@nba/schema';
import { nextSeasonFinancials } from './financials.js';
import { freeAgencyView } from './freeAgency.js';
import { listOffseasonOptions, offseasonContext, seasonLabel, type OffseasonContext } from './options.js';
import { listQualifyingOffers } from './qualifyingOffers.js';
import { incomingOfferSheets, userMatchDecisionsDue } from './offerSheets.js';
import { offseasonSettings } from './store.js';
import { seasonTaxView } from './seasonTaxAssessment.js';
import { qualifyingOfferConventionDate } from './qoDeadline.js';
import { readRosterCounts } from '../save/rosterCounts.js';
import { SaveReader } from '../save/readModel.js';
import { draftReadiness, draftSelectionsComplete } from '../draft/service.js';
import type { RookieOptions } from '../draft/rookies.js';
import { cachedPreflightOffseasonDay } from './readinessCache.js';
import { offseasonMilestones, offseasonPhaseAutomation } from './calendar.js';
import type {
  DraftReadiness,
  DraftReadinessProvider,
  OffseasonBlocker,
  OffseasonCalendarDto,
  OffseasonDto,
  OffseasonOptionDto,
  OffseasonReadiness,
} from './types.js';

export type { DraftReadiness, OffseasonBlocker, OffseasonReadiness } from './types.js';

/**
 * Explicit unavailable dependency for callers that cannot read draft state. Always fails closed.
 */
export const unavailableDraftReadiness: DraftReadinessProvider = (_save, year) => ({ year, complete: false, unresolvedPickIds: [] });

const UNRESOLVED = new Set(['PENDING', 'DEADLINE_PASSED', 'OUTCOME_NOT_RECORDED']);

function readiness(save: SaveHandle, draft: DraftReadiness, ctx: OffseasonContext, options: OffseasonOptionDto[]): OffseasonReadiness {
  const { season: s, nextSeason: next } = ctx;
  const blockers: OffseasonBlocker[] = [];
  if (!ctx.seasonComplete) blockers.push({ code: 'SEASON_NOT_COMPLETE', detail: `The ${seasonLabel(s)} season, including the Finals, is not finished.` });

  if (draft.year !== next) blockers.push({ code: 'DRAFT_YEAR_MISMATCH', detail: `Draft status was reported for ${draft.year}; the ${next} draft is required.` });
  else if (draft.pendingRookieContracts) {
    const count = draft.pendingRookieContracts;
    blockers.push({ code: 'ROOKIE_CONTRACTS_PENDING',
      detail: `${count} first-round rookie ${count === 1 ? 'contract needs' : 'contracts need'} a decision before next season. Other teams handle their rookies as the calendar advances.` });
  }
  else if (!draft.complete) {
    blockers.push(draft.unresolvedPickIds.length
      ? { code: 'DRAFT_INCOMPLETE', detail: `${draft.unresolvedPickIds.length} pick(s) in the ${next} draft are still unresolved.` }
      : { code: 'DRAFT_UNAVAILABLE', detail: `The ${next} draft cannot be confirmed complete. Check the Draft room for missing class, pick inventory or rookie rights.` });
  }

  if (!nextSeasonFinancials(save, next)) {
    blockers.push({ code: 'NEXT_SEASON_FINANCIALS_MISSING', detail: `The ${seasonLabel(next)} salary cap, tax and apron figures are not in this save yet. A seeded projection is drawn once when the offseason calendar first advances.` });
  }

  const held = offseasonSettings(save).qoHeld?.[next] ?? [];
  if (held.length) {
    blockers.push({ code: 'QUALIFYING_OFFERS_UNAVAILABLE', detail: `${held.length} restricted free agent(s) received a qualifying offer. As the calendar advances, each player may accept a supported saved tender or sign an offer sheet that the prior team matches or declines. On ${qualifyingOfferConventionDate(next)} (the earlier of October 1 and the final offseason day), a player still unsigned with no signed sheet accepts the one-year QO (user-approved game convention, not a CBA rule). Rights stay held only when acceptance evidence is unsupported or the acceptance cannot legally be signed.` });
    // Name each held player whose latest acceptance attempt failed, with its reason (e.g. full two-way slots).
    for (const pid of [...held].sort()) {
      const r = offseasonSettings(save).qoPlayerResponses?.[`${next}:${pid}`];
      if (r?.status === 'UNAVAILABLE') blockers.push({ code: 'QUALIFYING_OFFER_ACCEPTANCE_BLOCKED', entityId: pid, detail: `${pid} (${r.date}): ${r.reason}` });
    }
  }
  for (const r of incomingOfferSheets(save, ctx)) {
    blockers.push({ code: 'OFFER_SHEET_MATCH_DECISION', entityId: r.sheetId, detail: `${r.playerName} signed an offer sheet from the ${r.offeringTeamName}: match or decline by the end of ${r.matchDeadline}${r.dueToday ? ' (due today; the calendar is blocked until you decide)' : ''}.` });
  }

  for (const o of options.filter((x) => x.teamId === ctx.userTeamId && UNRESOLVED.has(x.status))) {
    const code = o.status === 'OUTCOME_NOT_RECORDED' ? 'OPTION_OUTCOME_NOT_RECORDED'
      : o.status === 'DEADLINE_PASSED' ? 'OPTION_DEADLINE_PASSED'
      : o.decider === 'PLAYER' ? 'PLAYER_OPTION_PENDING' : 'TEAM_OPTION_PENDING';
    const what = o.decider === 'PLAYER' ? 'player option' : 'team option';
    blockers.push({ code, entityId: o.contractYearId, detail: `${o.playerName} (${seasonLabel(o.season)} ${what}, ${o.deadline}): ${o.note ?? 'awaiting your decision.'}` });
  }
  for (const q of listQualifyingOffers(save, ctx).filter((x) => x.status === 'PENDING')) {
    blockers.push({ code: 'QUALIFYING_OFFER_PENDING', entityId: q.playerId, detail: `${q.name}: ${q.unavailableReason ? q.unavailableReason + ' You can decline, or let the decision lapse' : 'tender or decline a qualifying offer'} by ${q.deadline}. Undecided players are not tendered and become unrestricted free agents.` });
  }
  const elsewhere = options.filter((x) => x.teamId !== ctx.userTeamId && UNRESOLVED.has(x.status));
  if (elsewhere.length) {
    const player = elsewhere.filter((x) => x.decider === 'PLAYER').length;
    blockers.push({ code: 'LEAGUE_OPTIONS_PENDING', detail: `${elsewhere.length} option(s) on other teams are unresolved (${player} held by players, ${elsewhere.length - player} by front offices). Players and front offices decide on each deadline as the offseason calendar advances.` });
  }

  // B's offseason maximum is aggregate, including two-ways.
  const max = rosterLimitsOn(buildLeagueCalendar(next), buildLeagueCalendar(next).keyDates.capYearStart).totalMax;
  const counts = readRosterCounts(save, next).counts;
  for (const [teamId, count] of [...counts].sort()) {
    const n = count.standard + count.twoWay;
    if (n > max) blockers.push({ code: 'ROSTER_OVER_OFFSEASON_MAX', entityId: teamId, detail: `${teamId} has ${n} total contracts for ${seasonLabel(next)} (offseason maximum ${max}, including two-ways).` });
  }
  return { season: s, nextSeason: next, canStartNextSeason: blockers.length === 0, blockers };
}

/** Read-only. Never generates, decides or signs anything. */
export function offseasonReadiness(save: SaveHandle, draft: DraftReadiness): OffseasonReadiness {
  const ctx = offseasonContext(save);
  return readiness(save, draft, ctx, listOffseasonOptions(save, ctx));
}

export function offseasonView(save: SaveHandle, draftProvider: DraftReadinessProvider = draftReadiness, rookies: RookieOptions = {}): OffseasonDto {
  const ctx = offseasonContext(save);
  const options = listOffseasonOptions(save, ctx);
  const league = options.filter((o) => o.teamId !== ctx.userTeamId);
  const qualifying = listQualifyingOffers(save, ctx);
  const ratings = new SaveReader(save).publicRatings(qualifying.map((offer) => offer.playerId));
  return {
    season: ctx.season, nextSeason: ctx.nextSeason, date: ctx.date, phase: ctx.phase, userTeamId: ctx.userTeamId, decisionWindow: ctx.window,
    readiness: readiness(save, draftProvider(save, ctx.nextSeason), ctx, options),
    userOptions: options.filter((o) => o.teamId === ctx.userTeamId),
    leagueOptions: league,
    leagueSummary: {
      pending: league.filter((o) => o.status === 'PENDING').length,
      exercised: league.filter((o) => o.status === 'EXERCISED').length,
      declined: league.filter((o) => o.status === 'DECLINED').length,
      unresolved: league.filter((o) => o.status === 'DEADLINE_PASSED' || o.status === 'OUTCOME_NOT_RECORDED').length,
    },
    calendar: calendarView(save, ctx, draftProvider, rookies),
    qualifyingOffers: qualifying.map((offer) => ({ ...offer, overall: ratings.get(offer.playerId)?.overall ?? null })),
    freeAgency: freeAgencyView(save, ctx),
    seasonTax: seasonTaxView(save, ctx.season, ctx.userTeamId),
  };
}

/** Whether the offseason calendar can move one more day, and the dates ahead. Writes nothing (the day preflight always rolls back). */
function calendarView(save: SaveHandle, ctx: OffseasonContext, draftProvider: DraftReadinessProvider, rookies: RookieOptions): OffseasonCalendarDto {
  const cal = buildLeagueCalendar(ctx.season).keyDates;
  const calNext = buildLeagueCalendar(ctx.nextSeason).keyDates;
  const keyDates = offseasonMilestones(ctx);
  const d = addDays(ctx.date as IsoDate, 1);
  const draft = d > cal.draftNight2 ? draftProvider(save, ctx.nextSeason) : null;
  const stop = !ctx.seasonComplete ? { code: 'SEASON_NOT_COMPLETE', reason: `The ${seasonLabel(ctx.season)} season, including the Finals, is not finished.` }
    : draft && !draftSelectionsComplete(draft, ctx.nextSeason) ? { code: 'DRAFT_PENDING', reason: `The ${ctx.nextSeason} draft must be complete before the calendar moves past draft night.` }
    : d >= calNext.trainingCampOpen ? { code: 'ROLLOVER_REQUIRED', reason: `Training camp belongs to the ${seasonLabel(ctx.nextSeason)} season. Resolve the readiness checklist, then start the next season.` }
    : userMatchDecisionsDue(save, ctx).length ? { code: 'OFFER_SHEET_MATCH_DUE', reason: 'Match or decline the offer sheets for your restricted free agents due today. The calendar will not decide for you.' }
    : null;
  // The shared preflight: tomorrow is run exactly as POST /advance would run it, then rolled back.
  // Memoized per connection on (date, total_changes, data_version); the cheap gates above stay live.
  const preflight = stop ? null : cachedPreflightOffseasonDay(save, draftProvider, rookies);
  // A write lock held elsewhere is not a game blocker: say "busy, retry", not "cannot advance".
  const busy = preflight && !preflight.ok && preflight.retryable;
  const blocked = stop ?? (preflight && !preflight.ok
    ? { code: preflight.code, reason: busy ? preflight.reason : `The calendar cannot advance to ${d}: ${preflight.reason}` } : null);
  return { canAdvance: blocked === null, reason: blocked?.reason ?? null, blockerCode: blocked?.code ?? null,
    retryable: !!busy, keyDates, automation: offseasonPhaseAutomation(ctx) };
}
