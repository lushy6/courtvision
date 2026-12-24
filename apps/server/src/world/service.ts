import { randomUUID } from 'node:crypto';
import type { Statement } from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { diffDays, type IsoDate } from '@nba/core';
import { buildLeagueCalendar } from '@nba/cba';
import { COACH_PERK_EFFECTS, perkValue, type CoachPerkTier } from '@nba/engine';
import type { DevelopmentSettings } from '../development/store.js';
import {
  moraleEventLog,
  moraleState,
  promise,
  saveMeta,
  tradeRequest,
  type SaveHandle,
} from '@nba/schema';
import type { MoraleBand, MoraleComponentType, PromiseType, TradeRequestStage } from '@nba/schema/enums';
import {
  calculateMorale,
  detectPromiseConflicts,
  evaluateContractSignal,
  evaluatePlayingTimeSignal,
  evaluatePromise,
  evaluateTradeRequestStage,
} from './reducer.js';
import type {
  ContractEvidence,
  PlayerPersonalityTraits,
  PlayingTimeEvidence,
  PromiseRecord,
  TradeRequestRecord,
  WorldApplyResult,
  WorldEvent,
} from './types.js';

export interface PlayerMoraleSummaryDto {
  morale: number;
  band: MoraleBand;
  components: Partial<Record<MoraleComponentType, number>>;
  reasons: string[];
  tradeRequest?: {
    stage: TradeRequestStage;
    enteredDate: IsoDate;
    reasons: string[];
  } | null;
  activePromises: {
    id: string;
    type: PromiseType;
    deadline: string | null;
    description: string;
  }[];
}

export function estimateMarketValue(ovr: number, age?: number | null): number {
  let base: number;
  if (ovr >= 95) base = 55_000_000;
  else if (ovr >= 90) base = 48_000_000;
  else if (ovr >= 85) base = 35_000_000;
  else if (ovr >= 80) base = 22_000_000;
  else if (ovr >= 76) base = 12_000_000;
  else if (ovr >= 72) base = 6_000_000;
  else if (ovr >= 68) base = 3_500_000;
  else base = 2_200_000;

  if (age && age >= 33) {
    const ageFactor = Math.max(0.6, 1.0 - (age - 32) * 0.08);
    base = Math.round(base * ageFactor);
  }
  return base;
}

export function defaultRoleForOvr(ovr: number): { role: string; targetMpg: number } {
  if (ovr >= 88) return { role: 'FRANCHISE_STAR', targetMpg: 36 };
  if (ovr >= 80) return { role: 'STARTER', targetMpg: 30 };
  if (ovr >= 76) return { role: 'SIXTH_MAN', targetMpg: 26 };
  if (ovr >= 72) return { role: 'ROTATION', targetMpg: 18 };
  return { role: 'BENCH', targetMpg: 10 };
}

interface WorldStatements {
  getGamesOnDate: Statement;
  getActivePromises: Statement;
  getActiveTradeRequests: Statement;
  getRosterSlots: Statement;
  getMoraleStates: Statement;
  getPersonalities: Statement;
  getRoles: Statement;
  getPlayerOvrs: Statement;
  getContracts: Statement;
  getRecentLogs: Statement;
  getMetaLite: Statement;
  getZenTiers: Statement;
  getRecentTeamResults: Statement;
  updateMoraleBatch: Statement;
  insertMorale: Statement;
  insertMoraleBatch: Statement;
  insertEventLog: Statement;
  updatePromise: Statement;
  updateTrade: Statement;
  insertTrade: Statement;
  insertInbox: Statement;
  getPersonName: Statement;
  getBrokenPromisePlayers: Statement;
}

const statementCache = new WeakMap<object, WorldStatements>();

