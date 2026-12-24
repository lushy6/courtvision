import { savedMetaColumnsIfAny, savedMetaRow, savedSettings, savedSettingsIfAny, updateSettingsNamespace } from '../save/settingsMemo.js';
import { captureExceptionProrationBalances } from '../roster/exceptionProration.js';
import { runCoachingAdjustmentWeek } from '../coaching/adjustments/week.js';
import { isTacticalLever } from '../coaching/adjustments/state.js';
import { runSeasonAwardsDayBoundaryInTransaction } from '../awards/seasonAwards.js';
import { deadlineReminderGate } from './deadlineReminders.js';
import { recordCoachDecision } from '../coaching/decisions.js';
import { loadDelegation } from '../coaching/delegation.js';
import { clutchPointsByPlayer } from '../awards/extraAwards.js';
import { atmosphereEnv } from './atmosphere.js';
import { coachPerkEnv, recordDevelopmentMilestone, settleCoachProgression, teamPerkTiers, trainingPerkSpeed } from '../coaching/progression.js';
import type { CoachPerkTiers } from '@nba/engine';
import { buildLeagueCalendar, phaseAt } from '@nba/cba';
import { runExtensionDayBoundaryInTransaction } from '../contracts/extensionLifecycle.js';
import { isCpuExtensionGenerationDate, runCpuExtensionGenerationInTransaction } from '../contracts/cpuExtensions.js';
import { extensionClock } from '../contracts/extensionClock.js';
import { addDays, deriveSeed, diffDays, Rng, type IsoDate } from '@nba/core';
import { badgeOf, badgeProgress, developmentGrowthMultiplier, displayOverall, effectiveMpg, focusedGrowth, MENTOR_KEYS, MENTOR_MAX_GAIN, MENTOR_WEEKLY_SHARE, PRACTICE_EFFECTS, progressTick, stochasticRound, type AttrValues, type DevelopmentContext } from '@nba/dev';
import { importedRealizationLookup } from '../development/calibration.js';
import { activeMentorPairs, creditGLeagueWeek, gLeagueAssignments, practiceFreshness, practiceLevels } from '../development/programs.js';
import { developmentSettings, writeDevelopmentSettings } from '../development/store.js';
import { ensureCpuTrainingPlans, recordTrainingWeek, TARGETED_TRAINING_BASELINE_FACTOR, trainingCoachRating, weeklyTrainingGrowth } from '../development/training.js';
import { recordOwnerDeadline } from '../franchise/ownerMandates.js';
import { runTeamChemistryWeek } from '../chemistry/service.js';
import { recordAgencyFriction } from '../agencies/service.js';
import { evaluateStarTradeDemands } from '../demands/service.js';
import { GAME_ENGINE_VERSION, simulateGame, type GameResult, type GameSimInput } from '@nba/engine';
import {
  game,
  inboxMessage,
  person,
  player,
  playerAttributes,
  playerGameLog,
  rosterSlot,
  saveMeta,
  season,
  team,
  teamGameLog,
  type SaveHandle,
} from '@nba/schema';
import { ATTRIBUTE_KEYS, type AttributeKey } from '@nba/schema/enums';
import { and, asc, eq, gte, or, sql } from 'drizzle-orm';
import type { AdvanceProgressDto, AdvanceResultDto } from '../api/types.js';
import { ageOn, progressionAgeFallback, SaveReader } from '../save/readModel.js';
import { buildTeamSnapshot, ExhibitionError, loadSnapshotContext, type SnapshotOptions } from '../save/exhibition.js';
import { gameSides, planningCache } from '../coaching/matchupPlan.js';
import { ensureInjuryRecords, processRecoveries, rollGameInjuries, type GameInjuryReport } from './health.js';
import { championId, isPlayIn, progressPostseason, ROUND_LABEL, seriesLine, type PlayoffRound } from './postseason.js';
import { gameSettings } from '../save/gameSettings.js';
import { generateSchedule, type ScheduledGame } from './schedule.js';
import { buildOfficialSeason, readOfficialSchedule, type ScheduleSourceSetting } from './officialSchedule.js';
import { applyPlayoffDynamics, playoffContext } from './playoffDynamics.js';
import { progressCup } from './cup.js';
import { progressDraftLottery } from './lottery.js';
import { resolveFirstRoundRights } from './pickRights.js';
import { progressDraftClass } from '../draft/service.js';
import { publishDraftRumors } from '../draft/rumors.js';
import { captureSeasonCloseBooks } from '../offseason/seasonCloseBooks.js';
import { resolveRookieOptionDeadlineInTransaction } from '../offseason/options.js';
import { captureLastRegularSeasonGameBooks } from '../offseason/lastRegularSeasonGameBooks.js';
import { persistNextSeasonAuthority, persistSeasonStartAuthority } from './nextSeasonAuthority.js';
import { saveSimInput } from './replay.js';
import { recordGameStats } from '../stats/seasonStats.js';
import { expireCpuOffers, runCpuTradeDay } from '../transactions/cpuTrades.js';
import { worldService } from '../world/service.js';
import { progressPickInventory } from '../save/pickInventory.js';
import { ActiveListBlockedError, dayFacts, recordConventionCoverage, recordDutyDay, recordUsageCoverage, resolveGameLists, writeRosterReceipts, type LiveListLock } from './activeLists.js';

function progressDraftEvents(save: SaveHandle, date: string, calendar: ReturnType<typeof buildLeagueCalendar>): void {
  progressDraftLottery(save, date);
  resolveFirstRoundRights(save, date);
  publishDraftRumors(save, calendar.season, date, calendar.keyDates);
}

/**
 * The day loop (MASTER_SPEC §3.3 "advance"): `currentDate` is the next day to be played. Advancing
 * a day plays every scheduled game on that date, persists results, runs the weekly development tick,
 * updates the phase and posts inbox messages, then moves the date forward.
 */

export type AdvanceMode = 'day' | 'week' | 'next-game' | 'month' | 'next-event' | 'date';

/** B4: the next league event the "to next event" advance stops on (the morning of that date, before its games). */
import { nextSeasonEvent } from './nextEvent.js';
import { expireDatedTenDays } from '../roster/tenDayExpiry.js';
import { hardshipAlerts } from '../roster/hardshipAlerts.js';
import { cpuHardshipSignings } from '../roster/hardshipCpu.js';
import { runCpuRosterDay } from '../roster/cpuRoster.js';
import { answerNegotiatedConversions } from '../roster/twoWayNegotiation.js';
import { evaluateContractPromises } from '../contracts/contractPromises.js';
import { ensureAllStarEvent } from '../allStar/event.js';
import { processAllStar } from '../allStar/selection.js';
import { processAllStarGame } from '../allStar/game.js';
export { nextSeasonEvent };

