import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { award, openSaveDb, person, player, playoffSeries, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { registerHistoryRoutes } from './routes.js';
import { historyArchiveView } from './archive.js';
import { historicalJerseyAvailability, readLeagueHistoryBaseline } from './leagueHistoryBaseline.js';
import { historyDisplayThroughSeason } from './historyDisplay.js';
import type { FranchiseMuseumDto } from '../api/types.js';

const saves: SaveHandle[] = [];
afterEach(() => saves.splice(0).forEach(save => save.close()));

/** Old-format fixture predates both import receipts; retains only its original source metadata. */
function oldSaveFixture() {
  const save = openSaveDb(':memory:'); saves.push(save);
  const league = awardLeague();
  save.db.insert(team).values(league.teams.map(t => ({ id: t.id, abbrev: t.id, city: t.city, name: t.name, conference: t.conference,
    division: t.division, baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }))).run();
  save.db.insert(saveMeta).values({ id: 'save', name: 'Old League save', saveSeed: 1, engineVersion: 'test', schemaVersion: 1,
    currentDate: '2026-11-01', createdAt: '2026-11-01', dayIndex: 0, settings: { mode: 'GM_COACH', source: 'basketball-reference' } }).run();
  save.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  for (const p of league.players) {
    save.db.insert(person).values({ id: p.id, firstName: p.name, lastName: '', nationality: [], kind: 'PLAYER' }).run();
    save.db.insert(player).values({ personId: p.id, positions: ['PG'], yos: 6, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  }
  save.db.insert(award).values([
    { id: 'saved-all-star', season: 2024, type: 'ALL_STAR', personId: 'jokicni01', teamId: 'DEN', rank: 1 },
    { id: 'saved-roy', season: 2026, type: 'ROY', personId: 'embiijo01', teamId: 'BOS', rank: 1 },
  ]).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', highSeedTeamId: 'BOS', lowSeedTeamId: 'LAL', highSeed: 1, lowSeed: 2,
    bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'BOS' }).run();
  return save.sqlite.serialize();
}

it.skip('loads an old-format save and merges sourced history and Museum jerseys without writes or gameplay backfill', async () => {
  const save = openSaveDb(oldSaveFixture()); saves.push(save);
  const before = save.sqlite.serialize();
  const app = Fastify(); registerHistoryRoutes(app, save);
  try {
    for (let year = 2014; year <= 2025; year++) {
      const response = await app.inject(`/api/history?season=${year}`);
      expect(response.statusCode).toBe(200);
      const view = response.json<ReturnType<typeof historyArchiveView>>();
      expect(view.champion).not.toBeNull();
      expect(view.awards.find(row => row.type === 'MVP')?.winners.length).toBeGreaterThan(0);
      expect(view.awards.find(row => row.type === 'ALL_STAR')?.winners.length).toBeGreaterThan(0);
      for (const row of view.awards) expect(new Set(row.winners.map(w => w.playerId)).size).toBe(row.winners.length);
      expect(new Set(view.seasons).size).toBe(view.seasons.length);
    }
    expect(historyArchiveView(save, 2024).awards.find(row => row.type === 'ALL_STAR')?.winners).toEqual([
      expect.objectContaining({ playerId: 'jokicni01', provenance: 'STORED' }),
    ]);
    const current = historyArchiveView(save, 2026);
    expect(current.champion?.teamId).toBe('BOS');
    expect(current.awards.find(row => row.type === 'ROY')?.winners).toHaveLength(1);
    const museum = (await app.inject('/api/history/franchises/BOS')).json<FranchiseMuseumDto>();
    expect(museum.baseline?.retiredJerseys.entries.some(row => row.number === '33')).toBe(true);
    expect(museum.baselineContext?.throughSeason).toBe(2025);
    expect(readLeagueHistoryBaseline(save)).toBeNull();
    expect(historicalJerseyAvailability(save, 'BOS', '33').available).toBeNull();
    expect(save.sqlite.serialize()).toEqual(before);
  } finally { await app.close(); }
});

it('withholds League history from fictional and pre-cutoff imports', () => {
  const save = openSaveDb(oldSaveFixture()); saves.push(save);
  save.db.update(saveMeta).set({ settings: { source: 'none' } }).run();
  expect(historyDisplayThroughSeason(save)).toBeUndefined();
  expect(historyArchiveView(save).seasons).not.toContain(2014);
  save.db.update(saveMeta).set({ settings: { source: 'basketball-reference' }, createdAt: '2025-11-01' }).run();
  expect(historyDisplayThroughSeason(save)).toBeUndefined();
});