const MORALE_INSERT_BATCH = 64;
const insertMoraleRows = (sqlite: any, rows: number) => sqlite.prepare(
  `INSERT INTO morale_state (id, player_id, date, morale, band, components, reasons) VALUES ${Array(rows).fill('(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
);

// Daily decay changes most rows, so updates are flushed in multi-row batches like the inserts.
const updateMoraleRows = (sqlite: any, rows: number) => sqlite.prepare(
  `UPDATE morale_state SET date = v.column2, morale = v.column3, band = v.column4, components = v.column5, reasons = v.column6
   FROM (VALUES ${Array(rows).fill('(?, ?, ?, ?, ?, ?)').join(', ')}) AS v WHERE morale_state.id = v.column1`,
);

function getStatements(sqlite: any): WorldStatements {
  let stmts = statementCache.get(sqlite);
  if (!stmts) {
    stmts = {
      getGamesOnDate: sqlite.prepare(`SELECT home_team_id, away_team_id FROM game WHERE date = ? AND status = 'FINAL'`),
      getActivePromises: sqlite.prepare(`SELECT * FROM promise WHERE status = 'ACTIVE'`),
      getActiveTradeRequests: sqlite.prepare(`SELECT * FROM trade_request WHERE resolved = 0`),
      getRosterSlots: sqlite.prepare(`SELECT player_id, team_id FROM roster_slot`),
      getMoraleStates: sqlite.prepare(`SELECT id, player_id, date, morale, band, components, reasons FROM morale_state`),
      getPersonalities: sqlite.prepare(`SELECT player_id, ego, greed, competitiveness, loyalty, temperament, professionalism FROM player_personality`),
      getRoles: sqlite.prepare(`SELECT player_id, team_id, playing_time_role, target_mpg FROM role_assignment WHERE ended_at IS NULL`),
      getPlayerOvrs: sqlite.prepare(`SELECT person_id, source_overall FROM player`),
      getContracts: sqlite.prepare(`
        SELECT c.player_id, cy.season, cy.base_salary
        FROM contract c
        JOIN contract_year cy ON cy.contract_id = c.id
        WHERE cy.season >= ?
      `),
      // Last-10-games aggregates per player, summed in SQL (rides player_game_log_recent_idx):
      // one row per player instead of up to ten log objects that JS would reduce anyway.
      getRecentLogs: sqlite.prepare(`
        SELECT player_id, COUNT(*) AS games, SUM(seconds_played_ds) AS seconds_ds, SUM(started) AS starts
        FROM (
          SELECT player_id, seconds_played_ds, started,
                 ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY game_id DESC) AS rn
          FROM player_game_log
          WHERE season = ?
        ) WHERE rn <= 10
        GROUP BY player_id
      `),
      // Only the two save_meta fields the day step reads; avoids parsing the whole settings blob.
      getMetaLite: sqlite.prepare(`SELECT user_team_id, json_extract(settings, '$.development') AS development FROM save_meta LIMIT 1`),
      // COACH-4 Locker Room Zen: head coaches' tiers in one pass over the persisted progression (no per-player reads).
      getZenTiers: sqlite.prepare(`
        SELECT s.team_id AS team_id, json_extract(c.value, '$.tiers.LOCKER_ROOM_ZEN') AS tier
        FROM save_meta m, json_each(m.settings, '$.coachProgression.coaches') c JOIN staff s ON s.id = c.key
        WHERE s.role = 'HEAD_COACH' AND s.team_id IS NOT NULL ORDER BY s.id
      `),
      // GAME culture evidence: last six scored competitive games in the actual prior fourteen days.
      getRecentTeamResults: sqlite.prepare(`
        WITH scored AS (SELECT id,date,home_team_id,away_team_id,home_score,away_score FROM game
          WHERE season=@season AND status='FINAL' AND season_type<>'PRESEASON' AND date<=@date
          AND date>=date(@date,'-14 day') AND home_score IS NOT NULL AND away_score IS NOT NULL AND home_score<>away_score),
        results AS (SELECT id,date,home_team_id AS team_id,home_score<away_score AS lost FROM scored
          UNION ALL SELECT id,date,away_team_id AS team_id,away_score<home_score AS lost FROM scored)
        SELECT team_id,lost FROM (SELECT team_id,lost,ROW_NUMBER() OVER (PARTITION BY team_id ORDER BY date DESC,id DESC) AS rn FROM results)
        WHERE rn<=6 ORDER BY team_id,rn
      `),
      updateMoraleBatch: updateMoraleRows(sqlite, MORALE_INSERT_BATCH),
      insertMoraleBatch: insertMoraleRows(sqlite, MORALE_INSERT_BATCH),
      insertMorale: sqlite.prepare(`
        INSERT INTO morale_state (id, player_id, date, morale, band, components, reasons)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insertEventLog: sqlite.prepare(`
        INSERT INTO morale_event_log (id, event_id, event_kind, date, player_id, team_id, payload, consumed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING
      `),
      updatePromise: sqlite.prepare(`
        UPDATE promise SET status = ?, resolved_date = ? WHERE id = ?
      `),
      updateTrade: sqlite.prepare(`
        UPDATE trade_request
        SET stage = ?, stage_entered_date = ?, reasons = ?, leaked_date = ?, public_date = ?, resolved = ?
        WHERE id = ?
      `),
      insertTrade: sqlite.prepare(`
        INSERT INTO trade_request (id, player_id, team_id, stage, stage_entered_date, preferred_destinations, reasons, resolved)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertInbox: sqlite.prepare(`
        INSERT INTO inbox_message (id, date, category, "from", from_person_id, subject, body, actions, read, resolved)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getPersonName: sqlite.prepare(`SELECT first_name, last_name FROM person WHERE id = ?`),
      getBrokenPromisePlayers: sqlite.prepare(`SELECT DISTINCT player_id FROM promise WHERE status = 'BROKEN'`),
    };
    statementCache.set(sqlite, stmts);
  }
  return stmts;
}

export class WorldService {
  /**
   * Applies a domain event to the living world transactionally and idempotently.
   * Duplicate events with the same stable ID are safely ignored (no-op).
   */
  applyWorldEvent(save: SaveHandle, event: WorldEvent): WorldApplyResult {
    return save.sqlite.transaction(() => {
      // 1. Idempotency check: verify if discrete event was already consumed
      if (event.id) {
        const existing = save.sqlite
          .prepare('SELECT id FROM morale_event_log WHERE event_id = ?')
          .get(event.id);

        if (existing) {
          return {
            applied: false,
            duplicate: true,
            eventId: event.id,
            eventKind: event.kind,
            moraleUpdatedCount: 0,
            promisesEvaluatedCount: 0,
            tradeRequestsUpdatedCount: 0,
          };
        }
      }

      const forcedPlayerIds: string[] = [];
      if (event.playerId) {
        forcedPlayerIds.push(event.playerId);
      } else if (event.kind === 'GAME_COMPLETED') {
        const payload = event.payload as { playerMinutes?: Array<{ playerId: string }> };
        if (payload?.playerMinutes) {
          for (const pm of payload.playerMinutes) {
            forcedPlayerIds.push(pm.playerId);
          }
        }
      }

      const runOpts: { isWeeklyTick?: boolean; forcedPlayerIds?: string[]; eventId?: string } = {};
      if (forcedPlayerIds.length > 0) runOpts.forcedPlayerIds = forcedPlayerIds;
      if (event.id) runOpts.eventId = event.id;
      if (event.kind === 'WORLD_DAY_TICK') runOpts.isWeeklyTick = false;

      // The supplied committed envelope is the receipt authority, even with no roster targets.
      save.db.insert(moraleEventLog).values({ id: `world-event:${event.id}`, eventId: event.id, eventKind: event.kind,
        date: event.date, playerId: event.playerId ?? null, teamId: event.teamId ?? null, payload: event.payload,
        consumedAt: `${event.date}T00:00:00.000Z` }).run();
      return { ...this.runDayStep(save, event.date, event.season, runOpts), eventId: event.id, eventKind: event.kind };
    }).immediate();
  }