export interface LiveGameCommit {
  gameId: string;
  /** The calendar date the live session was started on; the commit is refused on any other date. */
  date: IsoDate;
  result: GameResult;
  input: GameSimInput;
  /** Set by `playDay` when the live result is written; a commit that never consumes it rolls back. */
  consumed?: boolean;
  /**
   * Exact official list versions resolved at live start (Task 4A). Re-resolved under the writer lock at
   * commit; any difference (roster, contract, health, usage, saved choice) rejects the whole day.
   */
  lists?: LiveListLock[];
}

/** The live session no longer matches the save (date moved, game already played, or never on this day). */
export class LiveGameStaleError extends Error {
  readonly code = 'LIVE_SESSION_STALE' as const;
  constructor(message: string) {
    super(message);
    this.name = 'LiveGameStaleError';
  }
}

export interface AdvanceResult extends AdvanceResultDto {
  from: IsoDate;
  to: IsoDate;
  daysAdvanced: number;
  gamesPlayed: number;
  userGames: { gameId: string; date: IsoDate; home: string; away: string; homeScore: number; awayScore: number }[];
}

/** Share of a season's development per weekly in-season tick (35% over ~25 weeks; R1 §2.4). */
const WEEKLY_SHARE = 0.35 / 25;

function meta(save: SaveHandle) {
  const m = savedMetaRow(save);
  const s = save.db.select().from(season).orderBy(asc(season.season)).all().at(-1)!;
  return { ...m, season: s.season };
}

/** Create the regular-season schedule if this save has none (new saves and saves from older builds). */
export function ensureSchedule(save: SaveHandle, opts: { schedulePath?: string } = {}): number {
  const { season: s, saveSeed, currentDate, settings } = meta(save);
  const existing = save.db.select({ n: sql<number>`count(*)` }).from(game).where(eq(game.season, s)).get()!.n;
  if (existing > 0) return 0;
  const cal = buildLeagueCalendar(s);
  const teams = save.db.select().from(team).all();
  // P11-5: a save created with the official schedule uses it for that season (checksum must still match);
  // any problem falls back to the generated schedule and is recorded, never half-applied.
  const wanted = (settings as { scheduleSource?: ScheduleSourceSetting } | null)?.scheduleSource;
  let official: { games: ScheduledGame[]; filled: number; cupKnockout?: boolean } | undefined;
  let fallbackReason: string | undefined;
  if (wanted?.kind === 'OFFICIAL' && wanted.season === s) {
    // No default path here: paths.ts is not bundle-safe (desktop backend), so callers pass the file.
    const file = opts.schedulePath ? readOfficialSchedule(opts.schedulePath) : undefined;
    if (!file || file.gamesSha256 !== wanted.gamesSha256) fallbackReason = 'Official schedule file missing or changed since the save was created.';
    else {
      try {
        official = buildOfficialSeason(file, teams, { season: s, start: cal.keyDates.regularSeasonStart, end: cal.keyDates.regularSeasonEnd,
          cupKnockoutStart: cal.keyDates.cupKnockoutStart, cupFinal: cal.keyDates.cupFinal, seed: deriveSeed(saveSeed, 'schedule-fill', s), cupKnockout: true });
      } catch (e) { fallbackReason = `Official schedule failed validation: ${(e as Error).message}`; }
    }
  }
  // Small custom leagues and isolated route fixtures cannot form six groups of five.
  const withCup = teams.length === 30;
  const schedule = official?.games ?? generateSchedule(teams, {
    season: s,
    start: cal.keyDates.regularSeasonStart,
    end: cal.keyDates.regularSeasonEnd,
    allStarGame: cal.keyDates.allStarGame,
    seed: deriveSeed(saveSeed, 'schedule', s),
    ...(withCup ? { cup: { groupStart: cal.keyDates.cupGroupStart, groupEnd: cal.keyDates.cupGroupEnd, knockoutStart: cal.keyDates.cupKnockoutStart, final: cal.keyDates.cupFinal } } : {}),
  });
  save.sqlite.transaction(() => {
    {
      const fresh = savedSettings(save) as Record<string, unknown>;
      const scheduleSource = official ? { ...wanted, filled: official.filled, ...(official.cupKnockout ? { cupKnockout: 'PENDING' } : {}) }
        : { ...(fallbackReason ? wanted : {}), kind: fallbackReason ? 'GENERATED_FALLBACK' : withCup ? 'GENERATED_CUP' : 'GENERATED', season: s,
          ...(withCup ? { cupKnockout: 'PENDING' } : {}), ...(fallbackReason ? { fallbackReason } : {}) };
      save.db.update(saveMeta).set({ settings: { ...fresh, scheduleSource } }).run();
    }
    for (const g of schedule) {
      save.db.insert(game).values({
        id: g.id, season: s, seasonType: 'REGULAR_SEASON', date: g.date, homeTeamId: g.homeTeamId, awayTeamId: g.awayTeamId,
        neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: g.cup === true, userInvolved: false,
      }).run();
    }
    // Task 4A coverage boundary: this save plays the whole season from its opener (catch-up included), so its
    // own list receipts are complete SIMULATED evidence; imported two-way counts are never added on top.
    recordUsageCoverage(save, s, currentDate as IsoDate);
  })();
  return schedule.length;
}

/**
 * New saves start mid-season (the import's as-of date): play the games scheduled before it so
 * standings and stats exist, without posting inbox messages for them.
 */
export function catchUpToCurrentDate(save: SaveHandle): number {
  const { season: s, currentDate } = meta(save);
  const cal = buildLeagueCalendar(s);
  let played = 0;
  for (let d = cal.keyDates.regularSeasonStart; d < currentDate; d = addDays(d, 1)) played += playDay(save, d, { quiet: true, developmentTick: false });
  return played;
}

/** Schedule + catch-up; safe to call on every server start. */
export function initializeSeason(save: SaveHandle, opts: { schedulePath?: string } = {}): void {
  progressPickInventory(save);
  if (ensureSchedule(save, opts) > 0) catchUpToCurrentDate(save);
  ensureInjuryRecords(save);
  const { season, currentDate } = meta(save);
  progressDraftEvents(save, currentDate, buildLeagueCalendar(season));
}

interface DayOptions {
  quiet: boolean;
  developmentTick: boolean;
  captureLastGameBooks?: boolean;
  onInjuryReport?: (report: GameInjuryReport) => void;
}

