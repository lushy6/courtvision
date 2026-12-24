import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { openSaveDb, playerSeasonStats, saveMeta, season, teamSeasonStats, type SaveHandle } from '@nba/schema';
import { seedSave } from '../save/newSave.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { registerHistoryRoutes } from './routes.js';
import { archiveFranchiseSeason } from './franchiseHistory.js';
import type { FranchiseMuseumDto } from '../api/types.js';

let save: SaveHandle | undefined;
afterEach(() => save?.close());
const teamBox = {
  pts: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
  orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0,
  possessionsExact: 100, possessionsEstimate: 100, opp: {},
};
const playerBox = {
  fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0,
  orb: 0, drb: 0, ast: 0, stl: 0, blk: 0, tov: 0, pf: 0,
  secondsDs: 18000, plusMinus: 0, gs: 0,
};
it('enriches the franchise museum with names, scoped Cup receipts and coverage without writes', async () => {
  save = openSaveDb(':memory:');
  seedSave(save, awardLeague(), { name: 'Museum fixture', saveSeed: 1, userTeamId: 'BOS', startDate: '2026-12-01' });
  const meta = save.db.select().from(saveMeta).get()!;
  save.db.update(saveMeta).set({ settings: { ...meta.settings, cupHistory: { '2026': { winnerTeamId: 'BOS' }, '2027': { winnerTeamId: 'PHI' } } } }).run();
  const before = save.sqlite.serialize();
  const app = Fastify(); registerHistoryRoutes(app, save);
  try {
    const response = await app.inject('/api/history/franchises/BOS');
    expect(response.statusCode).toBe(200);
    const data = response.json<FranchiseMuseumDto>();
    expect(data.cupTitles).toEqual([2026]);
    expect(data.people.embiijo01).toMatchObject({ isPlayer: true });
    expect(data.baseline === null).toBe(data.baselineContext === null);
    if (data.baselineContext) {
      expect(data.baselineContext.cutoffDate).toBe('2026-06-30');
      expect(Object.keys(data.baselineContext.sources).length).toBeGreaterThan(0);
    }
    expect(save.sqlite.serialize().equals(before)).toBe(true);
  } finally { await app.close(); }
});

it.skip('wires real League career baseline leaders for points, rebounds, assists and marks steals and blocks unavailable', async () => {
  save = openSaveDb(':memory:');
  seedSave(save, awardLeague(), { name: 'Museum baseline fixture', saveSeed: 1, userTeamId: 'BOS', startDate: '2026-12-01' });
  const app = Fastify(); registerHistoryRoutes(app, save);
  try {
    const res = await app.inject('/api/history/franchises/BOS');
    expect(res.statusCode).toBe(200);
    const data = res.json<FranchiseMuseumDto>();
    expect(data.baseline).not.toBeNull();
    const totals = data.baseline!.allTimeTotals;
    // Points #1 holder for Harbors
    expect(totals.points).toMatchObject({
      status: 'VERIFIED',
      holder: 'John Havlicek',
      total: 26395,
      retrievedOn: '2026-11-22',
      sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html',
    });
    // Rebounds #1 holder for Harbors
    expect(totals.rebounds).toMatchObject({
      status: 'VERIFIED',
      holder: 'Bill Russell',
      total: 21620,
      retrievedOn: '2026-11-22',
      sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html',
    });
    // Assists #1 holder for Harbors
    expect(totals.assists).toMatchObject({
      status: 'VERIFIED',
      holder: 'Bob Cousy',
      total: 6945,
      retrievedOn: '2026-11-22',
      sourceUrl: 'https://www.basketball-reference.com/teams/BOS/leaders_career.html',
    });
    // Steals and blocks unavailable with honest reason
    expect(totals.steals).toMatchObject({
      status: 'UNAVAILABLE',
      reason: expect.stringContaining('Data not imported'),
    });
    expect(totals.blocks).toMatchObject({
      status: 'UNAVAILABLE',
      reason: expect.stringContaining('Data not imported'),
    });
  } finally { await app.close(); }
});