  /**
   * Advances daily living world state as part of the sim loop.
   * Executes zero per-player queries; uses event-driven target pruning and weekly drift cadence.
   */
  processDay(
    save: SaveHandle,
    date: IsoDate,
    seasonNumber: number,
    options?: { isWeeklyTick?: boolean },
  ): WorldApplyResult {
    let isWeeklyTick = options?.isWeeklyTick;
    if (isWeeklyTick === undefined) {
      try {
        const cal = buildLeagueCalendar(seasonNumber);
        isWeeklyTick =
          diffDays(cal.keyDates.regularSeasonStart, date) % 7 === 0 &&
          diffDays(cal.keyDates.regularSeasonStart, date) > 0;
      } catch {
        isWeeklyTick = false;
      }
    }

    return this.runDayStep(save, date, seasonNumber, { isWeeklyTick });
  }

  /**
   * Runs an optimized, batched living world step for a given date.
   * - Batch Preloading: All domain records preloaded in fast bulk queries via statementCache.
   * - Event-Driven: Only evaluates teams with games on date, active promises, or active trade requests.
   * - Upsert In-Place: morale_state updated in place; discrete morale_event_log only on milestone transitions.
   */
  runDayStep(
    save: SaveHandle,
    date: IsoDate,
    seasonNumber: number,
    opts: { isWeeklyTick?: boolean; forcedPlayerIds?: string[]; eventId?: string } = {},
  ): WorldApplyResult {
    const isWeeklyTick = opts.isWeeklyTick ?? false;
    const stmts = getStatements(save.sqlite);

    // 1. Identify candidate teams from completed games today
    const playingTeams = stmts.getGamesOnDate.all(date) as Array<{
      home_team_id: string;
      away_team_id: string;
    }>;

    const playingTeamSet = new Set<string>();
    for (const g of playingTeams) {
      playingTeamSet.add(g.home_team_id);
      playingTeamSet.add(g.away_team_id);
    }

    // 2. Fetch active promises and trade requests
    const activePromisesRows = stmts.getActivePromises.all() as Array<any>;
    const activeTradeRequestRows = stmts.getActiveTradeRequests.all() as Array<any>;

    // 3. Batch preload roster slots
    const rosterRows = stmts.getRosterSlots.all() as Array<{ player_id: string; team_id: string }>;
    const playerTeamMap = new Map<string, string>();
    for (const r of rosterRows) {
      playerTeamMap.set(r.player_id, r.team_id);
    }

    // 4. Batch preload existing morale state
    const existingMoraleRows = stmts.getMoraleStates.all() as Array<{
      id: string;
      player_id: string;
      date: string;
      morale: number;
      band: MoraleBand;
      components: string;
      reasons: string | null;
    }>;

    const existingMoraleMap = new Map<string, typeof existingMoraleRows[0]>();
    for (const em of existingMoraleRows) {
      existingMoraleMap.set(em.player_id, em);
    }

    // 5. Select evaluated players based on event triggers
    const targetPlayerIds = new Set<string>(opts.forcedPlayerIds ?? []);
    for (const p of activePromisesRows) targetPlayerIds.add(p.player_id);
    for (const tr of activeTradeRequestRows) targetPlayerIds.add(tr.player_id);

    for (const r of rosterRows) {
      // Evaluate if: weekly tick, or team played today, or initial morale missing, or player in low-morale tracking (< 40)
      if (
        isWeeklyTick ||
        playingTeamSet.has(r.team_id) ||
        !existingMoraleMap.has(r.player_id) ||
        (existingMoraleMap.get(r.player_id)?.morale ?? 60) < 40
      ) {
        targetPlayerIds.add(r.player_id);
      }
    }

    const evaluatedPlayerIds: string[] = [];
    for (const pid of targetPlayerIds) {
      if (playerTeamMap.has(pid)) {
        evaluatedPlayerIds.push(pid);
      }
    }

    // If no candidate players, no active promises, and no active trade requests, exit immediately (< 0.2ms)
    if (
      evaluatedPlayerIds.length === 0 &&
      activePromisesRows.length === 0 &&
      activeTradeRequestRows.length === 0
    ) {
      return {
        applied: true,
        duplicate: false,
        eventId: opts.eventId ?? `tick:${date}`,
        eventKind: 'WORLD_DAY_TICK',
        moraleUpdatedCount: 0,
        promisesEvaluatedCount: 0,
        tradeRequestsUpdatedCount: 0,
      };
    }

    // 6. Preload domain evidence in single bulk queries (ZERO per-player queries in loop)
    const personalities = stmts.getPersonalities.all() as Array<any>;
    const traitsMap = new Map<string, PlayerPersonalityTraits>();
    for (const p of personalities) {
      traitsMap.set(p.player_id, {
        ego: p.ego ?? 50,
        greed: p.greed ?? 50,
        competitiveness: p.competitiveness ?? 50,
        loyalty: p.loyalty ?? 50,
        temperament: p.temperament ?? 50,
        professionalism: p.professionalism ?? 50,
      });
    }

    const roleRows = stmts.getRoles.all() as Array<{
      player_id: string;
      team_id: string;
      playing_time_role: string;
      target_mpg: number;
    }>;
    const rolesMap = new Map<string, { role: string; targetMpg: number }>();
    for (const r of roleRows) {
      rolesMap.set(r.player_id, { role: r.playing_time_role, targetMpg: r.target_mpg });
    }

    const playerRows = stmts.getPlayerOvrs.all() as Array<{ person_id: string; source_overall: number | null }>;
    const ovrMap = new Map<string, number>();
    for (const p of playerRows) {
      ovrMap.set(p.person_id, p.source_overall ?? 75);
    }

    const contractRows = stmts.getContracts.all(seasonNumber) as Array<{
      player_id: string;
      season: number;
      base_salary: number;
    }>;
    const contractMap = new Map<string, { annualSalary: number; yearsRemaining: number }>();
    for (const cr of contractRows) {
      const existing = contractMap.get(cr.player_id);
      if (!existing) {
        contractMap.set(cr.player_id, {
          annualSalary: cr.season === seasonNumber ? cr.base_salary : 0,
          yearsRemaining: 1,
        });
      } else {
        existing.yearsRemaining++;
        if (cr.season === seasonNumber) existing.annualSalary = cr.base_salary;
      }
    }

    const rawLogs = stmts.getRecentLogs.all(seasonNumber) as Array<{
      player_id: string;
      games: number;
      seconds_ds: number;
      starts: number;
    }>;
    const logsMap = new Map<string, { games: number; totalMinutes: number; starts: number }>();
    for (const log of rawLogs) {
      logsMap.set(log.player_id, { games: log.games, totalMinutes: log.seconds_ds / 600, starts: log.starts });
    }
    const noLogs = { games: 0, totalMinutes: 0, starts: 0 };

    // 7. Transactional update loop: upsert morale_state in place
    let moraleUpdatedCount = 0;
    let promisesEvaluatedCount = 0;
    let tradeRequestsUpdatedCount = 0;

    const meta = stmts.getMetaLite.get() as { user_team_id: string | null; development: string | null } | undefined;
    const userTeamId = meta?.user_team_id ?? null;
    const zenFactor = new Map<string, number>();
    for (const row of stmts.getZenTiers.all() as Array<{ team_id: string; tier: number | null }>) {
      if (zenFactor.has(row.team_id)) continue;
      const v = perkValue({ LOCKER_ROOM_ZEN: row.tier as CoachPerkTier }, 'LOCKER_ROOM_ZEN', COACH_PERK_EFFECTS.lockerRoomZenDecay, 1);
      zenFactor.set(row.team_id, v);
    }
    for (const [t, v] of zenFactor) if (v === 1) zenFactor.delete(t);
    const teamResults = new Map<string, number[]>();
    for (const row of stmts.getRecentTeamResults.all({ season: seasonNumber, date }) as { team_id: string; lost: number }[]) {
      const results = teamResults.get(row.team_id) ?? [];
      results.push(row.lost); teamResults.set(row.team_id, results);
    }
    // Weekly eligibility is cached with both identities, never a bare mentee ID. Reuse the daily
    // roster read so a trade/waiver or a user removing a pair ends the benefit immediately.
    const dev = (meta?.development ? JSON.parse(meta.development) : undefined) as DevelopmentSettings | undefined;
    const mentees = new Set<string>();
    for (const pair of dev?.activeMentorships ?? []) {
      if (playerTeamMap.get(pair.mentorId) !== pair.teamId || playerTeamMap.get(pair.menteeId) !== pair.teamId) continue;
      const userPairs = pair.teamId === userTeamId ? dev?.mentorships?.[seasonNumber]?.[pair.teamId] : undefined;
      if (userPairs !== undefined && !userPairs.some((p) => p.mentorId === pair.mentorId && p.menteeId === pair.menteeId)) continue;
      mentees.add(pair.menteeId);
    }

    save.sqlite.transaction(() => {
      // First-time morale rows are flushed in multi-row batches (Day 1 inserts ~450 at once).
      const newMoraleRows: unknown[] = [];
      const changedMoraleRows: unknown[] = [];
      // Nearly every row shares one previous date; parse each distinct date once.
      const daysSince = new Map<string, number>();
      // Process player morale
      for (const pid of evaluatedPlayerIds) {
        const teamId = playerTeamMap.get(pid)!;
        const traits = traitsMap.get(pid) ?? {
          ego: 50,
          greed: 50,
          competitiveness: 50,
          loyalty: 50,
          temperament: 50,
          professionalism: 50,
        };

        const ovr = ovrMap.get(pid) ?? 75;
        const defaultRole = defaultRoleForOvr(ovr);
        const assignedRole = rolesMap.get(pid);
        const expectedRole = assignedRole?.role ?? defaultRole.role;
        const expectedMpg = assignedRole?.targetMpg ?? defaultRole.targetMpg;
        const starterExpected = expectedRole === 'STARTER' || expectedRole === 'FRANCHISE_STAR';

        const logs = logsMap.get(pid) ?? noLogs;
        const gamesSampled = logs.games;
        const totalMinutes = logs.totalMinutes;
        const actualMpg = gamesSampled > 0 ? totalMinutes / gamesSampled : 0;
        const startsCount = logs.starts;

        const ptEvidence: PlayingTimeEvidence = {
          actualMpg,
          expectedMpg,
          role: expectedRole,
          gamesSampled,
          starterExpected,
          startsCount,
          ego: traits.ego,
          mentored: mentees.has(pid),
        };
        const ptResult = evaluatePlayingTimeSignal(ptEvidence);
        // COACH-4 Locker Room Zen softens the reduced-minutes / bench-role signal; mentored players already have
        // P10-2's mitigation, so the two never stack (no double counting).
        const zen = zenFactor.get(teamId);
        if (zen !== undefined && ptResult.signal < 0 && !ptEvidence.mentored) ptResult.signal *= zen;

        const c = contractMap.get(pid);
        const contractEvidence: ContractEvidence = c
          ? {
              hasContract: true,
              annualSalary: c.annualSalary,
              perceivedWorth: estimateMarketValue(ovr),
              yearsRemaining: c.yearsRemaining,
              greed: traits.greed,
              ego: traits.ego,
            }
          : {
              hasContract: false,
              annualSalary: 0,
              perceivedWorth: estimateMarketValue(ovr),
              yearsRemaining: 0,
              greed: traits.greed,
              ego: traits.ego,
            };
        const contractResult = evaluateContractSignal(contractEvidence);

        const prev = existingMoraleMap.get(pid);
        // A delayed committed event is acknowledged, but cannot rewind newer derived state.
        if (prev && prev.date > date) continue;
        const priorBand = prev?.band ?? null;
        let prevComponents: Record<string, any> = {};
        if (prev?.components) {
          try {
            prevComponents = JSON.parse(prev.components);
          } catch {}
        }

        let deltaDays = 0;
        if (prev) {
          const known = daysSince.get(prev.date);
          deltaDays = known ?? Math.max(0, diffDays(prev.date, date));
          if (known === undefined) daysSince.set(prev.date, deltaDays);
        }

        const reasons: string[] = [];
        if (ptResult.explanation) reasons.push(ptResult.explanation);
        if (contractResult.explanation) reasons.push(contractResult.explanation);
        // Plan 2: MANAGEMENT_TRUST is written only by resolved contract minutes promises; keep its reason visible.
        const trust = typeof prevComponents.MANAGEMENT_TRUST === 'number' ? prevComponents.MANAGEMENT_TRUST : 0;
        if (trust <= -0.25) reasons.push('Lost trust in the front office after a broken minutes promise.');
        else if (trust >= 0.25) reasons.push('Trusts the front office after it kept a minutes promise.');

        const signals: Partial<Record<MoraleComponentType, { signal: number; sufficientEvidence: boolean }>> = {
          PLAYING_TIME: { signal: ptResult.signal, sufficientEvidence: ptResult.sufficientEvidence },
          CONTRACT: { signal: contractResult.signal, sufficientEvidence: contractResult.sufficientEvidence },
        };
        const results = teamResults.get(teamId);
        if (results && results.length >= 3) {
          const firstWin = results.indexOf(0), losses = firstWin < 0 ? results.length : firstWin;
          // Three consecutive recorded losses start a bounded -0.15 signal, capped at -0.60 at six.
          const lossSignal = losses >= 3 ? -Math.min(0.6, (losses - 2) * 0.15) : 0;
          // Winning/non-streak samples do not introduce a new neutral weight that would dilute unrelated
          // morale evidence. Once a losing signal exists, a known recovery sample can decay it toward zero.
          if (lossSignal < 0 || prevComponents.TEAM_SUCCESS !== undefined)
            signals.TEAM_SUCCESS = { signal: lossSignal * (zen ?? 1), sufficientEvidence: true };
          if (lossSignal < 0) reasons.push(`Recorded ${losses}-game losing streak in the last fourteen days.${zen === undefined ? '' : ' Locker Room Zen softens the losing-streak signal.'}`);
        }

        const reduction = calculateMorale(prevComponents, signals, traits, deltaDays, reasons);

        // Low morale tracking for trade requests: preserve or initialize _lowMoraleSince
        const nextComponents = { ...reduction.components } as Record<string, any>;
        if (reduction.morale < 40) {
          nextComponents._lowMoraleSince = prevComponents._lowMoraleSince ?? prev?.date ?? date;
        }

        // Only update row if values actually changed
        const prevReasonsStr = prev?.reasons ?? '[]';
        const newReasonsStr = JSON.stringify(reduction.reasons);
        const changed =
          !prev ||
          prev.morale !== reduction.morale ||
          prev.band !== reduction.band ||
          prevReasonsStr !== newReasonsStr;

        if (changed) {
          moraleUpdatedCount++;
          const componentsStr = JSON.stringify(nextComponents);
          if (prev) {
            changedMoraleRows.push(prev.id, date, reduction.morale, reduction.band, componentsStr, newReasonsStr);
            prev.date = date;
            prev.morale = reduction.morale;
            prev.band = reduction.band;
            prev.components = componentsStr;
            prev.reasons = newReasonsStr;
          } else {
            const newId = `world-morale:${pid}`;
            newMoraleRows.push(newId, pid, date, reduction.morale, reduction.band, componentsStr, newReasonsStr);
            existingMoraleMap.set(pid, {
              id: newId,
              player_id: pid,
              date,
              morale: reduction.morale,
              band: reduction.band,
              components: componentsStr,
              reasons: newReasonsStr,
            });
          }

          // Emit discrete event log only on milestone band transitions
          // A player's first baseline is not a transition: no event row (P9-A Day-1 cost; nothing consumes from:null).
          if (priorBand !== null && priorBand !== reduction.band) {
            stmts.insertEventLog.run(
              `world-event:morale:band:${pid}:${reduction.band}:${date}`,
              `morale:band:${pid}:${reduction.band}:${date}`,
              'MORALE_BAND_CHANGED',
              date,
              pid,
              teamId,
              JSON.stringify({ from: priorBand, to: reduction.band, morale: reduction.morale }),
              `${date}T00:00:00.000Z`,
            );
          }
        }
      }

      for (let i = 0; i < newMoraleRows.length; i += MORALE_INSERT_BATCH * 7) {
        const chunk = newMoraleRows.slice(i, i + MORALE_INSERT_BATCH * 7);
        const n = chunk.length / 7;
        (n === MORALE_INSERT_BATCH ? stmts.insertMoraleBatch : insertMoraleRows(save.sqlite, n)).run(...chunk);
      }

      for (let i = 0; i < changedMoraleRows.length; i += MORALE_INSERT_BATCH * 6) {
        const chunk = changedMoraleRows.slice(i, i + MORALE_INSERT_BATCH * 6);
        const n = chunk.length / 6;
        (n === MORALE_INSERT_BATCH ? stmts.updateMoraleBatch : updateMoraleRows(save.sqlite, n)).run(...chunk);
      }

      // 8. Evaluate active promises
      if (activePromisesRows.length > 0) {
        for (const p of activePromisesRows) {
          if (p.made_date > date || (existingMoraleMap.get(p.player_id)?.date ?? '') > date) continue;
          const logs = logsMap.get(p.player_id) ?? noLogs;
          const gamesElapsed = logs.games;
          const totalMin = logs.totalMinutes;
          const actualMpg = gamesElapsed > 0 ? totalMin / gamesElapsed : 0;
          const startsCount = logs.starts;
          const currentTeam = playerTeamMap.get(p.player_id);
          const wasTraded = currentTeam ? currentTeam !== p.team_id : true;

          const evaluation = evaluatePromise(
            {
              id: p.id,
              playerId: p.player_id,
              teamId: p.team_id,
              type: p.type,
              params: typeof p.params === 'string' ? JSON.parse(p.params) : p.params,
              madeDate: p.made_date,
              deadline: p.deadline,
              status: p.status,
              credibility: p.credibility,
              resolvedDate: p.resolved_date,
            },
            { gamesElapsed, actualMpg, startsCount, wasTraded },
            date,
          );

          if (evaluation.resolved) {
            promisesEvaluatedCount++;
            stmts.updatePromise.run(evaluation.status, date, p.id);

            // Discrete event log
            stmts.insertEventLog.run(
              `world-event:promise:eval:${p.id}:${date}`,
              `promise:eval:${p.id}:${date}`,
              'PROMISE_RESOLVED',
              date,
              p.player_id,
              p.team_id,
              JSON.stringify({ status: evaluation.status, reason: evaluation.reason }),
              `${date}T00:00:00.000Z`,
            );

            if (userTeamId && p.team_id === userTeamId) {
              const personRow = stmts.getPersonName.get(p.player_id) as any;
              const playerName = personRow ? `${personRow.first_name} ${personRow.last_name}`.trim() : p.player_id;
              const isKept = evaluation.status === 'KEPT';
              stmts.insertInbox.run(
                `world-inbox:promise:eval:${p.id}:${date}`,
                date,
                'STAFF',
                'Assistant GM',
                null,
                `Promise ${isKept ? 'Fulfilled' : 'Broken'}: ${playerName}`,
                `${playerName}: ${evaluation.reason}`,
                '[]',
                0,
                0,
              );
            }
          }
        }
      }

      // 9. Evaluate trade requests
      const activeTradeRequestMap = new Map<string, any>();
      for (const tr of activeTradeRequestRows) activeTradeRequestMap.set(tr.player_id, tr);

      const tradeCandidates = new Set<string>();
      for (const [pid] of activeTradeRequestMap) tradeCandidates.add(pid);
      for (const pid of evaluatedPlayerIds) {
        const m = existingMoraleMap.get(pid);
        if (m && m.morale < 40) tradeCandidates.add(pid);
      }

      if (tradeCandidates.size > 0) {
        // Read after this day's promise resolutions so a newly broken promise is visible
        // immediately, without one query for every candidate (including low-morale benches).
        const brokenPromisePlayers = new Set((stmts.getBrokenPromisePlayers.all() as Array<{ player_id: string }>)
          .map(row => row.player_id));
        for (const pid of tradeCandidates) {
          const slotTeam = playerTeamMap.get(pid);
          if (!slotTeam) continue;

          const currentTradeReq = activeTradeRequestMap.get(pid);
          const traits = traitsMap.get(pid) ?? {
            ego: 50,
            greed: 50,
            competitiveness: 50,
            loyalty: 50,
            temperament: 50,
            professionalism: 50,
          };
          const latestMorale = existingMoraleMap.get(pid);
          if ((latestMorale?.date ?? '') > date || (currentTradeReq?.stage_entered_date ?? '') > date) continue;
          const morale = latestMorale?.morale ?? 60;
          const daysInStage = currentTradeReq
            ? Math.max(0, diffDays(currentTradeReq.stage_entered_date, date))
            : 0;

          let consecutiveLow = 0;
          if (latestMorale?.components) {
            try {
              const comp = JSON.parse(latestMorale.components);
              if (comp._lowMoraleSince) {
                consecutiveLow = Math.max(0, diffDays(comp._lowMoraleSince, date)) + 1;
              }
            } catch {}
          }
          if (consecutiveLow === 0 && morale < 40) {
            consecutiveLow = 1;
          }

          const hasBrokenPromise = brokenPromisePlayers.has(pid);

          const evaluation = evaluateTradeRequestStage(
            currentTradeReq
              ? {
                  id: currentTradeReq.id,
                  playerId: currentTradeReq.player_id,
                  teamId: currentTradeReq.team_id,
                  stage: currentTradeReq.stage,
                  stageEnteredDate: currentTradeReq.stage_entered_date,
                  preferredDestinations:
                    typeof currentTradeReq.preferred_destinations === 'string'
                      ? JSON.parse(currentTradeReq.preferred_destinations)
                      : currentTradeReq.preferred_destinations,
                  reasons:
                    typeof currentTradeReq.reasons === 'string'
                      ? JSON.parse(currentTradeReq.reasons)
                      : (currentTradeReq.reasons ?? []),
                  resolved: Boolean(currentTradeReq.resolved),
                }
              : null,
            morale,
            daysInStage,
            consecutiveLow,
            hasBrokenPromise,
            traits,
            date,
          );

          if (evaluation.changed) {
            tradeRequestsUpdatedCount++;
            if (evaluation.newStage === 'NONE') {
              if (currentTradeReq) {
                stmts.updateTrade.run(
                  'NONE',
                  date,
                  JSON.stringify(evaluation.reasons),
                  currentTradeReq.leaked_date,
                  currentTradeReq.public_date,
                  1,
                  currentTradeReq.id,
                );
              }
            } else if (currentTradeReq) {
              const leakedDate = evaluation.newStage === 'LEAKED' ? date : currentTradeReq.leaked_date;
              const publicDate = evaluation.newStage === 'PUBLIC_DEMAND' ? date : currentTradeReq.public_date;
              stmts.updateTrade.run(
                evaluation.newStage,
                date,
                JSON.stringify(evaluation.reasons),
                leakedDate,
                publicDate,
                0,
                currentTradeReq.id,
              );
            } else {
              stmts.insertTrade.run(
                `world-trade:${pid}:${evaluation.newStage}:${date}`,
                pid,
                slotTeam,
                evaluation.newStage,
                date,
                '[]',
                JSON.stringify(evaluation.reasons),
                0,
              );
            }

            // Discrete event log
            stmts.insertEventLog.run(
              `world-event:trade_request:stage:${pid}:${evaluation.newStage}:${date}`,
              `trade_request:stage:${pid}:${evaluation.newStage}:${date}`,
              'TRADE_REQUEST_STAGE_CHANGED',
              date,
              pid,
              slotTeam,
              JSON.stringify({ stage: evaluation.newStage, reasons: evaluation.reasons }),
              `${date}T00:00:00.000Z`,
            );

            // User inbox notification
            if (userTeamId && slotTeam === userTeamId && evaluation.newStage !== 'NONE') {
              const personRow = stmts.getPersonName.get(pid) as any;
              const playerName = personRow ? `${personRow.first_name} ${personRow.last_name}`.trim() : pid;

              let subject = '';
              let category = 'STAFF';
              let from = 'Front office';
              if (evaluation.newStage === 'PRIVATE_GRUMBLING') {
                subject = `Discontent Report: ${playerName}`;
                from = 'Assistant GM';
              } else if (evaluation.newStage === 'PRIVATE_REQUEST') {
                subject = `Meeting Requested: ${playerName} requests trade`;
                from = 'Player Representation';
              } else if (evaluation.newStage === 'LEAKED') {
                subject = `Media Report: ${playerName} trade request made public`;
                category = 'MEDIA';
                from = 'League Sources';
              } else if (evaluation.newStage === 'PUBLIC_DEMAND') {
                subject = `Public Statement: ${playerName} demands immediate trade`;
                category = 'MEDIA';
                from = 'Press Wire';
              }

              if (subject) {
                stmts.insertInbox.run(
                  `world-inbox:trade_request:stage:${pid}:${evaluation.newStage}:${date}`,
                  date,
                  category,
                  from,
                  null,
                  subject,
                  `${playerName}: ${evaluation.reasons.join('\n')}`,
                  '[]',
                  0,
                  0,
                );
              }
            }
          }
        }
      }
    })();

    return {
      applied: true,
      duplicate: false,
      eventId: opts.eventId ?? `tick:${date}`,
      eventKind: 'WORLD_DAY_TICK',
      moraleUpdatedCount,
      promisesEvaluatedCount,
      tradeRequestsUpdatedCount,
    };
  }