/** Plays all scheduled games on `date`. Returns the number of games played. */
export function playDay(save: SaveHandle, date: IsoDate, opts: DayOptions, liveGame?: LiveGameCommit): number {
  const played = save.sqlite.transaction(() => {
    const { saveSeed, userTeamId, season: s } = meta(save);
    // GAME_CONVENTION: live snapshots retain pre-recovery health. Revalidate that same health
    // under commit's writer lock, while still refreshing contracts, choices and usage per game.
    const liveHealth = liveGame ? new Map(save.db.select({ id: player.personId, status: player.injuryStatus }).from(player).all().map((p) => [p.id, p.status])) : undefined;
    // Catch-up (quiet) replays games before the import date: keep the imported injury report as is.
    if (!opts.quiet) processRecoveries(save, date, false);
    // Plan 1A: dated 10-day terms (hardship included) end the day after their last day, on every processed date.
    hardshipAlerts(save, date, expireDatedTenDays(save, date));
    // Plan 1A: bounded CPU hardship fill, same gates as the user (replayed days never sign twice).
    if (!opts.quiet) cpuHardshipSignings(save, date);
    // Plan 1B: the player answers negotiated two-way replacement offers made on an earlier day.
    if (!opts.quiet) answerNegotiatedConversions(save, date);
    // Plan 2 step 2: resolve contract minutes promises whose window is complete (or interrupted), once each.
    if (!opts.quiet) evaluateContractPromises(save, date);
    // All-Star 3A: selections on selection day; availability and replacements at the roster lock (once each).
    if (!opts.quiet) processAllStar(save, date as IsoDate);
    // All-Star 3B: freeze event-only rosters at the lock; play the seeded showcase on game day (no league-table writes).
    if (!opts.quiet) processAllStarGame(save, date as IsoDate);
    // Task 4A5: a save with no coverage row (pre-4A / migrated) seeds two-way usage by GAME_CONVENTION from today.
    recordConventionCoverage(save, s, date);
    // Task 4A: duty-list evidence is kept for every processed date, game-free ones included.
    const facts = dayFacts(save, s, date);
    recordDutyDay(save, facts);
    // P11-3: schedules Cup knockout and backfill games (today's included) once their participants are known.
    progressCup(save, s, date);
    const games = save.db.select().from(game).where(and(eq(game.date, date), eq(game.status, 'SCHEDULED'))).all();
    if (games.length === 0) return 0;
    const ctx = loadSnapshotContext(save, date);
    const yesterday = addDays(date, -1);
    const playedYesterday = new Set(
      save.db.select().from(game).where(and(eq(game.date, yesterday), eq(game.status, 'FINAL'))).all().flatMap((g) => [g.homeTeamId, g.awayTeamId]),
    );
    const names = new Map(save.db.select().from(team).all().map((t) => [t.id, t]));
    const practice = practiceLevels(save);
    // COACH-4: perk tiers read once per day from persisted progression, never per possession.
    const perkTiers = teamPerkTiers(save);
    const planning = planningCache(save, s);
    for (const g of games) {
      if (opts.captureLastGameBooks) captureLastRegularSeasonGameBooks(save, g.id, date);
      let result: GameResult;
      let input: GameSimInput;
      const isLive = liveGame !== undefined && g.id === liveGame.gameId;
      // Task 4A: both official lists, resolved inside this writer transaction before simulation.
      let lists: ReturnType<typeof resolveGameLists>;
      try {
        lists = resolveGameLists(save, isLive && liveHealth ? { ...facts, injuryStatuses: liveHealth } : facts, g);
      } catch (error) {
        if (isLive && error instanceof ActiveListBlockedError) throw new LiveGameStaleError(`Live game ${g.id} can no longer be committed: ${error.message}`);
        throw error;
      }
      if (isLive) {
        const locked = new Map((liveGame.lists ?? []).map((l) => [l.teamId, l.version]));
        const stale = lists && [lists.home, lists.away].some((side) => locked.get(side.ctx.teamId) !== side.version);
        if (stale) throw new LiveGameStaleError(`Live game ${g.id}: an official Active List changed since tipoff (roster, contract, health, usage or saved choice); nothing was written.`);
        result = liveGame.result;
        input = liveGame.input;
        liveGame.consumed = true;
      } else {
        const seed = deriveSeed(saveSeed, 'game', g.id);
        const pool = (id: string) => (lists ? { official: { playingIds: (id === g.homeTeamId ? lists.home : lists.away).plan.playingEligibleIds } } : {});
        // Phase 6 practice load: NORMAL keeps 100 / 92 (back-to-back); LIGHT and HEAVY shift it a little.
        const po = playoffContext(save, g);
        const snap = (id: string, gameOverlay?: SnapshotOptions['gameOverlay']) => applyPlayoffDynamics(save, buildTeamSnapshot(save, id, { ctx, freshness: practiceFreshness(practice(id), playedYesterday.has(id)), ...pool(id), ...(gameOverlay ? { gameOverlay } : {}) }), po);
        const sides = gameSides(save, g, userTeamId, snap, planning);
        input = {
          gameId: g.id,
          engineVersion: GAME_ENGINE_VERSION,
          gameSeed: seed,
          home: sides.home,
          away: sides.away,
          env: { homeCourtAdvantage: 0.02, fatigueRate: gameSettings(savedSettingsIfAny(save)).fatigueRate, ...(po ? { playoffs: true } : {}), ...atmosphereEnv(save, g.homeTeamId, g.awayTeamId, g.date), ...coachPerkEnv(perkTiers, g.homeTeamId, g.awayTeamId, po?.gameNumber ?? null), ...sides.env },
        };
        result = simulateGame(input, { sink: 'stats', seed });
      }
      const involved = userTeamId !== null && (g.homeTeamId === userTeamId || g.awayTeamId === userTeamId);
      writeResult(save, s, g.id, result, involved, input);
      if (!opts.quiet && g.isPlayoffs && g.seriesId) for (const plan of [input.home, input.away])
        recordCoachDecision(save, { teamId: plan.id, season: s, date, kind: 'PLAYOFF', gameId: g.id, seriesId: g.seriesId, plan });
      // Same transaction as FINAL/input/logs: immutable list receipts and usage charges (designation, not minutes).
      if (lists) writeRosterReceipts(save, g, facts, lists, result);
      if (!opts.quiet) rollGameInjuries(save, date, g.id, result, playedYesterday, false, opts.onInjuryReport);
      if (involved && !opts.quiet) {
        const userHome = g.homeTeamId === userTeamId;
        const us = userHome ? result.box.homeScore : result.box.awayScore;
        const them = userHome ? result.box.awayScore : result.box.homeScore;
        const opp = names.get(userHome ? g.awayTeamId : g.homeTeamId)!;
        const won = us > them;
        const round = g.seriesId ? (g.seriesId.split('-')[1] as string) : null;
        // League Cup knockout games share the series id shape (`2026-CUP_QF-E1`) but are not playoff games.
        const cupLabel: Record<string, string> = { CUP_QF: 'League Cup quarterfinal · ', CUP_SF: 'League Cup semifinal · ', CUP_FINAL: 'League Cup Championship · ' };
        const tag = round === null ? '' : cupLabel[round] ?? (isPlayIn(round) ? 'Play-In · ' : `${ROUND_LABEL[round as PlayoffRound] ?? 'Playoffs'}, Game ${g.gameNumberInSeries} · `);
        save.db.insert(inboxMessage).values({
          id: `result-${g.id}`, date, category: 'MEDIA', from: 'Game recap',
          subject: `${tag}${won ? 'Win' : 'Loss'} ${userHome ? 'vs' : 'at'} ${opp.city} ${opp.name}, ${us}–${them}${result.periods > 4 ? ` (${result.periods === 5 ? 'OT' : `${result.periods - 4}OT`})` : ''}`,
          body: recapBody(save, s, userTeamId, opp, result, us, them, g.seriesId ? (id) => names.get(id)!.name : null, g.seriesId),
          actions: [{ id: 'box', label: 'Box score', kind: 'OPEN_GAME', payload: { gameId: g.id } }], read: false, resolved: false,
        }).run();
      }
    }
    return games.length;
  })();
  if (played > 0 && opts.developmentTick) developmentTick(save, date);
  if (!opts.quiet && opts.developmentTick) {
    const { userTeamId, season: s } = meta(save);
    if (userTeamId && loadDelegation(save, userTeamId).mode !== 'NO_COACH_CONTROL') {
      const plan = buildTeamSnapshot(save, userTeamId, { ctx: loadSnapshotContext(save, date) });
      recordCoachDecision(save, { teamId: userTeamId, season: s, date, kind: 'WEEKLY', plan });
    }
  }
  return played;
}

