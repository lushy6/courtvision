import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { openSaveDb, person, player, roleAssignment, rosterSlot, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { buildApp } from '../app.js';
import type { PlayerDto } from '../api/types.js';
import { worldService } from './service.js';

describe('Living World API routes', () => {
  let save: SaveHandle;
  let app: FastifyInstance;

  beforeAll(async () => {
    save = openSaveDb(':memory:');

    save.db.insert(team).values({
      id: 'BOS',
      abbrev: 'BOS',
      city: 'Boston',
      name: 'Harbors',
      conference: 'EAST',
      division: 'ATLANTIC',
      baeUsedSeasons: [],
      designatedPlayerSlotsUsed: 0,
    }).run();

    save.db.insert(saveMeta).values({
      id: 'save-route-test',
      name: 'world-routes-test',
      saveSeed: 99,
      engineVersion: 'test',
      schemaVersion: 4,
      currentDate: '2026-11-01',
      dayIndex: 1,
      userTeamId: 'BOS',
      createdAt: '2026-10-01',
      settings: {},
    }).run();

    save.db.insert(season).values({
      season: 2026,
      phase: 'REGULAR_SEASON_PRE_DEADLINE',
    }).run();

    save.db.insert(person).values({
      id: 'p-route',
      firstName: 'Orrin',
      lastName: 'Ashvale',
      birthDate: '1996-10-24',
      nationality: ['USA'],
      kind: 'PLAYER',
      dataQuality: {},
    }).run();

    save.db.insert(player).values({
      personId: 'p-route',
      positions: ['SG', 'SF'],
      yos: 8,
      sourceOverall: 88,
      noTradeClause: false,
      injuryStatus: 'HEALTHY',
    }).run();

    save.db.insert(rosterSlot).values({
      id: 'slot-route',
      teamId: 'BOS',
      playerId: 'p-route',
      slotType: 'STANDARD',
      since: '2026-10-01',
      twoWayActiveGames: 0,
      isInactive: false,
    }).run();

    save.db.insert(roleAssignment).values({
      id: 'role-route',
      teamId: 'BOS',
      playerId: 'p-route',
      archetype: 'THREE_AND_D_WING',
      playingTimeRole: 'STARTER',
      targetMpg: 32,
      startedAt: '2026-10-01',
      endedAt: null,
    }).run();

    // Process initial day to populate initial state
    worldService.processDay(save, '2026-11-01', 2026);

    app = buildApp(save);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    save.close();
  });

  it('GET /api/world/player/:id returns morale summary and reasons', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/world/player/p-route' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.morale).toBeGreaterThanOrEqual(0);
    expect(body.morale).toBeLessThanOrEqual(100);
    expect(body.band).toBeDefined();
    expect(Array.isArray(body.reasons)).toBe(true);
    expect(body.reasons.length).toBeGreaterThan(0);
  });

  it('GET /api/players/:id includes morale in PlayerDto', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/players/p-route' });
    expect(res.statusCode).toBe(200);
    const p = res.json<PlayerDto>();
    expect(p.morale).toBeDefined();
    expect(p.morale?.morale).toBeGreaterThanOrEqual(0);
    expect(p.morale?.band).toBeDefined();
  });

  it('POST /api/world/promises creates promise or returns 400 on conflict', async () => {
    // Valid promise
    const valid = await app.inject({
      method: 'POST',
      url: '/api/world/promises',
      payload: {
        playerId: 'p-route',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 30, gamesCount: 15 },
        deadline: '2026-12-15',
      },
    });
    expect(valid.statusCode).toBe(201);
    expect(valid.json().status).toBe('ACTIVE');

    // Duplicate promise conflicts
    const dup = await app.inject({
      method: 'POST',
      url: '/api/world/promises',
      payload: {
        playerId: 'p-route',
        teamId: 'BOS',
        type: 'PLAYING_TIME',
        params: { targetMpg: 25, gamesCount: 10 },
      },
    });
    expect(dup.statusCode).toBe(400);
    expect(dup.json().message).toContain('already has an active promise');
  });

  it('GET /api/world/team/:id/promises returns team promises with player names', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/world/team/BOS/promises' });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThan(0);
    expect(list[0].playerName).toBe('Orrin Ashvale');
  });

  it('GET /api/world/team/:id/morale returns team average morale and player list', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/world/team/BOS/morale' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.teamId).toBe('BOS');
    expect(body.averageMorale).toBeGreaterThanOrEqual(0);
    expect(body.playersCount).toBe(1);
    expect(body.players[0].name).toBe('Orrin Ashvale');
  });
});