  /**
   * Reads player morale summary, transparent explanations, active promises, and trade request status.
   */
  readPlayerMorale(save: SaveHandle, playerId: string): PlayerMoraleSummaryDto | null {
    const row = save.sqlite
      .prepare('SELECT id, morale, band, components, reasons FROM morale_state WHERE player_id = ?')
      .get(playerId) as
      | {
          id: string;
          morale: number;
          band: MoraleBand;
          components: string;
          reasons: string | null;
        }
      | undefined;

    const activePromises = save.db
      .select()
      .from(promise)
      .where(eq(promise.playerId, playerId))
      .all()
      .filter((p) => p.status === 'ACTIVE')
      .map((p) => {
        let descStr: string = p.type;
        const params = (typeof p.params === 'string' ? JSON.parse(p.params) : p.params) as Record<string, any>;
        if (p.type === 'PLAYING_TIME') {
          descStr = `Guaranteed ${params.targetMpg ?? 20} MPG for ${params.gamesCount ?? 20} games`;
        } else if (p.type === 'STARTING_SPOT') {
          descStr = `Starting spot guarantee for ${params.gamesCount ?? 20} games`;
        } else if (p.type === 'NOT_TRADE') {
          descStr = `Promise not to trade player`;
        }
        return {
          id: p.id,
          type: p.type,
          deadline: p.deadline,
          description: descStr,
        };
      });

    const activeTradeReq = save.sqlite
      .prepare('SELECT stage, stage_entered_date, reasons FROM trade_request WHERE player_id = ? AND resolved = 0')
      .get(playerId) as
      | {
          stage: TradeRequestStage;
          stage_entered_date: string;
          reasons: string | null;
        }
      | undefined;

    if (!row) {
      return {
        morale: 60,
        band: 'CONTENT',
        components: {},
        reasons: ['No evaluation recorded yet.'],
        tradeRequest: null,
        activePromises,
      };
    }

    let parsedComponents = {};
    try {
      parsedComponents = JSON.parse(row.components);
    } catch {}

    let parsedReasons: string[] = [];
    try {
      if (row.reasons) parsedReasons = JSON.parse(row.reasons);
    } catch {}

    let trReasons: string[] = [];
    try {
      if (activeTradeReq?.reasons) trReasons = JSON.parse(activeTradeReq.reasons);
    } catch {}

    return {
      morale: row.morale,
      band: row.band,
      components: parsedComponents,
      reasons: parsedReasons,
      tradeRequest: activeTradeReq
        ? {
            stage: activeTradeReq.stage,
            enteredDate: activeTradeReq.stage_entered_date,
            reasons: trReasons,
          }
        : null,
      activePromises,
    };
  }