/** A short newspaper-style recap: result framing, the season record, both teams' top scorers, shooting. */
function recapBody(
  save: SaveHandle, s: number, userTeamId: string, opp: { id: string; city: string; name: string }, r: GameResult, us: number, them: number,
  teamName: ((id: string) => string) | null, seriesId: string | null,
): string {
  const margin = us - them;
  const won = margin > 0;
  const finals = save.db.select().from(game)
    .where(and(eq(game.season, s), eq(game.status, 'FINAL'), eq(game.seasonType, 'REGULAR_SEASON'), sql`(${game.homeTeamId} = ${userTeamId} or ${game.awayTeamId} = ${userTeamId})`)).all();
  const w = finals.filter((g) => (g.homeTeamId === userTeamId) === g.homeScore! > g.awayScore!).length;
  const series = seriesId && teamName ? seriesLine(save, seriesId, teamName) : null;
  const record = series ? null : `${w}-${finals.length - w}`;
  const frame = r.periods > 4 ? (won ? 'survived in overtime' : 'fell in overtime')
    : won ? (margin >= 20 ? 'ran away from' : margin >= 10 ? 'handled' : margin <= 3 ? 'edged' : 'beat')
    : (margin <= -20 ? 'were blown out by' : margin >= -3 ? 'came up just short against' : 'lost to');
  const line = (p: GameResult['playerLogs'][number]) => `${p.name} (${p.pts} pts, ${p.orb + p.drb} reb, ${p.ast} ast, ${p.fgm}-${p.fga} FG)`;
  const best = (teamId: string) => r.playerLogs.filter((p) => p.teamId === teamId).sort((a, b) => b.pts - a.pts || b.ast - a.ast)[0];
  const mine = best(userTeamId);
  const theirs = best(opp.id);
  const t = r.teamLogs.find((x) => x.teamId === userTeamId);
  const pct = (m: number, a: number) => (a ? `${Math.round((100 * m) / a)}%` : '—');
  const bench = r.playerLogs.filter((p) => p.teamId === userTeamId && !p.started).reduce((a, p) => a + p.pts, 0);
  return [
    seriesId
      ? `The team ${frame} the ${opp.city} ${opp.name}, ${us}–${them}.${series ? ` ${series}` : ''}`
      : `The team ${frame} the ${opp.city} ${opp.name}, ${us}–${them}, and is now ${record} on the season.`,
    mine ? `${line(mine)} led the way.` : '',
    theirs ? `For ${opp.name}: ${line(theirs)}.` : '',
    t ? `Shooting: ${pct(t.fgm, t.fga)} from the field, ${t.fg3m}-${t.fg3a} from three, ${t.ftm}-${t.fta} at the line. ${t.tov} turnovers. Bench: ${bench} points.` : '',
  ].filter(Boolean).join('\n');
}

