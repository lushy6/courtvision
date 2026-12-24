import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays, deriveSeed } from '@nba/core';
import { openSaveDb, person, player, playerAttributes, rosterSlot, saveMeta, season, team } from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { SaveReader } from '../save/readModel.js';
import { simDunkContest, simThreePointContest } from './contests.js';
import { ensureAllStarEvent } from './event.js';
import { registerAllStarWeekendRoutes } from './weekendRoutes.js';

const players = Array.from({ length: 10 }, (_, i) => ({ playerId: `p${i}`, name: `Player ${i}`, fg3: 70,
  attempts: i * 10, dunk: 65 + i, vertical: 65 + i }));

describe('All-Star Saturday contests', () => {
  it('uses eight shooters, five racks and three finalists with deterministic, isolated draws', () => {
    const result = simThreePointContest(players, 41, 2026)!;
    expect(result.seed).toBe(deriveSeed(41, 'three-point-contest', 2026));
    expect(result.qualifying.map((p) => p.playerId).sort()).toEqual(players.slice(2).map((p) => p.playerId));
    expect(result.final.map((p) => p.playerId).sort()).toEqual(result.qualifying.slice(0, 3).map((p) => p.playerId).sort());
    expect(result.winner.playerId).toBe(result.final[0]?.playerId);
    for (const round of [...result.qualifying, ...result.final]) {
      expect(round.detail.racks).toHaveLength(5);
      round.detail.racks.forEach((score, i) => expect(score).toBeLessThanOrEqual(i === round.detail.moneyRack ? 10 : 6));
      expect(round.score).toBe(round.detail.racks.reduce((sum, score) => sum + score, 0));
    }
    simDunkContest(players, 41, 2026);
    expect(simThreePointContest([...players].reverse(), 41, 2026)).toEqual(result);
    expect(simThreePointContest(players.slice(0, 7), 41, 2026)).toBeNull();
  });

  it('uses four dunkers and two finalists with five judges scoring each round from 40 to 50', () => {
    const result = simDunkContest(players, 41, 2026)!;
    expect(result.seed).toBe(deriveSeed(41, 'dunk-contest', 2026));
    expect(result.qualifying.map((p) => p.playerId).sort()).toEqual(players.slice(6).map((p) => p.playerId));
    expect(result.final.map((p) => p.playerId).sort()).toEqual(result.qualifying.slice(0, 2).map((p) => p.playerId).sort());
    expect(result.winner.playerId).toBe(result.final[0]?.playerId);
    for (const round of [...result.qualifying, ...result.final]) {
      expect(round.detail.judges).toHaveLength(5);
      expect(round.score).toBeGreaterThanOrEqual(40);
      expect(round.score).toBeLessThanOrEqual(50);
    }
    expect(simDunkContest([...players].reverse(), 41, 2026)).toEqual(result);
    expect(simDunkContest(players.slice(0, 3), 41, 2026)).toBeNull();
  });
});