  /**
   * Creates an explicit user promise with full conflict validation (Slice 2).
   */
  createPromise(
    save: SaveHandle,
    candidate: {
      playerId: string;
      teamId: string;
      type: PromiseType;
      params: Record<string, unknown>;
      deadline?: IsoDate | null;
    },
  ): { success: boolean; error?: string; promise?: PromiseRecord } {
    const meta = save.db.select().from(saveMeta).get();
    if (!meta) throw new Error('save_meta missing');

    const activePromises = save.db
      .select()
      .from(promise)
      .where(eq(promise.status, 'ACTIVE'))
      .all()
      .map((p) => ({
        id: p.id,
        playerId: p.playerId,
        teamId: p.teamId,
        type: p.type,
        params: p.params as Record<string, unknown>,
        madeDate: p.madeDate,
        deadline: p.deadline,
        status: p.status,
        credibility: p.credibility,
        resolvedDate: p.resolvedDate,
      }));

    const conflict = detectPromiseConflicts(activePromises, candidate);
    if (conflict.conflicts) {
      return { success: false, error: conflict.reason ?? 'Conflicting promise' };
    }

    let createdPromise: PromiseRecord | undefined;
    save.sqlite.transaction(() => {
      const inserted = save.db
        .insert(promise)
        .values({
          id: randomUUID(),
          playerId: candidate.playerId,
          teamId: candidate.teamId,
          type: candidate.type,
          params: candidate.params,
          madeDate: meta.currentDate,
          deadline: candidate.deadline ?? null,
          status: 'ACTIVE',
          credibility: 1.0,
          resolvedDate: null,
        })
        .returning()
        .get();

      createdPromise = {
        id: inserted.id,
        playerId: inserted.playerId,
        teamId: inserted.teamId,
        type: inserted.type,
        params: inserted.params as Record<string, unknown>,
        madeDate: inserted.madeDate,
        deadline: inserted.deadline,
        status: inserted.status,
        credibility: inserted.credibility,
        resolvedDate: inserted.resolvedDate,
      };

      // Emit discrete PROMISE_MADE event
      save.db
        .insert(moraleEventLog)
        .values({
          id: `world-event:promise:made:${inserted.id}`,
          eventId: `promise:made:${inserted.id}`,
          eventKind: 'PROMISE_MADE',
          date: meta.currentDate,
          playerId: candidate.playerId,
          teamId: candidate.teamId,
          payload: { promiseId: inserted.id, type: candidate.type, params: candidate.params },
          consumedAt: `${meta.currentDate}T00:00:00.000Z`,
        })
        .run();
    })();

    if (!createdPromise) {
      return { success: false, error: 'Failed to create promise' };
    }

    return { success: true, promise: createdPromise };
  }
}

export const worldService = new WorldService();