function writeResult(save: SaveHandle, s: number, gameId: string, r: GameResult, userInvolved: boolean, input?: GameSimInput): void {
  const periods = [...r.box.periodScores].sort((a, b) => a.period - b.period);
  save.db.update(game).set({
    status: 'FINAL', homeScore: r.box.homeScore, awayScore: r.box.awayScore, periods: r.periods,
    lineScore: { home: periods.map((p) => p.home), away: periods.map((p) => p.away) }, engineVersion: r.engineVersion, userInvolved,
  }).where(eq(game.id, gameId)).run();

  if (input) {
    saveSimInput(save, input);
  }

  const teamRows = r.teamLogs.map((t) => {
    const isHome = t.teamId === r.homeTeamId;
    return {
      gameId, teamId: t.teamId, season: s, isHome,
      pts: t.pts, fgm: t.fgm, fga: t.fga, fg3m: t.fg3m, fg3a: t.fg3a, ftm: t.ftm, fta: t.fta, orb: t.orb, drb: t.drb, ast: t.ast, stl: t.stl, blk: t.blk, tov: t.tov, pf: t.pf,
      possessionsExact: t.possessions, possessionsEstimate: t.fga - t.orb + t.tov + 0.44 * t.fta, chances: t.possessions,
      teamRebounds: t.teamRebounds, timeoutsUsed: 0, teamFoulsByPeriod: [], lineScore: periods.map((p) => (isHome ? p.home : p.away)),
    };
  });
  if (teamRows.length) save.db.insert(teamGameLog).values(teamRows).run();

  const teamPoss = new Map(r.teamLogs.map((t) => [t.teamId, t.possessions]));
  const onCourt = new Map<string, { for: number; against: number }>();
  for (const st of r.stints) {
    for (const pid of st.playerIds) {
      const e = onCourt.get(pid) ?? { for: 0, against: 0 };
      e.for += st.pointsFor;
      e.against += st.pointsAgainst;
      onCourt.set(pid, e);
    }
  }
  const clutch = clutchPointsByPlayer(r.shots ?? [], r.box.homeScore - r.box.awayScore);
  const playerRows = r.playerLogs.map((p) => {
    const opp = p.teamId === r.homeTeamId ? r.awayTeamId : r.homeTeamId;
    const share = r.durationDs > 0 ? p.courtTimeDs / r.durationDs : 0;
    const oc = onCourt.get(p.playerId) ?? { for: 0, against: 0 };
    return {
      gameId, playerId: p.playerId, season: s, teamId: p.teamId, opponentId: opp, isHome: p.teamId === r.homeTeamId,
      started: p.started, role: p.started ? 'STARTER' as const : p.courtTimeDs > 0 ? 'ROTATION' as const : 'DNP_CD' as const, secondsPlayedDs: p.courtTimeDs,
      dnpReason: p.courtTimeDs > 0 ? null : "Coach's decision",
      pts: p.pts, fgm: p.fgm, fga: p.fga, fg3m: p.fg3m, fg3a: p.fg3a, ftm: p.ftm, fta: p.fta, orb: p.orb, drb: p.drb, ast: p.ast, stl: p.stl, blk: p.blk, tov: p.tov, pf: p.pf,
      plusMinus: p.plusMinus, onCourtTeamPoss: Math.round((teamPoss.get(p.teamId) ?? 0) * share), onCourtOppPoss: Math.round((teamPoss.get(opp) ?? 0) * share),
      onCourtPtsFor: oc.for, onCourtPtsAgainst: oc.against, fouledOut: p.fouledOut, injuredInGame: false,
      ...(clutch.has(p.playerId) ? { clutchGarbage: { clutchPts: clutch.get(p.playerId)! } } : {}),
      gameScore: p.pts + 0.4 * p.fgm - 0.7 * p.fga - 0.4 * (p.fta - p.ftm) + 0.7 * p.orb + 0.3 * p.drb + p.stl + 0.7 * p.ast + 0.7 * p.blk - 0.4 * p.pf - p.tov,
    };
  });
  if (playerRows.length) save.db.insert(playerGameLog).values(playerRows).run();
  // Season totals and BPM from the rows just written (same day transaction; reads only, no RNG).
  recordGameStats(save, gameId);
}

/**
 * Weekly in-season development (R1 §2.4): every rated player progresses by a small share of a season,
 * using his actual minutes so far. Integer attributes are written with stochastic rounding so the
 * expected change is preserved. Players on the user's team who moved ≥1 OVR since the last report get
 * a monthly staff message.
 */