it('gates the weekend routes, stores only event state and reads past winners after reopening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'all-star-weekend-'));
  const path = join(dir, 'save.sqlite');
  let save = openSaveDb(path);
  let app = Fastify();
  try {
    const event = save.sqlite.transaction(() => {
      save.db.insert(saveMeta).values({ id: 'save', name: 'Weekend', saveSeed: 41, engineVersion: 'test',
        schemaVersion: 1, currentDate: '2026-10-20', dayIndex: 0, settings: {}, createdAt: '2026-10-20' }).run();
      save.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
      save.db.insert(team).values({ id: 'BOS', abbrev: 'BOS', city: 'Boston', name: 'Harbors', conference: 'EAST',
        division: 'ATLANTIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
      for (let i = 0; i < 25; i++) {
        const id = `p${String(i).padStart(2, '0')}`;
        save.db.insert(person).values({ id, firstName: 'Player', lastName: String(i), nationality: [], kind: 'PLAYER' }).run();
        save.db.insert(player).values({ personId: id, positions: ['SF'], yos: i === 22 ? 2 : i % 2,
          noTradeClause: false, injuryStatus: i === 23 ? 'OUT' : 'HEALTHY' }).run();
        if (i !== 24) save.db.insert(rosterSlot).values({ id, playerId: id, teamId: 'BOS', slotType: 'STANDARD',
          since: '2026-10-20', twoWayActiveGames: 0, isInactive: false }).run();
        save.db.insert(playerAttributes).values(ATTRIBUTE_KEYS.map((attrKey) => ({ playerId: id, attrKey,
          current: 50 + i, potential: 90, lastDelta: 0, updatedAt: '2026-10-20', dataQuality: 'DERIVED' as const }))).run();
      }
      return ensureAllStarEvent(save, 2026, '2026-10-20' as never);
    })();
    registerAllStarWeekendRoutes(app, save, () => 2026);
    const date = (currentDate: string) => save.db.update(saveMeta).set({ currentDate }).run();
    const post = (eventId: string) => app.inject({ method: 'POST', url: `/api/all-star/${eventId}/sim` });
    const writes = () => (save.sqlite.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
    date(addDays(event.weekendStart, -1));
    expect((await post('weekend')).statusCode).toBe(409);
    date(event.weekendStart);
    const before = writes();
    const three = await post('three-point-contest');
    expect(three.statusCode, three.body).toBe(200);
    expect(writes() - before).toBe(1);
    const weekend = await post('weekend');
    expect(weekend.statusCode, weekend.body).toBe(200);
    expect(writes() - before).toBe(2);
    const { results } = weekend.json();
    expect(results['three-point-contest']).toEqual(three.json().results['three-point-contest']);
    expect(results['dunk-contest'].qualifying).toHaveLength(4);
    const rising = results['rising-stars'];
    const ovr = new SaveReader(save).ratings();
    const draft = [...ovr.keys()].filter((id) => id < 'p22')
      .sort((a, b) => ovr.get(b)!.overall - ovr.get(a)!.overall || a.localeCompare(b)).slice(0, 20);
    expect(rising.rosters.EAST.map((p: { playerId: string }) => p.playerId)).toEqual(draft.filter((_, i) => i % 2 === 0));
    expect(rising.rosters.WEST.map((p: { playerId: string }) => p.playerId)).toEqual(draft.filter((_, i) => i % 2 === 1));
    expect(rising.game.seed).toBe(deriveSeed(41, 'rising-stars', 2026));
    expect(rising.participation.players).toHaveLength(20);
    expect((await post('rising-stars')).json()).toEqual(weekend.json());
    expect((await post('dunk-contest')).json()).toEqual(weekend.json());
    expect(writes() - before).toBe(2);

    await app.close();
    save.close();
    save = openSaveDb(path);
    app = Fastify();
    registerAllStarWeekendRoutes(app, save, () => 2026);
    expect((await post('weekend')).json()).toEqual(weekend.json());
    date(buildLeagueCalendar(2026).keyDates.regularSeasonEnd);
    expect((await post('weekend')).statusCode).toBe(409);
    save.sqlite.transaction(() => ensureAllStarEvent(save, 2027, '2027-10-20' as never))();
    date('2027-10-20');
    const historyApp = Fastify();
    try {
      registerAllStarWeekendRoutes(historyApp, save, () => 2027);
      const current = (await historyApp.inject('/api/all-star')).json();
      expect(current.history[1]).toMatchObject({ season: 2026, weekendWinners: {
        risingStars: rising.game.winner === 'EAST' ? 'Team 1' : 'Team 2',
        threePoint: results['three-point-contest'].winner, dunk: results['dunk-contest'].winner,
      } });
      const past = (await historyApp.inject('/api/all-star?season=2026')).json();
      expect(past.weekend).toMatchObject({ canSim: false, results });
    } finally {
      await historyApp.close();
    }
  } finally {
    await app.close();
    save.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
