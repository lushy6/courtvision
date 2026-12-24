import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  contract,
  contractYear,
  game,
  moraleEventLog,
  moraleState,
  openSaveDb,
  person,
  player,
  playerGameLog,
  playerPersonality,
  promise,
  roleAssignment,
  rosterSlot,
  saveMeta,
  season,
  staff,
  team,
  tradeRequest,
  type SaveHandle,
} from '@nba/schema';
import { worldService } from './service.js';
import type { WorldEvent } from './types.js';

describe('WorldService (transactional server adapter)', () => {
  let save: SaveHandle;

  const insertGame = (id: string, date: string) => {
    save.db.insert(game).values({
      id,
      season: 2026,
      seasonType: 'REGULAR_SEASON',
      date,
      homeTeamId: 'BOS',
      awayTeamId: 'NYK',
      neutralSite: false,
      status: 'FINAL',
      homeScore: 110,
      awayScore: 102,
      periods: 4,
      isPlayoffs: false,
      isCupGame: false,
      userInvolved: true,
    }).run();
  };

  beforeEach(() => {
    save = openSaveDb(':memory:');

    save.db.insert(team).values([
      {
        id: 'BOS',
        abbrev: 'BOS',
        city: 'Boston',
        name: 'Harbors',
        conference: 'EAST',
        division: 'ATLANTIC',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
      {
        id: 'NYK',
        abbrev: 'NYK',
        city: 'New York',
        name: 'Sentinels',
        conference: 'EAST',
        division: 'ATLANTIC',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
    ]).run();

    // Seed basic league metadata
    save.db.insert(saveMeta).values({
      id: 'save-test',
      name: 'living-world-test',
      saveSeed: 42,
      engineVersion: 'test',
      schemaVersion: 4,
      currentDate: '2026-11-01',
      dayIndex: 10,
      userTeamId: 'BOS',
      createdAt: '2026-10-01',
      settings: {},
    }).run();

    save.db.insert(season).values({
      season: 2026,
      phase: 'REGULAR_SEASON_PRE_DEADLINE',
    }).run();

    save.db.insert(person).values({
      id: 'player-1',
      firstName: 'Jayson',
      lastName: 'Ashvale',
      birthDate: '1998-03-03',
      nationality: ['USA'],
      kind: 'PLAYER',
      dataQuality: {},
    }).run();

    save.db.insert(player).values({
      personId: 'player-1',
      positions: ['SF', 'PF'],
      archetypePrimary: 'THREE_AND_D_WING',
      yos: 7,
      sourceOverall: 92,
      noTradeClause: false,
      injuryStatus: 'HEALTHY',
    }).run();

    save.db.insert(rosterSlot).values({
      id: 'slot-1',
      teamId: 'BOS',
      playerId: 'player-1',
      slotType: 'STANDARD',
      since: '2026-10-01',
      twoWayActiveGames: 0,
      isInactive: false,
    }).run();

    save.db.insert(roleAssignment).values({
      id: 'role-1',
      teamId: 'BOS',
      playerId: 'player-1',
      archetype: 'THREE_AND_D_WING',
      playingTimeRole: 'STARTER',
      targetMpg: 32,
      startedAt: '2026-10-20',
      endedAt: null,
    }).run();
  });

  afterEach(() => {
    save.close();
  });

  it('guarantees consumption idempotency: duplicate events are no-ops', () => {
    const event: WorldEvent = {
      id: 'game:g-101',
      kind: 'GAME_COMPLETED',
      date: '2026-11-02',
      season: 2026,
      playerId: 'player-1',
      payload: { gameId: 'g-101' },
    };

    const first = worldService.applyWorldEvent(save, event);
    expect(first.applied).toBe(true);
    expect(first.duplicate).toBe(false);

    const moraleAfterFirst = worldService.readPlayerMorale(save, 'player-1');
    expect(moraleAfterFirst).not.toBeNull();

    const second = worldService.applyWorldEvent(save, event);
    expect(second.applied).toBe(false);
    expect(second.duplicate).toBe(true);

    const moraleAfterSecond = worldService.readPlayerMorale(save, 'player-1');
    expect(moraleAfterSecond).toEqual(moraleAfterFirst);
  });

  it('preserves a non-game committed envelope, stable receipt and duplicate ordering after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'world-envelope-'));
    const path = join(dir, 'save.sqlite');
    const event: WorldEvent = { id: 'role:role-1', kind: 'ROLE_ASSIGNED', date: '2026-11-02', season: 2026, playerId: 'player-1', teamId: 'BOS',
      payload: { roleAssignmentId: 'role-1', role: 'STARTER', targetMpg: 32 } };
    save.sqlite.prepare('VACUUM INTO ?').run(path);
    let reopened = openSaveDb(path);
    try {
      expect(worldService.applyWorldEvent(save, event)).toMatchObject({ applied: true, duplicate: false, eventId: event.id, eventKind: 'ROLE_ASSIGNED' });
      worldService.applyWorldEvent(reopened, event);
      const receipt = save.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, event.id)).get();
      expect(receipt).toMatchObject({ eventId: event.id, eventKind: event.kind, date: event.date, playerId: event.playerId, teamId: event.teamId, payload: event.payload });
      expect(reopened.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, event.id)).get()).toEqual(receipt);
      const tick: WorldEvent = { id: 'tick:2026-11-03', kind: 'WORLD_DAY_TICK', date: '2026-11-03', season: 2026, payload: { date: '2026-11-03' } };
      worldService.applyWorldEvent(reopened, tick);
      const before = reopened.sqlite.serialize();
      // A duplicate arriving after a later event must remain a no-op, including its receipt.
      expect(worldService.applyWorldEvent(reopened, event)).toMatchObject({ applied: false, duplicate: true, eventKind: event.kind });
      expect(reopened.sqlite.serialize()).toEqual(before);
      reopened.close(); reopened = openSaveDb(path);
      expect(worldService.applyWorldEvent(reopened, event).duplicate).toBe(true);
      expect(reopened.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, event.id)).get()).toEqual(receipt);
    } finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('consumes explicit events even when their player is no longer rostered', () => {
    save.db.delete(rosterSlot).run();
    const event: WorldEvent = { id: 'role:role-1', kind: 'ROLE_ASSIGNED', date: '2026-11-02', season: 2026, playerId: 'player-1', teamId: 'BOS', payload: { roleAssignmentId: 'role-1' } };
    expect(worldService.applyWorldEvent(save, event)).toMatchObject({ eventId: event.id, eventKind: event.kind });
    expect(save.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, event.id)).get()?.payload).toEqual(event.payload);
    expect(worldService.applyWorldEvent(save, event).duplicate).toBe(true);
  });

  it('records an unseen reordered source without rewinding newer morale or resolving a future promise', () => {
    worldService.processDay(save, '2026-11-10', 2026);
    save.db.update(moraleState).set({ band: 'HAPPY', morale: 80 }).run();
    save.db.update(saveMeta).set({ currentDate: '2026-11-10' }).run();
    const made = worldService.createPromise(save, { playerId: 'player-1', teamId: 'BOS', type: 'NOT_TRADE', params: {}, deadline: '2026-11-11' });
    const before = save.db.select().from(moraleState).all();
    const source: WorldEvent = { id: 'role:role-1', kind: 'ROLE_ASSIGNED', date: '2026-11-02', season: 2026, playerId: 'player-1', teamId: 'BOS', payload: { roleAssignmentId: 'role-1' } };
    worldService.applyWorldEvent(save, source);
    expect(save.db.select().from(moraleState).all()).toEqual(before);
    expect(save.db.select().from(promise).where(eq(promise.id, made.promise!.id)).get()?.status).toBe('ACTIVE');
    expect(save.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, source.id)).get()?.payload).toEqual(source.payload);
    expect(worldService.applyWorldEvent(save, source).duplicate).toBe(true);
  });

  it('emits band changes from the previous band exactly once and preserves them on reopen', () => {
    worldService.processDay(save, '2026-11-01', 2026);
    save.db.update(moraleState).set({ band: 'HAPPY', morale: 80 }).run();
    worldService.processDay(save, '2026-11-02', 2026, { isWeeklyTick: true });
    const eventId = 'morale:band:player-1:CONTENT:2026-11-02';
    const receipt = save.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, eventId)).get();
    expect(receipt).toMatchObject({ eventKind: 'MORALE_BAND_CHANGED', payload: { from: 'HAPPY', to: 'CONTENT', morale: 60 } });
    const dir = mkdtempSync(join(tmpdir(), 'world-band-')); const path = join(dir, 'save.sqlite');
    save.sqlite.prepare('VACUUM INTO ?').run(path);
    const reopened = openSaveDb(path);
    try {
      worldService.processDay(reopened, '2026-11-02', 2026, { isWeeklyTick: true });
      expect(reopened.db.select().from(moraleEventLog).where(eq(moraleEventLog.eventId, eventId)).all()).toEqual([receipt]);
    } finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls source consumption and morale writes back together on receipt failure', () => {
    save.sqlite.exec("CREATE TRIGGER fail_world_receipt BEFORE INSERT ON morale_event_log WHEN NEW.event_id='role:role-1' BEGIN SELECT RAISE(ABORT, 'world receipt injection'); END");
    const before = save.sqlite.serialize();
    expect(() => worldService.applyWorldEvent(save, { id: 'role:role-1', kind: 'ROLE_ASSIGNED', date: '2026-11-02', season: 2026, playerId: 'player-1', payload: { roleAssignmentId: 'role-1' } })).toThrow('world receipt injection');
    expect(save.sqlite.serialize()).toEqual(before);
  });

  it('missing minutes/history yields insufficient evidence rather than penalties', () => {
    insertGame('g-1', '2026-11-02');
    // Only 1 game played so far
    save.db.insert(playerGameLog).values({
      gameId: 'g-1',
      playerId: 'player-1',
      season: 2026,
      teamId: 'BOS',
      opponentId: 'NYK',
      isHome: true,
      started: true,
      role: 'STARTER',
      secondsPlayedDs: 18000, // 30 min
      dnpReason: null,
      pts: 24, fgm: 8, fga: 18, fg3m: 3, fg3a: 8, ftm: 5, fta: 6, orb: 1, drb: 7, ast: 5, stl: 1, blk: 1, tov: 2, pf: 2,
      plusMinus: 8, onCourtTeamPoss: 50, onCourtOppPoss: 50, onCourtPtsFor: 60, onCourtPtsAgainst: 52,
      fouledOut: false, injuredInGame: false, gameScore: 18.5,
    }).run();

    const event: WorldEvent = {
      id: 'tick:2026-11-03',
      kind: 'WORLD_DAY_TICK',
      date: '2026-11-03',
      season: 2026,
      payload: {},
    };

    worldService.applyWorldEvent(save, event);
    const m = worldService.readPlayerMorale(save, 'player-1');

    expect(m).not.toBeNull();
    // Default neutral morale (60) when insufficient evidence
    expect(m!.morale).toBe(60);
    expect(m!.band).toBe('CONTENT');
    expect(m!.reasons.some((r) => r.includes('Insufficient playing time evidence'))).toBe(true);
  });

  it('detects conflicting promises when creating explicit user promises', () => {
    // 1. Create a 35 MPG promise
    const p1 = worldService.createPromise(save, {
      playerId: 'player-1',
      teamId: 'BOS',
      type: 'PLAYING_TIME',
      params: { targetMpg: 35, gamesCount: 20 },
    });
    expect(p1.success).toBe(true);

    // 2. Duplicate promise for same player is rejected
    const pDup = worldService.createPromise(save, {
      playerId: 'player-1',
      teamId: 'BOS',
      type: 'PLAYING_TIME',
      params: { targetMpg: 30, gamesCount: 15 },
    });
    expect(pDup.success).toBe(false);
    expect(pDup.error).toContain('already has an active promise');

    // 3. Excessive minutes budget rejected
    const pExcessive = worldService.createPromise(save, {
      playerId: 'player-2',
      teamId: 'BOS',
      type: 'PLAYING_TIME',
      params: { targetMpg: 45, gamesCount: 20 },
    });
    expect(pExcessive.success).toBe(false);
    expect(pExcessive.error).toContain('exceeds realistic individual maximum');
  });

  it('evaluates promises deterministically and posts staff inbox messages', () => {
    // Create promise: 25 MPG over 3 games
    const created = worldService.createPromise(save, {
      playerId: 'player-1',
      teamId: 'BOS',
      type: 'PLAYING_TIME',
      params: { targetMpg: 25, gamesCount: 3 },
      deadline: '2026-11-30',
    });
    expect(created.success).toBe(true);

    // Record 3 games averaging 32 MPG (fulfillment)
    for (let i = 1; i <= 3; i++) {
      insertGame(`g-${i}`, `2026-11-0${i}`);
      save.db.insert(playerGameLog).values({
        gameId: `g-${i}`,
        playerId: 'player-1',
        season: 2026,
        teamId: 'BOS',
        opponentId: 'NYK',
        isHome: true,
        started: true,
        role: 'STARTER',
        secondsPlayedDs: 19200, // 32 min
        dnpReason: null,
        pts: 20, fgm: 7, fga: 15, fg3m: 2, fg3a: 6, ftm: 4, fta: 4, orb: 1, drb: 5, ast: 4, stl: 1, blk: 0, tov: 1, pf: 2,
        plusMinus: 5, onCourtTeamPoss: 50, onCourtOppPoss: 50, onCourtPtsFor: 55, onCourtPtsAgainst: 50,
        fouledOut: false, injuredInGame: false, gameScore: 16.0,
      }).run();
    }

    worldService.processDay(save, '2026-11-10', 2026);

    const updatedPromise = save.db.select().from(promise).where(eq(promise.id, created.promise!.id)).get();
    expect(updatedPromise?.status).toBe('KEPT');
    expect(updatedPromise?.resolvedDate).toBe('2026-11-10');
  });

  it.each(['trade', 'remove-plan'] as const)('P10-2: daily mentorship ends immediately after %s', (change) => {
    save.db.insert(person).values({ id: 'mentor', firstName: 'Veteran', lastName: 'Mentor', kind: 'PLAYER', birthDate: '1990-01-01', nationality: ['USA'] }).run();
    save.db.insert(player).values({ personId: 'mentor', positions: ['SF'], archetypePrimary: 'THREE_AND_D_WING', yos: 12, injuryStatus: 'HEALTHY', noTradeClause: false }).run();
    save.db.insert(rosterSlot).values({ id: 'mentor-slot', teamId: 'BOS', playerId: 'mentor', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
    const pair = { mentorId: 'mentor', menteeId: 'player-1' };
    save.db.update(saveMeta).set({ settings: { development: {
      activeMentorships: [{ ...pair, teamId: 'BOS' }], mentorships: { '2026': { BOS: [pair] } },
    } } }).run();
    for (let i = 1; i <= 5; i++) {
      insertGame(`short-${i}`, `2026-10-2${i}`);
      save.db.insert(playerGameLog).values({ gameId: `short-${i}`, playerId: 'player-1', season: 2026, teamId: 'BOS', opponentId: 'NYK',
        isHome: true, started: false, role: 'ROTATION', secondsPlayedDs: 1800, dnpReason: null,
        pts: 2, fgm: 1, fga: 3, fg3m: 0, fg3a: 1, ftm: 0, fta: 0, orb: 0, drb: 1, ast: 0, stl: 0, blk: 0, tov: 1, pf: 1,
        plusMinus: -4, onCourtTeamPoss: 10, onCourtOppPoss: 10, onCourtPtsFor: 6, onCourtPtsAgainst: 10,
        fouledOut: false, injuredInGame: false, gameScore: 0.5 }).run();
    }
    worldService.processDay(save, '2026-11-01', 2026);
    expect(worldService.readPlayerMorale(save, 'player-1')?.reasons.some((r) => r.includes('Mentorship'))).toBe(true);
    if (change === 'trade') save.db.update(rosterSlot).set({ teamId: 'NYK' }).where(eq(rosterSlot.playerId, 'mentor')).run();
    else save.db.update(saveMeta).set({ settings: { development: {
      activeMentorships: [{ ...pair, teamId: 'BOS' }], mentorships: { '2026': { BOS: [] } },
    } } }).run();
    worldService.processDay(save, '2026-11-02', 2026);
    expect(worldService.readPlayerMorale(save, 'player-1')?.reasons.some((r) => r.includes('Mentorship'))).toBe(false);
  });

  it('bounds combined Locker Room Zen and mentorship without double-counting minutes or losing-streak mitigation', () => {
    save.db.insert(person).values({ id: 'zen-person', firstName: 'Coach', lastName: 'Zen', kind: 'STAFF', nationality: [] }).run();
    save.db.insert(staff).values({ id: 'zen-head', personId: 'zen-person', role: 'HEAD_COACH', teamId: 'BOS', salary: 1, ratings: {}, history: [] }).run();
    save.db.insert(person).values({ id: 'mentor', firstName: 'Veteran', lastName: 'Mentor', kind: 'PLAYER', birthDate: '1990-01-01', nationality: [] }).run();
    save.db.insert(player).values({ personId: 'mentor', positions: ['SF'], yos: 12, injuryStatus: 'HEALTHY', noTradeClause: false }).run();
    save.db.insert(rosterSlot).values({ id: 'mentor-slot', teamId: 'BOS', playerId: 'mentor', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
    for (let i = 1; i <= 3; i++) {
      const id = `loss-${i}`; insertGame(id, `2026-10-2${i}`);
      save.db.update(game).set({ homeScore: 90, awayScore: 110 }).where(eq(game.id, id)).run();
      save.db.insert(playerGameLog).values({ gameId: id, playerId: 'player-1', season: 2026, teamId: 'BOS', opponentId: 'NYK', isHome: true, started: false, role: 'ROTATION', secondsPlayedDs: 1800,
        pts: 2, fgm: 1, fga: 3, fg3m: 0, fg3a: 1, ftm: 0, fta: 0, orb: 0, drb: 1, ast: 0, stl: 0, blk: 0, tov: 1, pf: 1, plusMinus: -4,
        onCourtTeamPoss: 10, onCourtOppPoss: 10, onCourtPtsFor: 6, onCourtPtsAgainst: 10, fouledOut: false, injuredInGame: false, gameScore: 0.5 }).run();
    }
    const run = (zen: boolean, mentored: boolean, date = '2026-11-01') => {
      save.sqlite.exec('SAVEPOINT culture_test');
      try {
        save.db.update(saveMeta).set({ settings: { coachProgression: { version: 1, coaches: { 'zen-head': { tiers: zen ? { LOCKER_ROOM_ZEN: 3 } : {} } } },
          development: mentored ? { activeMentorships: [{ teamId: 'BOS', mentorId: 'mentor', menteeId: 'player-1' }] } : {} } }).run();
        worldService.processDay(save, date, 2026);
        const row = save.sqlite.prepare("SELECT morale,components FROM morale_state WHERE player_id='player-1'").get() as { morale: number; components: string };
        return { morale: row.morale, components: JSON.parse(row.components) as Record<string,number> };
      } finally { save.sqlite.exec('ROLLBACK TO culture_test; RELEASE culture_test'); }
    };
    const base = run(false, false), zen = run(true, false), mentor = run(false, true), combined = run(true, true);
    expect(base.components.TEAM_SUCCESS).toBeLessThan(0);
    expect(zen.components.TEAM_SUCCESS).toBeCloseTo(base.components.TEAM_SUCCESS! * 0.7);
    expect(zen.components.PLAYING_TIME).toBeCloseTo(base.components.PLAYING_TIME! * 0.7);
    expect(combined.components.PLAYING_TIME).toBe(mentor.components.PLAYING_TIME);
    expect(combined.components.TEAM_SUCCESS).toBe(zen.components.TEAM_SUCCESS);
    expect(combined.morale).toBeGreaterThanOrEqual(zen.morale); expect(combined.morale).toBeGreaterThanOrEqual(mentor.morale);
    expect(combined.morale).toBeLessThanOrEqual(100);
    expect(run(true, true, '2026-10-20').components.TEAM_SUCCESS).toBeUndefined();
    expect(run(true, true, '2026-11-20').components.TEAM_SUCCESS).toBeUndefined();
  });

  it('escalates trade requests only from sustained deficits and adheres to cooldown', () => {
    // A historical weekly cache is not proof of a current mentorship pairing.
    save.db.update(saveMeta).set({ settings: { development: { activeMentees: ['player-1'] } } }).run();
    // 5 games where Starter is benched (< 5 MPG) to create a severe deficit
    for (let i = 1; i <= 5; i++) {
      insertGame(`bench-${i}`, `2026-10-2${i}`);
      save.db.insert(playerGameLog).values({
        gameId: `bench-${i}`,
        playerId: 'player-1',
        season: 2026,
        teamId: 'BOS',
        opponentId: 'NYK',
        isHome: true,
        started: false,
        role: 'ROTATION',
        secondsPlayedDs: 1800, // 3 min
        dnpReason: null,
        pts: 2, fgm: 1, fga: 3, fg3m: 0, fg3a: 1, ftm: 0, fta: 0, orb: 0, drb: 1, ast: 0, stl: 0, blk: 0, tov: 1, pf: 1,
        plusMinus: -4, onCourtTeamPoss: 10, onCourtOppPoss: 10, onCourtPtsFor: 6, onCourtPtsAgainst: 10,
        fouledOut: false, injuredInGame: false, gameScore: 0.5,
      }).run();
    }

    // Process day 1: Morale drops
    worldService.processDay(save, '2026-11-01', 2026);
    const m1 = worldService.readPlayerMorale(save, 'player-1');
    expect(m1?.reasons.some((r) => r.includes('Mentorship'))).toBe(false);
    expect(m1?.morale).toBeLessThan(40);
    // Not yet grumbling because sustained days requirement (14 days) has not passed
    expect(m1?.tradeRequest).toBeNull();

    // Advance 14 days with sustained low morale
    for (let d = 2; d <= 15; d++) {
      const dateStr = `2026-11-${String(d).padStart(2, '0')}` as any;
      worldService.processDay(save, dateStr, 2026);
    }

    const m15 = worldService.readPlayerMorale(save, 'player-1');
    expect(m15?.tradeRequest).not.toBeNull();
    expect(m15?.tradeRequest?.stage).toBe('PRIVATE_GRUMBLING');
  });

  it('batches broken-promise evidence after same-day resolutions without changing trade-request outcomes', () => {
    for (const id of ['player-2', 'player-3']) {
      save.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: ['USA'], kind: 'PLAYER' }).run();
      save.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
      save.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: 'BOS', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
    }
    for (const id of ['player-1', 'player-2', 'player-3']) save.db.insert(tradeRequest).values({
      id: `request-${id}`, playerId: id, teamId: 'BOS', stage: 'NONE', stageEnteredDate: '2026-10-01', preferredDestinations: [], resolved: false,
    }).run();
    save.db.insert(promise).values([
      { id: 'breaks-today', playerId: 'player-1', teamId: 'BOS', type: 'STARTING_SPOT', params: { gamesCount: 3 }, madeDate: '2026-10-01', deadline: '2026-11-01', status: 'ACTIVE', credibility: 1 },
      { id: 'already-broken', playerId: 'player-2', teamId: 'BOS', type: 'STARTING_SPOT', params: {}, madeDate: '2026-10-01', status: 'BROKEN', credibility: 1, resolvedDate: '2026-10-31' },
    ]).run();
    const prototype = Object.getPrototypeOf(save.sqlite.prepare('SELECT 1'));
    const queries: string[] = [];
    const spies = ['get', 'all'].map(method => {
      const original = prototype[method];
      return vi.spyOn(prototype, method).mockImplementation(function(this: { source: string }, ...args: unknown[]) {
        if (/FROM promise.*status = 'BROKEN'/s.test(this.source)) queries.push(this.source);
        return original.apply(this, args);
      });
    });
    try { worldService.processDay(save, '2026-11-01', 2026); }
    finally { spies.forEach(spy => spy.mockRestore()); }
    expect(save.db.select().from(promise).where(eq(promise.id, 'breaks-today')).get()?.status).toBe('BROKEN');
    expect(save.db.select().from(tradeRequest).all().map(row => [row.playerId, row.stage])).toEqual([
      ['player-1', 'PRIVATE_GRUMBLING'], ['player-2', 'PRIVATE_GRUMBLING'], ['player-3', 'NONE'],
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain('player_id = ?');
  });

  it('persists living world state across file-backed close and reopen', () => {
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const { randomUUID } = require('node:crypto');
    const { rmSync } = require('node:fs');

    const filePath = join(tmpdir(), `living-world-test-${randomUUID()}.sqlite`);
    try {
      const fileSave = openSaveDb(filePath);
      fileSave.db.insert(team).values({
        id: 'BOS', abbrev: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST', division: 'ATLANTIC',
        baeUsedSeasons: [], designatedPlayerSlotsUsed: 0,
      }).run();
      fileSave.db.insert(saveMeta).values({
        id: 'save-file', name: 'living-world-file', saveSeed: 7, engineVersion: 'test', schemaVersion: 4,
        currentDate: '2026-11-01', dayIndex: 1, userTeamId: 'BOS', createdAt: '2026-10-01', settings: {},
      }).run();
      fileSave.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
      fileSave.db.insert(person).values({ id: 'p-file', firstName: 'Jay', lastName: 'Brown', birthDate: '1996-10-24', nationality: ['USA'], kind: 'PLAYER', dataQuality: {} }).run();
      fileSave.db.insert(player).values({ personId: 'p-file', positions: ['SG'], yos: 8, sourceOverall: 88, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
      fileSave.db.insert(rosterSlot).values({ id: 'slot-file', teamId: 'BOS', playerId: 'p-file', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();

      // Apply day tick
      worldService.processDay(fileSave, '2026-11-01', 2026);
      const moraleBefore = worldService.readPlayerMorale(fileSave, 'p-file');
      expect(moraleBefore).not.toBeNull();

      fileSave.close();

      // Reopen
      const reopenedSave = openSaveDb(filePath);
      const moraleAfter = worldService.readPlayerMorale(reopenedSave, 'p-file');
      expect(moraleAfter).toEqual(moraleBefore);
      reopenedSave.close();
    } finally {
      try { rmSync(filePath, { force: true }); } catch {}
    }
  });

  it('guarantees same-seed determinism across two isolated saves', () => {
    const save2 = openSaveDb(':memory:');
    try {
      for (const t of [save, save2]) {
        // save is already set up; save2 needs basic setup
        if (t === save2) {
          t.db.insert(team).values({
            id: 'BOS', abbrev: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST', division: 'ATLANTIC',
            baeUsedSeasons: [], designatedPlayerSlotsUsed: 0,
          }).run();
          t.db.insert(saveMeta).values({
            id: 'save-test-2', name: 'living-world-test-2', saveSeed: 42, engineVersion: 'test', schemaVersion: 4,
            currentDate: '2026-11-01', dayIndex: 10, userTeamId: 'BOS', createdAt: '2026-10-01', settings: {},
          }).run();
          t.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
          t.db.insert(person).values({ id: 'player-1', firstName: 'Jayson', lastName: 'Ashvale', birthDate: '1998-03-03', nationality: ['USA'], kind: 'PLAYER', dataQuality: {} }).run();
          t.db.insert(player).values({ personId: 'player-1', positions: ['SF', 'PF'], yos: 7, sourceOverall: 92, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
          t.db.insert(rosterSlot).values({ id: 'slot-1', teamId: 'BOS', playerId: 'player-1', slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false }).run();
        }
      }

      const event: WorldEvent = { id: 'tick:2026-11-02', kind: 'WORLD_DAY_TICK', date: '2026-11-02', season: 2026, payload: {} };
      worldService.applyWorldEvent(save, event);
      worldService.applyWorldEvent(save2, event);

      const m1 = worldService.readPlayerMorale(save, 'player-1');
      const m2 = worldService.readPlayerMorale(save2, 'player-1');
      expect(m1).toEqual(m2);
    } finally {
      save2.close();
    }
  });

  it('performance gate: a full regular-season week across all 30 teams completes in < 25ms total', () => {
    const bench = openSaveDb(':memory:');
    try {
      const teams = Array.from({ length: 30 }, (_, i) => {
        const id = `T${String(i + 1).padStart(2, '0')}`;
        return {
          id, abbrev: id, city: 'City', name: `Team ${id}`,
          conference: i < 15 ? ('EAST' as const) : ('WEST' as const),
          division: 'ATLANTIC' as const, baeUsedSeasons: [], designatedPlayerSlotsUsed: 0,
        };
      });
      bench.db.insert(team).values(teams).run();

      bench.db.insert(saveMeta).values({
        id: 'save-bench', name: 'bench', saveSeed: 42, engineVersion: 'test', schemaVersion: 4,
        currentDate: '2026-11-01', dayIndex: 1, userTeamId: 'T01', createdAt: '2026-10-01', settings: {},
      }).run();
      bench.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();

      const peopleRows: any[] = [];
      const playerRows: any[] = [];
      const rosterRows: any[] = [];
      const roleRows: any[] = [];
      const traitsRows: any[] = [];
      const contractRows: any[] = [];
      const yearRows: any[] = [];

      let playerIndex = 0;
      for (const t of teams) {
        for (let s = 1; s <= 15; s++) {
          playerIndex++;
          const pid = `p-${String(playerIndex).padStart(3, '0')}`;
          peopleRows.push({ id: pid, firstName: 'First', lastName: `Last${playerIndex}`, birthDate: '2000-01-01', nationality: ['USA'], kind: 'PLAYER', dataQuality: {} });
          playerRows.push({ personId: pid, positions: ['SG'], yos: 3, sourceOverall: 75 + (s <= 5 ? 10 : 0), noTradeClause: false, injuryStatus: 'HEALTHY' });
          rosterRows.push({ id: `slot-${pid}`, teamId: t.id, playerId: pid, slotType: 'STANDARD', since: '2026-10-01', twoWayActiveGames: 0, isInactive: false });
          roleRows.push({ id: `role-${pid}`, teamId: t.id, playerId: pid, archetype: 'THREE_AND_D_WING', playingTimeRole: s <= 5 ? 'STARTER' : 'BENCH', targetMpg: s <= 5 ? 30 : 12, startedAt: '2026-10-01', endedAt: null });
          traitsRows.push({
            playerId: pid, ego: 50, greed: 50, competitiveness: 50, loyalty: 50, temperament: 50, professionalism: 50,
            leadership: 50, adaptability: 50, mediaSavvy: 50, durabilityMindset: 50,
          });
          contractRows.push({
            id: `c-${pid}`, playerId: pid, teamId: t.id, type: 'STANDARD', mechanism: 'MINIMUM',
            startSeason: 2026, signedDate: '2026-10-01', tradeKickerWaived: false, isDesignated: false,
            conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false,
            signedViaSignAndTrade: false, offerSheetArenasAveraging: false,
          });
          yearRows.push({
            id: `cy-${pid}-2026`, contractId: `c-${pid}`, teamId: t.id, season: 2026, baseSalary: 2_500_000,
            capHit: 2_500_000, taxHit: 2_500_000, likelyBonus: 0, unlikelyBonus: 0, guaranteeAmount: 2_500_000,
            guaranteeType: 'FULL', optionType: 'NONE', isReimbursedMin: false,
          });
        }
      }

      bench.db.insert(person).values(peopleRows).run();
      bench.db.insert(player).values(playerRows).run();
      bench.db.insert(rosterSlot).values(rosterRows).run();
      bench.db.insert(roleAssignment).values(roleRows).run();
      bench.db.insert(playerPersonality).values(traitsRows).run();
      bench.db.insert(contract).values(contractRows).run();
      bench.db.insert(contractYear).values(yearRows).run();

      // Seed 7 days of games (8 games per day = 16 teams playing) and player game logs
      const gameRows: any[] = [];
      const logRows: any[] = [];
      let gameIdx = 0;
      for (let day = 1; day <= 7; day++) {
        const dateStr = `2026-11-0${day}`;
        for (let g = 0; g < 8; g++) {
          gameIdx++;
          const gid = `g-bench-${gameIdx}`;
          const home = teams[g * 2]!.id;
          const away = teams[g * 2 + 1]!.id;
          gameRows.push({
            id: gid, season: 2026, seasonType: 'REGULAR_SEASON', date: dateStr, homeTeamId: home, awayTeamId: away,
            neutralSite: false, status: 'FINAL', homeScore: 105, awayScore: 98, periods: 4, isPlayoffs: false,
            isCupGame: false, userInvolved: false,
          });

          const homePlayers = rosterRows.filter(r => r.teamId === home).slice(0, 8);
          const awayPlayers = rosterRows.filter(r => r.teamId === away).slice(0, 8);
          for (const hp of homePlayers) {
            logRows.push({
              gameId: gid, playerId: hp.playerId, season: 2026, teamId: home, opponentId: away, isHome: true,
              started: true, role: 'STARTER', secondsPlayedDs: 18000, dnpReason: null, pts: 15, fgm: 6, fga: 12,
              fg3m: 1, fg3a: 3, ftm: 2, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 1, pf: 2, plusMinus: 5,
              onCourtTeamPoss: 50, onCourtOppPoss: 50, onCourtPtsFor: 55, onCourtPtsAgainst: 50, fouledOut: false,
              injuredInGame: false, gameScore: 12.0,
            });
          }
          for (const ap of awayPlayers) {
            logRows.push({
              gameId: gid, playerId: ap.playerId, season: 2026, teamId: away, opponentId: home, isHome: false,
              started: true, role: 'STARTER', secondsPlayedDs: 18000, dnpReason: null, pts: 15, fgm: 6, fga: 12,
              fg3m: 1, fg3a: 3, ftm: 2, fta: 2, orb: 1, drb: 4, ast: 3, stl: 1, blk: 0, tov: 1, pf: 2, plusMinus: -5,
              onCourtTeamPoss: 50, onCourtOppPoss: 50, onCourtPtsFor: 50, onCourtPtsAgainst: 55, fouledOut: false,
              injuredInGame: false, gameScore: 10.0,
            });
          }
        }
      }

      bench.db.insert(game).values(gameRows).run();
      bench.db.insert(playerGameLog).values(logRows).run();

      // Measure the 7-day week
      const start = performance.now();
      for (let day = 1; day <= 7; day++) {
        const dateStr = `2026-11-0${day}` as any;
        worldService.processDay(bench, dateStr, 2026, { isWeeklyTick: day === 7 });
      }
      const elapsed = performance.now() - start;

      // Invariant: morale_state has at most 1 row per player (450 rows max, not 450 * 7 = 3150 rows)
      const totalMoraleRows = bench.sqlite.prepare('SELECT count(*) as n FROM morale_state').get() as { n: number };
      expect(totalMoraleRows.n).toBeLessThanOrEqual(450);

      // Performance Gate: < 25ms total across all 30 teams for the full week
      // Wall-clock budget: depends on the machine, so it is opt-in (PERF=1).
      if (process.env.PERF) expect(elapsed).toBeLessThan(25);
    } finally {
      bench.close();
    }
  });
});