export function developmentTick(save: SaveHandle, date: IsoDate): void {
  const { saveSeed, season: s, userTeamId, settings } = meta(save);
  // Franchise slider (Settings → Gameplay): scales every player's weekly progression share.
  const { progressionRate } = gameSettings(settings);
  const rng = new Rng(deriveSeed(saveSeed, 'dev', date));
  const mpg = new Map(
    save.db
      .select({ id: playerGameLog.playerId, sec: sql<number>`sum(${playerGameLog.secondsPlayedDs})`, gp: sql<number>`count(*)` })
      .from(playerGameLog).where(eq(playerGameLog.season, s)).groupBy(playerGameLog.playerId).all()
      .map((r) => [r.id, r.gp ? r.sec / 600 / r.gp : 0]),
  );
  // A weekly tick date is applied once: a repeated call for the same date changes nothing (Phase 6 ledger).
  if (developmentSettings(save).lastWeeklyTick === date) return;
  const births = new Map(save.db.select({ id: person.id, b: person.birthDate }).from(person).all().map((p) => [p.id, p.b]));
  const yos = new Map(save.db.select({ id: player.personId, yos: player.yos }).from(player).all().map((p) => [p.id, p.yos]));
  const health = save.db.select({ id: player.personId, s: player.injuryStatus, off: player.overallOffset }).from(player).all();
  const healthy = new Set(health.filter((p) => p.s === 'HEALTHY').map((p) => p.id));
  const offset = new Map(health.map((p) => [p.id, p.off ?? 0]));
  // A1 GAME fallback for an unknown birth date (see progressionAgeFallback).
  const fallbackAge = progressionAgeFallback([...yos].map(([id, y]) => ({ yos: y, birthDate: births.get(id) ?? null })), date);
  const rows = save.db.select().from(playerAttributes).all();
  const byPlayer = new Map<string, typeof rows>();
  for (const r of rows) (byPlayer.get(r.playerId) ?? byPlayer.set(r.playerId, []).get(r.playerId)!).push(r);
  // Phase 6: team practice load scales the weekly share; Development League assignment supplies development minutes.
  const practice = practiceLevels(save);
  const teamOf = new Map(save.db.select({ id: rosterSlot.playerId, team: rosterSlot.teamId }).from(rosterSlot).all().map((r) => [r.id, r.team]));
  // P10-1: an injured (rehab) assignee logs no Development League minutes or weeks until healthy.
  const assigned = new Map([...gLeagueAssignments(save, date)].filter(([pid]) => healthy.has(pid)));
  const realization = importedRealizationLookup(save);
  // P10-2: weekly half of the season's mentorship share (the offseason step applies the other half).
  const mentorPairs = activeMentorPairs(save, date);
  const mentorOf = new Map(mentorPairs.map((m) => [m.menteeId, m.scale]));
  // CPU/user training parity. Reuse this tick's roster/attributes; no additional whole-league reads.
  const training = ensureCpuTrainingPlans(save, s, date, [...teamOf].flatMap(([id, teamId]) => {
    const attrs = byPlayer.get(id); if (!attrs) return [];
    return [{ id, teamId, age: ageOn(births.get(id) ?? null, date), current: Object.fromEntries(attrs.map(a => [a.attrKey, a.current])) as AttrValues,
      potential: Object.fromEntries(attrs.map(a => [a.attrKey, a.potential])) as AttrValues }];
  }));
  const trainedOn = developmentSettings(save).trainingLog?.[s] ?? {};
  const shotDoctorBaselines = { ...developmentSettings(save).shotDoctorBaselines };
  const coachCache = new Map<string, number>();
  const trained: Parameters<typeof recordTrainingWeek>[3] = [];
  // COACH-4 Rookie Accelerator / Shot Doctor speed and badge-goal milestone XP; tiers read once per tick.
  const perkTiers = training.size ? teamPerkTiers(save) : new Map<string, CoachPerkTiers>();
  const milestones: { teamId: string; playerId: string; goal: string }[] = [];

  save.sqlite.transaction(() => {
    for (const [pid, attrs] of [...byPlayer].sort(([a], [b]) => a.localeCompare(b))) {
      const known = ageOn(births.get(pid) ?? null, date);
      // Attribute rows without a player row (none expected) still skip, as before.
      if (known === null && !yos.has(pid)) continue;
      const age = known ?? fallbackAge(yos.get(pid)!);
      const cur = {} as AttrValues;
      const pot = {} as AttrValues;
      for (const a of attrs) {
        cur[a.attrKey as AttributeKey] = a.current;
        pot[a.attrKey as AttributeKey] = a.potential;
      }
      for (const k of ATTRIBUTE_KEYS) {
        cur[k] ??= 50;
        pot[k] ??= cur[k];
      }
      const level = practice(teamOf.get(pid));
      const nbaMpg = mpg.get(pid) ?? 0;
      const program = training.get(pid);
      const trains = program !== undefined && program.teamId === teamOf.get(pid) && healthy.has(pid) && trainedOn[pid]?.lastTick !== date;
      const ctx: DevelopmentContext = { age, share: WEEKLY_SHARE * progressionRate * (trains ? TARGETED_TRAINING_BASELINE_FACTOR : 1), mpg: effectiveMpg(nbaMpg, assigned.has(pid)) };
      // P10-1 growth context: young assignees ×1.18–1.25 (bench ×0.85 withheld: B10 band).
      const growth = developmentGrowthMultiplier({ age, overall: displayOverall(cur, offset.get(pid) ?? 0), assigned: assigned.has(pid), healthy: healthy.has(pid) });
      if (growth !== 1) ctx.growthMultiplier = growth;
      if (level !== 'NORMAL') ctx.practice = PRACTICE_EFFECTS[level].development;
      // Ruling C5: imported potentials drive growth through the calibrated effective ceiling.
      const k = realization(pid, cur, age);
      if (k !== undefined) ctx.realization = k;
      let next = progressTick(cur, pot, ctx, rng).current;
      const scale = mentorOf.get(pid);
      if (scale !== undefined) {
        // Own RNG stream: adding a pair never shifts any other player's weekly draws.
        next = focusedGrowth(next, pot, MENTOR_KEYS, { age, share: MENTOR_WEEKLY_SHARE * scale * progressionRate, maxGain: MENTOR_MAX_GAIN,
          ...(k === undefined ? {} : { realization: k }) }, new Rng(deriveSeed(saveSeed, 'mentor-week', date, pid))).current;
      }
      const beforeTraining = next;
      if (trains) {
        const cacheKey = `${program.teamId}:${program.program}`;
        const coachRating = coachCache.get(cacheKey) ?? coachCache.set(cacheKey, trainingCoachRating(save, program.teamId, program.program)).get(cacheKey)!;
        const shotDoctorTier = perkTiers.get(program.teamId)?.SHOT_DOCTOR;
        const shotDoctorBaseline = shotDoctorTier && program.program === 'CATCH_SHOOT_3'
          ? shotDoctorBaselines[pid] ??= { catchShoot3: pot.catchShoot3, freeThrow: pot.freeThrow } : undefined;
        next = weeklyTrainingGrowth(next, pot, { playerId: pid, teamId: program.teamId, program: program.program, age, yos: yos.get(pid) ?? 0, mpg: ctx.mpg,
          mentored: mentorOf.has(pid), coachRating, ...(k === undefined ? {} : { realization: k }),
          ...(shotDoctorTier && shotDoctorBaseline ? { shotDoctorTier, shotDoctorBaseline } : {}) }, saveSeed, date,
          progressionRate * trainingPerkSpeed(perkTiers.get(program.teamId), age, program.program));
      }
      const written = { ...cur };
      for (const a of attrs) {
        const v = Math.max(0, Math.min(100, stochasticRound(next[a.attrKey as AttributeKey], rng)));
        written[a.attrKey as AttributeKey] = v;
        if (v !== a.current) {
          save.db.update(playerAttributes).set({ current: v, lastDelta: v - a.current, updatedAt: date })
            .where(and(eq(playerAttributes.playerId, pid), eq(playerAttributes.attrKey, a.attrKey))).run();
        }
      }
      if (trains) {
        const points = ATTRIBUTE_KEYS.reduce((t, key) => t + next[key] - beforeTraining[key], 0);
        trained.push({ playerId: pid, program: program.program, points: Math.round(points * 100) / 100, after: written });
        const goal = badgeOf(program.program);
        if (goal && !badgeProgress(goal, cur).met && badgeProgress(goal, written).met) milestones.push({ teamId: program.teamId, playerId: pid, goal });
      }
    }
    for (const m of milestones) recordDevelopmentMilestone(save, m.teamId, m.playerId, m.goal, s);
    creditGLeagueWeek(save, s, date, assigned);
    recordTrainingWeek(save, s, date, trained);
    writeDevelopmentSettings(save, (dev) => ({ ...dev, lastWeeklyTick: date, shotDoctorBaselines, activeMentees: [...mentorOf.keys()].sort(),
      activeMentorships: mentorPairs.map(({ teamId, mentorId, menteeId }) => ({ teamId, mentorId, menteeId })) }));
  })();

  // Monthly development report for the user's team.
  if (!userTeamId || date.slice(8) > '07') return;
  const last = (settings as { devReport?: { date: string; ovr: Record<string, number> } }).devReport;
  if (last && last.date.slice(0, 7) === date.slice(0, 7)) return;
  const roster = save.db.select({ id: rosterSlot.playerId }).from(rosterSlot).where(eq(rosterSlot.teamId, userTeamId)).all().map((r) => r.id);
  const nowOvr: Record<string, number> = Object.fromEntries(
    [...new SaveReader(save).ratings(roster)].map(([id, rating]) => [id, rating.overall]),
  );
  if (last) {
    const moves = Object.entries(nowOvr)
      .map(([id, o]) => ({ id, o, d: o - (last.ovr[id] ?? o) }))
      .filter((m) => m.d !== 0)
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
    if (moves.length) {
      const nameOf = (id: string) => {
        const p = save.db.select().from(person).where(eq(person.id, id)).get();
        return p ? `${p.firstName} ${p.lastName}`.trim() : id;
      };
      save.db.insert(inboxMessage).values({
        id: `dev-${date}`, date, category: 'STAFF', from: 'Player development staff',
        subject: `Monthly development report: ${moves.filter((m) => m.d > 0).length} improving, ${moves.filter((m) => m.d < 0).length} declining`,
        body: moves.slice(0, 8).map((m) => `${nameOf(m.id)}: ${m.d > 0 ? '+' : '−'}${Math.abs(m.d)} (now ${m.o})`).join('\n'),
        actions: [], read: false, resolved: false,
      }).run();
    }
  }
  updateSettingsNamespace(save, 'devReport', () => ({ date, ovr: nowOvr }));
}

