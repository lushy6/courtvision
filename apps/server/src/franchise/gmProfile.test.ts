import { readNamespace } from '../save/namespaceStore.js';
import { afterEach, describe, expect, it } from 'vitest';
import { game, openSaveDb, playoffSeries, saveMeta, season, team, teamFinanceSeason, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { gmProfileView } from './gmProfile.js';
import { initialGmCareer, readGmTenure } from './gmCareer.js';
import { seedSave } from '../save/newSave.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
function fixture(verified = true) {
  const s = openSaveDb(':memory:'); saves.push(s);
  for (const id of ['BOS', 'LAL']) s.db.insert(team).values({ id, abbrev: id, city: id, name: 'Team', conference: id === 'BOS' ? 'EAST' : 'WEST', division: id === 'BOS' ? 'ATLANTIC' : 'PACIFIC', baeUsedSeasons: [], designatedPlayerSlotsUsed: 0 }).run();
  s.db.insert(saveMeta).values({ id: 'save', name: 'GM test', saveSeed: 1, engineVersion: 'test', schemaVersion: 1, userTeamId: 'BOS', currentDate: '2027-06-30', dayIndex: 1,
    createdAt: '2026-12-01', settings: verified ? { gmCareer: initialGmCareer('BOS', '2026-12-01') } : {} }).run();
  s.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  return s;
}
function addGame(s: SaveHandle, id: string, date: string, type: 'REGULAR_SEASON' | 'PLAYOFFS' | 'PLAY_IN', homeScore: number | null, awayScore: number | null, seriesId?: string) {
  s.db.insert(game).values({ id, season: 2026, seasonType: type, date, homeTeamId: 'BOS', awayTeamId: 'LAL', neutralSite: false, status: 'FINAL', isPlayoffs: type === 'PLAYOFFS', isCupGame: false, userInvolved: true, homeScore, awayScore, seriesId }).run();
}
describe('GM profile evidence', () => {
  it('seeds creation-time evidence without replacing other settings namespaces', () => {
    const s = openSaveDb(':memory:'); saves.push(s);
    seedSave(s, awardLeague(), { name: 'GM seed', saveSeed: 1, userTeamId: 'BOS', startDate: '2026-12-01' });
    const settings = s.db.select().from(saveMeta).get()!.settings;
    expect(settings.gmCareer).toEqual(initialGmCareer('BOS', '2026-12-01'));
    expect(settings.mode).toBe('GM_COACH');
    expect(settings.pickSource).toBeDefined();
    expect(readNamespace(s, 'publicStatsSource')).toBeDefined();
  });
  it('leaves legacy career and default finance zeros unavailable, without writes', () => {
    const s = fixture(false);
    s.db.insert(teamFinanceSeason).values({ teamId: 'BOS', season: 2026, revenueTotal: 0, expenseTotal: 0, operatingProfit: 0, taxPaid: 0, isRepeater: false, taxpayerHistory: [], cashSentInTrades: 0, cashReceivedInTrades: 0 }).run();
    const before = s.sqlite.serialize();
    const view = gmProfileView(s);
    expect(view.attribution).toBe('UNAVAILABLE'); expect(view.career).toBeNull();
    expect(view.ledger[0]).toMatchObject({ attributed: false, luxuryTaxPaid: null, payroll: null, netRating: null });
    expect(gmProfileView(s)).toEqual(view); expect(s.sqlite.serialize()).toEqual(before);
  });
  it('counts only tenure games, separates playoffs and excludes play-in', () => {
    const s = fixture();
    addGame(s, 'before', '2026-11-01', 'REGULAR_SEASON', 100, 90);
    addGame(s, 'win', '2026-12-01', 'REGULAR_SEASON', 100, 90);
    addGame(s, 'loss', '2026-12-02', 'REGULAR_SEASON', 90, 100);
    addGame(s, 'play-in', '2027-04-15', 'PLAY_IN', 100, 90);
    addGame(s, 'playoff', '2027-04-20', 'PLAYOFFS', 100, 90);
    const view = gmProfileView(s);
    expect(view.career?.regularSeason).toEqual({ wins: 1, losses: 1, winPct: 0.5 });
    expect(view.career?.playoffs).toEqual({ wins: 1, losses: 0, winPct: 1 });
    expect(view.career?.regularSeason).toEqual(view.ledger[0]?.careerRegularSeason);
    expect(view.career?.executiveOfYear).toBeNull();
  });
  it('fails closed for malformed, future-version, changed-team or multiple-stint evidence', () => {
    for (const value of [null, {}, { version: 2, stints: [{ teamId: 'BOS', startDate: '2026-12-01' }] }, initialGmCareer('LAL', '2026-12-01'), initialGmCareer('BOS', '2026-02-30'), { version: 1, stints: [null] }, { version: 1, stints: [{}, {}] }]) expect(readGmTenure(value, 'BOS')).toBeNull();
    const s = fixture(); s.db.update(saveMeta).set({ currentDate: '2026-11-30' }).run();
    expect(gmProfileView(s).career).toBeNull();
  });
  it('does not invent wins from missing scores', () => {
    const s = fixture(); addGame(s, 'missing', '2026-12-02', 'REGULAR_SEASON', null, null);
    expect(gmProfileView(s).career?.regularSeason).toBeNull();
  });
  it('distinguishes assessed zero tax from unavailable tax and keeps season-end payroll', () => {
    const s = fixture();
    const meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { seasonTaxAssessments: {
      2026: { version: 1, season: 2026, status: 'ASSESSED', teams: { BOS: { salary: 150_000_000, taxBill: 0 } } },
    } } } }).run();
    expect(gmProfileView(s).ledger[0]).toMatchObject({ payroll: 150_000_000, luxuryTaxPaid: 0, apronTier: null });
  });
  it('does not turn missing historical Finals evidence into zero trophies', () => {
    const s = fixture();
    s.db.insert(season).values({ season: 2027, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
    s.db.update(saveMeta).set({ currentDate: '2027-12-01' }).run();
    expect(gmProfileView(s).career).toMatchObject({ championships: null, finalsAppearances: null });
  });
  it('derives a title once from Finals evidence and survives reopen', () => {
    const s = fixture();
    s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', highSeedTeamId: 'BOS', lowSeedTeamId: 'LAL', highSeed: 1, lowSeed: 2, bestOf: 7, format: '2-2-1-1-1', gameIds: ['final'], highWins: 4, lowWins: 0, winnerTeamId: 'BOS' }).run();
    addGame(s, 'final', '2027-06-15', 'PLAYOFFS', 100, 90, '2026-FINALS');
    const expected = gmProfileView(s);
    expect(expected.career).toMatchObject({ championships: 1, finalsAppearances: 1, seasonsManaged: 1, teamsLed: 1 });
    const restored = openSaveDb(s.sqlite.serialize()); saves.push(restored);
    expect(gmProfileView(restored)).toEqual(expected);
    s.db.update(saveMeta).set({ userTeamId: 'LAL' }).where(eq(saveMeta.id, 'save')).run();
    expect(gmProfileView(s).career).toBeNull();
  });
});