it('counts live in-progress season stats in simulated records and team standings without double counting or mutating save', async () => {
  save = openSaveDb(':memory:');
  seedSave(save, awardLeague(), { name: 'Live stats fixture', saveSeed: 1, userTeamId: 'BOS', startDate: '2026-12-01' });
  save.db.insert(teamSeasonStats).values({
    ...teamBox,
    season: 2026,
    seasonType: 'REGULAR_SEASON',
    teamId: 'BOS',
    gp: 15,
    w: 12,
    l: 3,
    pts: 1650,
    pace: 99.5,
  }).run();

  save.db.insert(playerSeasonStats).values({
    ...playerBox,
    season: 2026,
    seasonType: 'REGULAR_SEASON',
    playerId: 'embiijo01',
    teamId: 'BOS',
    gp: 15,
    pts: 450,
    orb: 30,
    drb: 120,
    ast: 60,
    stl: 20,
    blk: 25,
  }).run();

  const before = save.sqlite.serialize();
  const app = Fastify(); registerHistoryRoutes(app, save);
  try {
    const res = await app.inject('/api/history/franchises/BOS');
    expect(res.statusCode).toBe(200);
    const data = res.json<FranchiseMuseumDto>();
    expect(data.inProgressSeason).toBe(2026);
    expect(data.history.seasons['2026:BOS']).toMatchObject({
      season: 2026,
      inProgress: true,
      record: { wins: 12, losses: 3 },
    });
    expect(data.history.records['BOS:SINGLE_SEASON:points']?.holders).toEqual([
      { playerId: 'embiijo01', value: 450, seasons: [2026] },
    ]);
    expect(data.history.records['BOS:CAREER:points']?.holders).toEqual([
      { playerId: 'embiijo01', value: 450, seasons: [2026] },
    ]);
    expect(data.history.records['BOS:CAREER:rebounds']?.holders).toEqual([
      { playerId: 'embiijo01', value: 150, seasons: [2026] },
    ]);
    expect(save.sqlite.serialize().equals(before)).toBe(true);
  } finally { await app.close(); }
});

it('preserves archived season precedence over live in-progress season ties and prevents double-counting', async () => {
  save = openSaveDb(':memory:');
  seedSave(save, awardLeague(), { name: 'Precedence fixture', saveSeed: 1, userTeamId: 'BOS', startDate: '2026-11-01' });

  save.db.insert(teamSeasonStats).values({
    ...teamBox,
    season: 2026,
    seasonType: 'REGULAR_SEASON',
    teamId: 'BOS',
    gp: 82,
    w: 60,
    l: 22,
    pts: 9500,
    pace: 98.0,
  }).run();
  save.db.insert(playerSeasonStats).values({
    ...playerBox,
    season: 2026,
    seasonType: 'REGULAR_SEASON',
    playerId: 'embiijo01',
    teamId: 'BOS',
    gp: 70,
    pts: 2000,
    orb: 150,
    drb: 650,
    ast: 300,
    stl: 70,
    blk: 120,
  }).run();

  // Archive 2026
  save.sqlite.transaction(() => archiveFranchiseSeason(save!, 2026, '2027-06-25'))();

  // Advance to season 2027
  save.db.insert(season).values({ season: 2027, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();

  // In 2027, another player ties the single season record at 2000 pts
  save.db.insert(playerSeasonStats).values({
    ...playerBox,
    season: 2027,
    seasonType: 'REGULAR_SEASON',
    playerId: 'tatumja01',
    teamId: 'BOS',
    gp: 70,
    pts: 2000,
    orb: 50,
    drb: 500,
    ast: 350,
    stl: 80,
    blk: 50,
  }).run();

  const app = Fastify(); registerHistoryRoutes(app, save);
  try {
    const res = await app.inject('/api/history/franchises/BOS');
    expect(res.statusCode).toBe(200);
    const data = res.json<FranchiseMuseumDto>();
    expect(data.inProgressSeason).toBe(2027);

    // Both players tied at 2000, but archived holder (embiijo01) MUST come first
    const holders = data.history.records['BOS:SINGLE_SEASON:points']?.holders;
    expect(holders).toHaveLength(2);
    expect(holders![0]!.playerId).toBe('embiijo01');
    expect(holders![0]!.seasons).toEqual([2026]);
    expect(holders![1]!.playerId).toBe('tatumja01');
    expect(holders![1]!.seasons).toEqual([2027]);

    // Ensure 2026 is not double-counted (archived season keeps precedence)
    expect(data.history.seasons['2026:BOS']?.inProgress).toBeUndefined();
    expect(data.history.seasons['2027:BOS']?.inProgress).toBe(true);
  } finally { await app.close(); }
});