/**
 * Advance the save. Pauses once on the day after the regular season ends (final standings, postseason
 * field set), then plays through the play-in and playoffs and stops for good once a champion is crowned.
 */
/** `until` (mode 'date'): stop on that calendar date, before its games, like the other modes' targets. */
export function advance(save: SaveHandle, mode: AdvanceMode, until?: IsoDate, onProgress?: (progress: AdvanceProgressDto) => void, opts: { recapTeam?: string | null } = {}): AdvanceResult {
  // Team last-game books, closing books, games, draft events and date/phase are one commit.
  // Nested game/development transactions use savepoints under this writer lock.
  return save.sqlite.transaction(() => advanceWithinTransaction(save, mode, undefined, until, onProgress, opts.recapTeam)).immediate();
}

export function commitLiveDay(save: SaveHandle, liveGame: LiveGameCommit): AdvanceResult {
  return save.sqlite.transaction(() => {
    // Re-validate under the writer lock: the calendar may have moved since the session started.
    const m = meta(save);
    const row = save.db.select({ date: game.date, status: game.status }).from(game).where(eq(game.id, liveGame.gameId)).get();
    if (m.currentDate !== liveGame.date || !row || row.date !== liveGame.date || row.status !== 'SCHEDULED') {
      throw new LiveGameStaleError(
        `Live game ${liveGame.gameId} (started ${liveGame.date}) can no longer be committed: current date ${m.currentDate}, game ${row ? `${row.status} on ${row.date}` : 'missing'}.`,
      );
    }
    liveGame.consumed = false;
    const result = advanceWithinTransaction(save, 'day', liveGame);
    if (result.stoppedReason === 'USER_DECISIONS_PENDING' && !liveGame.consumed) return result;
    if (!liveGame.consumed) throw new LiveGameStaleError(`Live game ${liveGame.gameId} was not part of the simulated day; nothing was written.`);
    return result;
  }).immediate();
}

