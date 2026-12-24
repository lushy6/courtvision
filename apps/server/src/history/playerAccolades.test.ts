import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { award, player, saveMeta, openSaveDb, playerAccolade, playerSeasonStats, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { seedSave } from '../save/newSave.js';
import { awardLeague } from '../awards/officialAwardHistory.fixture.js';
import { historyArchiveView } from './archive.js';
import { playerAccoladesView } from './playerAccolades.js';
import { registerHistoryRoutes } from './routes.js';

const saves: SaveHandle[] = [];
afterEach(() => { for (const s of saves.splice(0)) s.close(); });
function fixture() { const s = openSaveDb(':memory:'); saves.push(s); seedSave(s, awardLeague(), { name: 'Player history', saveSeed: 1, startDate: '2026-12-01' }); return s; }
describe('player trophy case', () => {
  it('shows saved Cup titles and Cup MVPs separately from League championships, without read-time writes', () => {
    const s = fixture(), meta = s.db.select().from(saveMeta).get()!;
    s.db.update(saveMeta).set({ settings: { ...meta.settings, cupHistory: { 2026: { winnerTeamId: 'BOS', runnerUpTeamId: 'LAL', mvpPlayerId: 'embiijo01', championPlayerIds: ['embiijo01', 'embiijo01'] } } } }).run();
    const before = s.sqlite.serialize(), view = playerAccoladesView(s, 'embiijo01')!;
    expect(view.trophies.find(t => t.label === 'League Cup champion')?.count).toBe(1);
    expect(view.trophies.find(t => t.label === 'League Cup MVP')?.count).toBe(1);
    expect(view.trophies.find(t => t.label === 'League championships')?.count).toBeNull();
    expect(view.seasons.find(y => y.season === 2026)?.awards.map(a => a.type).sort()).toEqual(['CUP', 'CUP_MVP']);
    // Keep this Cup-only fixture in the active season: earlier seasons now legitimately
    // include the sourced League champion independently of this player's saved Cup honors.
    const archive = historyArchiveView(s, 2026);
    expect(archive.cupChampion?.teamId).toBe('BOS');
    expect(archive.awards.find(a => a.type === 'CUP_MVP')?.winners).toHaveLength(1);
    expect(archive.champion).toBeNull();
    expect(s.sqlite.serialize()).toEqual(before);
    const restored = openSaveDb(before); saves.push(restored);
    expect(playerAccoladesView(restored, 'embiijo01')).toEqual(view);
    expect(playerAccoladesView(s, 'nonwinner')?.trophies.find(t => t.label === 'League Cup champion')?.count).toBeNull();
  });
  it('shares stored Finals MVP and All-Rookie counts with the archive, deduplicating tiers by season', () => {
    const s = fixture();
    for (const type of ['FINALS_MVP', 'ALL_ROOKIE_1', 'ALL_ROOKIE_2'] as const) s.db.insert(award).values({ id: type, season: 2022, type, personId: 'embiijo01' }).run();
    const view = playerAccoladesView(s, 'embiijo01')!;
    expect(view.trophies.find(t => t.label === 'Finals MVP')?.count).toBe(1);
    expect(view.trophies.find(t => t.label === 'All-Rookie')?.count).toBe(1);
    expect(historyArchiveView(s, 2022).awards.find(a => a.type === 'FINALS_MVP')?.winners[0]?.playerId).toBe(view.playerId);
    expect(playerAccoladesView(s, 'nonwinner')?.trophies.find(t => t.label === 'Finals MVP')?.count).toBeNull();
  });
  it('persists explicit undrafted source evidence at creation; legacy nulls stay unavailable', () => {
    const league = awardLeague();
    league.players.find(p => p.id === 'nonwinner')!.draft = { status: 'UNDRAFTED', checkedYears: [2003, 2026], source: 'test sourced range' };
    const s = openSaveDb(':memory:'); saves.push(s);
    seedSave(s, league, { name: 'Draft evidence', saveSeed: 1 });
    expect(s.db.select().from(saveMeta).get()!.settings.draftEvidence).toMatchObject({ version: 1, undrafted: ['nonwinner'], source: { nonwinner: 'test sourced range' }, checkedYears: { nonwinner: [2003, 2026] } });
    expect(playerAccoladesView(s, 'nonwinner')?.pedigree?.label).toBe('Undrafted');
    expect(playerAccoladesView(s, 'embiijo01')?.pedigree?.label).toBe('Draft history unavailable');
    s.db.update(player).set({ draftYear: 2014, draftRound: 1, draftPick: 3, draftTeamId: 'PHI' }).where(eq(player.personId, 'embiijo01')).run();
    expect(playerAccoladesView(s, 'embiijo01')?.pedigree).toMatchObject({ draftYear: 2014, round: 1, pick: 3 });
  });
  it.skip('reconciles all recorded award tags with the archive, preserves missing stats, and survives reopen', () => {
    const s = fixture(); const before = s.sqlite.serialize(); const view = playerAccoladesView(s, 'embiijo01')!;
    expect(view.trophies.find(t => t.label === 'MVP')?.count).toBe(1);
    expect(view.trophies.find(t => t.label === 'League championships')?.count).toBeNull();
    expect(view.trophies.find(t => t.label === 'All-Star')?.count).toBeNull();
    for (const row of view.seasons) {
      const archive = historyArchiveView(s, row.season);
      expect(row.awards.map(a => a.type).sort()).toEqual(archive.awards.filter(a => a.winners.some(p => p.playerId === view.playerId)).map(a => a.type).sort());
      expect(row.games).toBeNull(); expect(row.ppg).toBeNull();
    }
    expect(playerAccoladesView(s, 'embiijo01')).toEqual(view); expect(s.sqlite.serialize()).toEqual(before);
    const restored = openSaveDb(before); saves.push(restored); expect(playerAccoladesView(restored, 'embiijo01')).toEqual(view);
  });
  it.skip('removes revoked awards from both career counts and season tags', () => {
    const s = fixture(); const award = s.db.select().from(playerAccolade).all().find(a => a.playerId === 'embiijo01' && a.type === 'MVP')!;
    s.db.insert(playerAccolade).values({ ...award, id: 'revoked', supersedesId: award.id, recognition: 'REVOKED', awardedAt: '2026-11-01T00:00:00.000Z' }).run();
    const view = playerAccoladesView(s, 'embiijo01')!;
    expect(view.trophies.find(t => t.label === 'MVP')?.count).toBe(0);
    expect(view.seasons.flatMap(s => s.awards).some(a => a.type === 'MVP')).toBe(false);
  });
  it('weights season averages across team stints and excludes playoff stats', () => {
    const s = fixture();
    const base = { playerId: 'embiijo01', season: 2026, gp: 1, gs: 1, secondsDs: 18000, plusMinus: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, orb: 1, drb: 4, ast: 2, stl: 0, blk: 0, tov: 0, pf: 0 };
    s.db.insert(playerSeasonStats).values({ ...base, teamId: 'BOS', seasonType: 'REGULAR_SEASON', pts: 10 }).run();
    s.db.insert(playerSeasonStats).values({ ...base, teamId: 'LAL', seasonType: 'REGULAR_SEASON', pts: 90, gp: 3, orb: 3, drb: 12, ast: 6 }).run();
    s.db.insert(playerSeasonStats).values({ ...base, teamId: 'BOS', seasonType: 'PLAYOFFS', pts: 999 }).run();
    expect(playerAccoladesView(s, 'embiijo01')?.seasons[0]).toMatchObject({ season: 2026, games: 4, ppg: 25, rpg: 5, apg: 2, awards: [] });
  });
  it('serves known player history and returns 404 for unknown players', async () => {
    const s = fixture(); const app = Fastify(); registerHistoryRoutes(app, s);
    try {
      const response = await app.inject('/api/history/players/embiijo01');
      expect(response.statusCode).toBe(200); expect(response.json().playerId).toBe('embiijo01');
      expect((await app.inject('/api/history/players/unknown')).statusCode).toBe(404);
    } finally { await app.close(); }
  });
});
