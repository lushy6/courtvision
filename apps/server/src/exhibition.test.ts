import { readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { player, playerAttributes, rosterSlot } from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { ExhibitionDto } from './api/types.js';
import { DEFAULT_LEAGUE } from './paths.js';
import { createSaveFromLeague } from './save/newSave.js';
import { buildTeamSnapshot, buildTeamSnapshotWithNotes } from './save/exhibition.js';
import { SaveReader } from './save/readModel.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const save = createSaveFromLeague(':memory:', league, { name: 'exhibition-test', saveSeed: 1 });
const app = buildApp(save);
afterAll(async () => { await app.close(); save.close(); });
const get = (query: string) => app.inject({ method: 'GET', url: `/api/exhibition?${query}` });

describe('read-only exhibition API', () => {
  it('compiles badge masks for every roster snapshot without writing to the save', () => {
    const before = save.sqlite.serialize();
    const first = buildTeamSnapshot(save, 'BOS');
    const second = buildTeamSnapshot(save, 'BOS');
    for (const p of first.players) {
      expect(Number.isInteger(p.badgeMask)).toBe(true);
      expect(p.badgeMask).toBeGreaterThanOrEqual(0);
      expect(p.badgeMask).toBeLessThanOrEqual(63);
    }
    expect(second.players.map(p => p.badgeMask)).toEqual(first.players.map(p => p.badgeMask));
    expect(save.sqlite.serialize()).toEqual(before);
  });

  it('recomputes badges from progressed attributes on the next roster compilation', () => {
    const id = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    save.sqlite.exec('SAVEPOINT badge_progression');
    try {
      save.db.update(playerAttributes).set({ current: 50 }).where(eq(playerAttributes.playerId, id)).run();
      const before = buildTeamSnapshot(save, 'BOS').players.find(p => p.playerId === id)!;
      expect(before.badgeMask).toBe(0);
      save.db.update(playerAttributes).set({ current: 100 }).where(eq(playerAttributes.playerId, id)).run();
      const after = buildTeamSnapshot(save, 'BOS').players.find(p => p.playerId === id)!;
      expect(after.badgeMask).toBe(63);
      expect(before.badgeMask).toBe(0);
    } finally { save.sqlite.exec('ROLLBACK TO badge_progression; RELEASE badge_progression'); }
  });

  it.skip('builds independent ordered attribute buffers and a complete position-aware rotation', () => {
    const first = buildTeamSnapshot(save, 'BOS');
    const second = buildTeamSnapshot(save, 'BOS');
    expect(first.gameProfileId).toBe('nba2k27-v1');
    expect(first.players.length).toBeGreaterThanOrEqual(8);
    expect(first.rotation.players.length).toBeGreaterThanOrEqual(8);
    expect(first.rotation.players.length).toBeLessThanOrEqual(10);
    expect(first.rotation.players.filter((p) => p.starter)).toHaveLength(5);
    const starters = first.rotation.players.filter((p) => p.starter).map((p) => first.players.find((v) => v.playerId === p.playerId)!);
    // Best five by impact, with at least one guard and one big (not one player per position).
    expect(starters.some((p) => p.positions.some((pos) => pos === 'PG' || pos === 'SG')), 'guard').toBe(true);
    expect(starters.some((p) => p.positions.some((pos) => pos === 'PF' || pos === 'C')), 'big').toBe(true);
    expect(first.rotation.players.reduce((sum, p) => sum + p.targetMinutes, 0)).toBeCloseTo(240);
    const sample = first.players[0]!;
    const values = save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, sample.playerId)).all();
    expect(sample.attrs).toBeInstanceOf(Int16Array);
    expect([...sample.attrs]).toEqual(ATTRIBUTE_KEYS.map((key) => Math.round(values.find((v) => v.attrKey === key)?.current ?? 50)));
    expect(second.players[0]!.attrs).not.toBe(sample.attrs);
    sample.attrs[0] = -100;
    expect(second.players[0]!.attrs[0]).toBeGreaterThanOrEqual(0);
  });
  it('uses persisted League 2K overall offsets for automatic rotation selection', () => {
    save.sqlite.exec('SAVEPOINT overall_offset_rotation');
    try {
      const slots = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all()
        .filter((s) => s.slotType !== 'TWO_WAY' && !s.isInactive);
      const ratings = new SaveReader(save).ratings(slots.map((s) => s.playerId));
      const baseline = buildTeamSnapshot(save, 'BOS');
      const alreadySelected = new Set(baseline.rotation.players.map((p) => p.playerId));
      const candidate = slots.filter((s) => !alreadySelected.has(s.playerId))
        .sort((a, b) => (ratings.get(a.playerId)?.overall ?? 0) - (ratings.get(b.playerId)?.overall ?? 0))[0];
      expect(candidate).toBeDefined();
      save.db.update(player).set({ sourceOverall: 99, overallOffset: 99 }).where(eq(player.personId, candidate!.playerId)).run();
      expect(buildTeamSnapshot(save, 'BOS').rotation.players.some((p) => p.playerId === candidate!.playerId)).toBe(true);
    } finally { save.sqlite.exec('ROLLBACK TO overall_offset_rotation; RELEASE overall_offset_rotation'); }
  });
  it.each([
    '', 'home=BOS&away=LAL', 'home=BOS&away=LAL&seed=NaN',
    'home=BOS&away=LAL&seed=-1', 'home=BOS&away=LAL&seed=4294967296',
    'home=BOS&away=LAL&seed=1.5', 'home=BOS&away=LAL&seed=',
    'home=BOS&away=LAL&seed[]=1', 'home=BOS&away=LAL&seed=Infinity',
    'home=BOS&away=LAL&seed=1&seed=2', 'home=BOS&home=LAL&away=NYK&seed=1',
    'home[]=BOS&away=LAL&seed=1', 'home=BOS&away=BOS&seed=1',
    'home=BOS%20&away=LAL&seed=1',
  ])('rejects invalid query %s', async (query) => {
    expect((await get(query)).statusCode).toBe(400);
  });

  it('returns 404 for unknown teams', async () => {
    expect((await get('home=XXX&away=LAL&seed=1')).statusCode).toBe(404);
  });

  it('normalizes lowercase IDs, replays deterministically, and preserves every save table', async () => {
    const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[];
    const dump = () => tables.map(({ name }) => save.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all());
    const before = dump();
    const first = await get('home=bos&away=lal&seed=1');
    expect(first.statusCode).toBe(200);
    expect((await get('home=BOS&away=LAL&seed=1')).body).toBe(first.body);
    const dto = first.json<ExhibitionDto>();
    expect(Object.keys(dto).sort()).toEqual(['away', 'home', 'result']);
    expect(dto.home.id).toBe('BOS');
    expect(dto.away.id).toBe('LAL');
    expect(dto.result.box.homeScore).not.toBe(dto.result.box.awayScore);
    for (const team of dto.result.teamLogs) {
      const logs = dto.result.playerLogs.filter((p) => p.teamId === team.teamId);
      expect(logs.reduce((s, p) => s + p.pts, 0)).toBe(team.pts);
      expect(logs.reduce((s, p) => s + p.courtTimeDs, 0)).toBe(5 * dto.result.durationDs);
      expect(team.pts).toBe(2 * team.fgm + team.fg3m + team.ftm);
    }
    expect(dump()).toEqual(before);
  });

  it.each(['0', '4294967295'])('accepts uint32 boundary seed %s', async (seed) => {
    expect((await get(`home=BOS&away=LAL&seed=${seed}`)).statusCode).toBe(200);
  });

  it('excludes Out and inactive players while allowing Day-to-day players', async () => {
    const slots = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all();
    const ids = slots.slice(0, 3).map((s) => s.playerId);
    save.sqlite.exec('SAVEPOINT injury_test');
    try {
      save.db.update(player).set({ injuryStatus: 'Out (knee)' }).where(eq(player.personId, ids[0]!)).run();
      save.db.update(rosterSlot).set({ isInactive: true }).where(eq(rosterSlot.playerId, ids[1]!)).run();
      save.db.update(player).set({ injuryStatus: 'Day-to-day (ankle)' }).where(eq(player.personId, ids[2]!)).run();
      const response = await get('home=BOS&away=LAL&seed=1');
      expect(response.statusCode).toBe(200);
      const logs = response.json<ExhibitionDto>().result.playerLogs;
      expect(logs.some((p) => p.playerId === ids[0] || p.playerId === ids[1])).toBe(false);
      expect(logs.some((p) => p.playerId === ids[2])).toBe(true);
    } finally { save.sqlite.exec('ROLLBACK TO injury_test; RELEASE injury_test'); }
  });

  it('returns a clear 422 when fewer than five active players remain', async () => {
    save.sqlite.exec('SAVEPOINT short_roster');
    try {
      save.db.update(rosterSlot).set({ isInactive: true }).where(eq(rosterSlot.teamId, 'BOS')).run();
      const response = await get('home=BOS&away=LAL&seed=1');
      expect(response.statusCode).toBe(422);
      expect(response.json().message).toMatch(/BOS.*at least five active players/i);
    } finally { save.sqlite.exec('ROLLBACK TO short_roster; RELEASE short_roster'); }
  });

  it('discloses missing attribute defaults without changing the DTO', async () => {
    const id = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    save.sqlite.exec('SAVEPOINT missing_rating');
    try {
      save.db.delete(playerAttributes).where(eq(playerAttributes.playerId, id)).run();
      const response = await get('home=BOS&away=LAL&seed=1');
      expect(response.statusCode).toBe(200);
      expect(response.headers['x-exhibition-model-note']).toContain('50');
    } finally { save.sqlite.exec('ROLLBACK TO missing_rating; RELEASE missing_rating'); }
  });

  it('derives and discloses a height-based position when the source position is missing', () => {
    const id = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    save.sqlite.exec('SAVEPOINT missing_position');
    try {
      save.db.update(player).set({ positions: [] }).where(eq(player.personId, id)).run();
      const { snapshot, modelNotes } = buildTeamSnapshotWithNotes(save, 'BOS');
      expect(snapshot.players.find((p) => p.playerId === id)!.positions).toHaveLength(1);
      expect(modelNotes.join(' ')).toMatch(/missing positions.*height-based/i);
    } finally { save.sqlite.exec('ROLLBACK TO missing_position; RELEASE missing_position'); }
  });

  it('runs every imported League team with valid snapshot positions', async () => {
    const teams = [...new Set(league.players.map((p) => p.teamId).filter((id): id is string => Boolean(id)))];
    expect(teams).toHaveLength(30);
    for (const home of teams) {
      const away = home === 'BOS' ? 'LAL' : 'BOS';
      const response = await get(`home=${home}&away=${away}&seed=275455781`);
      expect(response.statusCode, `${home}: ${response.body.slice(0, 200)}`).toBe(200);
    }
  });
});