function advanceWithinTransaction(save: SaveHandle, mode: AdvanceMode, liveGame?: LiveGameCommit, until?: IsoDate, onProgress?: (progress: AdvanceProgressDto) => void, recapFor?: string | null): AdvanceResult {
  const m = meta(save);
  const deadlineBlocked = deadlineReminderGate(save, m.currentDate);
  if (deadlineBlocked(m.currentDate)) return { from: m.currentDate as IsoDate, to: m.currentDate as IsoDate, daysAdvanced: 0, gamesPlayed: 0, userGames: [], stoppedReason: 'USER_DECISIONS_PENDING' };
  progressDraftClass(save, m.currentDate);
  // Season-start next-season cap projection (idempotent; backfills saves opened mid-season).
  persistSeasonStartAuthority(save);
  // COACH-4: snapshot the season's XP baseline before any game of this advance (idempotent receipts).
  settleCoachProgression(save, m.season);
  // All-Star 3A: the season's saved event definition (idempotent; backfills older saves before their next advance).
  ensureAllStarEvent(save, m.season, m.currentDate as IsoDate);
  const cal = buildLeagueCalendar(m.season);
  const end = cal.keyDates.regularSeasonEnd;
  const from = m.currentDate as IsoDate;
  let date = from;
  let gamesPlayed = 0;
  let stopped: AdvanceResult['stoppedReason'] = 'COMPLETED';
  if (championId(save, m.season)) {
    progressDraftEvents(save, from, cal);
    return { from, to: from, daysAdvanced: 0, gamesPlayed: 0, userGames: [], stoppedReason: 'SEASON_COMPLETE' };
  }
  const userGamesBefore = new Set<string>();
  if (m.userTeamId) {
    for (const g of save.db.select({ id: game.id }).from(game).where(and(eq(game.status, 'FINAL'), sql`(${game.homeTeamId} = ${m.userTeamId} or ${game.awayTeamId} = ${m.userTeamId})`)).all()) userGamesBefore.add(g.id);
  }
  // O5: the day-step job asks each single day for the week recap pieces and joins them.
  const recapTeam = mode === 'week' ? m.userTeamId : recapFor ?? null;
  const rotationBefore = recapTeam ? rotationTargets(save, recapTeam) : null;
  const injuries: GameInjuryReport[] = [];
  const onInjuryReport = recapTeam ? (report: GameInjuryReport) => injuries.push(report) : null;
  const coachChanges: NonNullable<AdvanceResultDto['weekRecap']>['coachChanges'] = [];
  const target =
    mode === 'day' ? addDays(from, 1) : mode === 'week' ? addDays(from, 7) : mode === 'month' ? addDays(from, 30)
    : mode === 'next-event' ? (nextSeasonEvent(m.season, from)?.date ?? addDays(from, 1))
    : mode === 'date' ? (until && until > from ? until : addDays(from, 1)) : null;

  let targetDays: number | null = null;
  if (onProgress) {
    const nextGame = target === null && m.userTeamId ? save.db.select({ date: game.date }).from(game)
      .where(and(eq(game.season, m.season), eq(game.status, 'SCHEDULED'), gte(game.date, from),
        or(eq(game.homeTeamId, m.userTeamId), eq(game.awayTeamId, m.userTeamId))))
      .orderBy(asc(game.date)).get() : undefined;
    const progressTarget = target ?? (nextGame ? addDays(nextGame.date as IsoDate, 1) : m.userTeamId ? null : addDays(from, 1));
    targetDays = progressTarget ? diffDays(from, progressTarget) : null;
    onProgress({ daysCompleted: 0, targetDays });
  }

  for (let guard = 0; guard < 400; guard++) {
    if (date !== from && deadlineBlocked(date)) { stopped = 'USER_DECISIONS_PENDING'; break; }
    if (diffDays(date, end) < 0) {
      if (date === addDays(end, 1) && date !== from) {
        stopped = 'REGULAR_SEASON_END';
        break;
      }
      progressPostseason(save, date);
      progressDraftEvents(save, date, cal);
      if (championId(save, m.season)) {
        stopped = 'SEASON_COMPLETE';
        break;
      }
    }
    captureExceptionProrationBalances(save, m.season, date);
    // CPU extension generation at the START of this actual processed date (after the previous boundary's
    // responses, before its games/world/trades), with this date's explicit clock — never the lagging saveMeta.
    if (isCpuExtensionGenerationDate(date)) runCpuExtensionGenerationInTransaction(save, { clock: extensionClock(date), dayIndex: m.dayIndex + diffDays(from, date) });
    // 1C5b2: the first date after the sourced Oct 31 rookie-option deadline resolves pending rookie-scale options.
    if (date === addDays(cal.keyDates.rookieOptionDeadline, 1)) resolveRookieOptionDeadlineInTransaction(save, date);
    // Weekly tick on Mondays-equivalent: every 7 days from opening night.
    const tick = diffDays(cal.keyDates.regularSeasonStart, date) % 7 === 0 && diffDays(cal.keyDates.regularSeasonStart, date) > 0;
    gamesPlayed += playDay(save, date, { quiet: false, developmentTick: tick, captureLastGameBooks: true,
      ...(onInjuryReport ? { onInjuryReport } : {}) }, liveGame);
    captureSeasonCloseBooks(save, m.season, date);
    runSeasonAwardsDayBoundaryInTransaction(save, { season: m.season, date });
    worldService.processDay(save, date, m.season);
    // GATE-8 ruling (2026-11-16, option 1): star trade demands and their public-demand fines run on the weekly tick.
    if (tick) evaluateStarTradeDemands(save, m.season, date);
    // CPU-initiated trades (trade AI slice 2), after the day's games, inside this day's transaction.
    // The saved date and phase move only at the end of a multi-day advance, so the trade clock is explicit.
    if (date <= cal.keyDates.tradeDeadline) runCpuTradeDay(save, date, { dayIndex: m.dayIndex + diffDays(from, date), phase: phaseAt(cal, date) });
    else expireCpuOffers(save, date);
    runCpuRosterDay(save, date);
    if (date === cal.keyDates.tradeDeadline) recordOwnerDeadline(save, m.season, date);
    if (tick) runTeamChemistryWeek(save, m.season, date);
    // COACH-ADAPT: weekly in-season coaching adjustments, after the day's games; changes apply from the next day.
    if (tick) {
      const { events } = runCoachingAdjustmentWeek(save, m.season, date);
      if (recapTeam) for (const event of events) {
        if (event.teamId === recapTeam && event.lever && !isTacticalLever(event.lever)
          && ['APPLY', 'FLIP', 'REVERT'].includes(event.kind)) {
          coachChanges.push({ id: event.id, date: event.date, reason: event.reason });
        }
      }
    }
    // P11-1: agency relationship receipts from the week's recorded evidence (idempotent).
    if (tick) recordAgencyFriction(save, date);
    // Close extension continuity for this actual day (after its games, world and trades) before the next day.
    runExtensionDayBoundaryInTransaction(save, { fromDate: date, toDate: addDays(date, 1), fromDayIndex: m.dayIndex + diffDays(from, date), kind: 'season-day' });
    const userPlayed = m.userTeamId !== null && save.db.select({ id: game.id }).from(game)
      .where(and(eq(game.date, date), eq(game.status, 'FINAL'), sql`(${game.homeTeamId} = ${m.userTeamId} or ${game.awayTeamId} = ${m.userTeamId})`)).get();
    date = addDays(date, 1);
    onProgress?.({ daysCompleted: guard + 1, targetDays });
    if (target && date >= target) break;
    if (mode === 'next-game' && (userPlayed || !m.userTeamId)) break;
  }

  // Record the last results, open the next series and put their games on the calendar for the UI.
  if (diffDays(date, end) < 0) progressPostseason(save, date);
  progressDraftEvents(save, date, cal);
  if (deadlineBlocked(date)) stopped = 'USER_DECISIONS_PENDING';
  else if (championId(save, m.season)) stopped = 'SEASON_COMPLETE';
  // COACH-4: regular-season overperformance and playoff series XP, once per advance (never per game).
  settleCoachProgression(save, m.season);
  const phase = stopped === 'SEASON_COMPLETE' ? 'POST_FINALS_PRE_DRAFT'
    : diffDays(date, cal.phaseRanges.at(-1)!.end) >= 0 ? phaseAt(cal, date) : 'PRE_FREE_AGENCY';
  save.db.update(saveMeta).set({ currentDate: date, dayIndex: m.dayIndex + diffDays(from, date) }).run();
  save.db.update(season).set({ phase }).where(eq(season.season, m.season)).run();
  // Same commit as the champion: next-season cap projection and labelled GAME rookie scale.
  if (stopped === 'SEASON_COMPLETE') persistNextSeasonAuthority(save);

  const userGames = m.userTeamId
    ? save.db.select().from(game).where(and(eq(game.status, 'FINAL'), sql`(${game.homeTeamId} = ${m.userTeamId} or ${game.awayTeamId} = ${m.userTeamId})`)).orderBy(asc(game.date)).all()
        .filter((g) => !userGamesBefore.has(g.id))
        .map((g) => ({ gameId: g.id, date: g.date as IsoDate, home: g.homeTeamId, away: g.awayTeamId, homeScore: g.homeScore!, awayScore: g.awayScore! }))
    : [];
  const daysAdvanced = diffDays(from, date);
  const weekRecap = recapTeam && daysAdvanced > 0
    ? { injuries, rotation: rotationChanges(rotationBefore, rotationTargets(save, recapTeam)), coachChanges }
    : undefined;
  return { from, to: date, daysAdvanced, gamesPlayed, userGames, stoppedReason: stopped, ...(weekRecap ? { weekRecap } : {}) };
}

/** Recap only: a roster that cannot field a game (fewer than five active players) has no rotation to compare. */
function rotationTargets(save: SaveHandle, teamId: string) {
  let snapshot: ReturnType<typeof buildTeamSnapshot>;
  try { snapshot = buildTeamSnapshot(save, teamId); } catch (error) { if (error instanceof ExhibitionError) return null; throw error; }
  const names = new Map(snapshot.players.map(p => [p.playerId, p.name]));
  return new Map(snapshot.rotation.players.map(p => [p.playerId, { name: names.get(p.playerId) ?? p.playerId, minutes: Math.round(p.targetMinutes) }]));
}

/** No comparison when either end could not field a rotation (it would read as the whole roster changing). */
function rotationChanges(before: ReturnType<typeof rotationTargets>, after: ReturnType<typeof rotationTargets>) {
  if (!before || !after) return [];
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(playerId => {
    const old = before.get(playerId);
    const next = after.get(playerId);
    const oldMinutes = old?.minutes ?? 0;
    const nextMinutes = next?.minutes ?? 0;
    return oldMinutes === nextMinutes ? [] : [{ playerId, name: next?.name ?? old?.name ?? playerId, before: oldMinutes, after: nextMinutes }];
  });
}
