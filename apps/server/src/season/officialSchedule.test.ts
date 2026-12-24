import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { game, saveMeta } from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { buildLeagueCalendar } from '@nba/cba';
import { DEFAULT_LEAGUE, DEFAULT_SCHEDULE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureSchedule } from './loop.js';
import { buildOfficialSeason, readOfficialSchedule, scheduleSourceOf, sha256Games, type OfficialScheduleFile } from './officialSchedule.js';

const TEAMS = ['AAA', 'BBB', 'CCC'].map((id) => ({ id, conference: 'EAST', division: 'ATLANTIC' }));
const cal = buildLeagueCalendar(2026).keyDates;
const opts = { season: 2026, start: cal.regularSeasonStart, end: cal.regularSeasonEnd, cupKnockoutStart: cal.cupKnockoutStart, cupFinal: cal.cupFinal, seed: 7 };
const file = (games: OfficialScheduleFile['games'], season = 2026): OfficialScheduleFile =>
  ({ version: 1, season, source: { provider: 'test', urls: [], retrievedAt: '2026-11-15' }, gamesSha256: sha256Games(games), games });
const g = (date: string, homeTeamId: string, awayTeamId: string) => ({ date, homeTeamId, awayTeamId, cup: false, arena: '' });

describe('official schedule validation', () => {
  it('refuses a season mismatch, a team playing twice in a day, games outside the season and unknown teams', () => {
    expect(() => buildOfficialSeason(file([], 2025), TEAMS, opts)).toThrow(/Schedule is for 2025/);
    expect(() => buildOfficialSeason(file([g('2026-11-01', 'AAA', 'BBB'), g('2026-11-01', 'CCC', 'AAA')]), TEAMS, opts)).toThrow(/AAA plays twice on 2026-11-01/);
    expect(() => buildOfficialSeason(file([g('2026-10-01', 'AAA', 'BBB')]), TEAMS, opts)).toThrow(/outside the regular season/);
    expect(() => buildOfficialSeason(file([g('2026-11-01', 'AAA', 'ZZZ')]), TEAMS, opts)).toThrow(/Invalid teams/);
  });

  it('only fills one home + one away per short team (anything else falls back)', () => {
    expect(() => buildOfficialSeason(file([g('2026-11-01', 'AAA', 'BBB')]), TEAMS, opts)).toThrow(/only a 1\+1 fill is supported/);
  });

  it('rejects a tampered or malformed file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sched-'));
    try {
      const f = file([g('2026-11-01', 'AAA', 'BBB')]);
      const path = join(dir, 's.json');
      writeFileSync(path, JSON.stringify(f));
      expect(readOfficialSchedule(path)?.gamesSha256).toBe(f.gamesSha256);
      writeFileSync(path, JSON.stringify({ ...f, games: [g('2026-11-02', 'AAA', 'BBB')] }));
      expect(readOfficialSchedule(path)).toBeUndefined();
      writeFileSync(path, '{');
      expect(readOfficialSchedule(path)).toBeUndefined();
      expect(readOfficialSchedule(join(dir, 'missing.json'))).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

const hasData = existsSync(DEFAULT_LEAGUE) && existsSync(DEFAULT_SCHEDULE);
describe.skipIf(!hasData)('official 2026-27 schedule in a save', () => {
  const league = hasData ? JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile : undefined!;
  const official = hasData ? readOfficialSchedule(DEFAULT_SCHEDULE)! : undefined!;
  const dir = mkdtempSync(join(tmpdir(), 'sched-save-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const make = (seed: number, optIn: boolean, schedulePath = DEFAULT_SCHEDULE) => {
    const save = createSaveFromLeague(':memory:', league, { name: 'sched', saveSeed: seed, userTeamId: 'CHI' });
    if (optIn) {
      const st = save.db.select().from(saveMeta).get()!.settings as Record<string, unknown>;
      save.db.update(saveMeta).set({ settings: { ...st, scheduleSource: scheduleSourceOf(official) } }).run();
    }
    ensureSchedule(save, { schedulePath });
    const games = save.db.select().from(game).where(eq(game.season, 2026)).orderBy(asc(game.id)).all();
    const source = (save.db.select().from(saveMeta).get()!.settings as { scheduleSource?: Record<string, unknown> }).scheduleSource;
    save.close();
    return { games, source };
  };

  it('saves the 1,200 published games and leaves games #81/#82 to the Cup knockout (P11-3)', () => {
    const { games, source } = make(41, true);
    expect(games).toHaveLength(1200);
    expect(source).toMatchObject({ kind: 'OFFICIAL', gamesSha256: official.gamesSha256, filled: 0, cupKnockout: 'PENDING' });
    const key = (x: { date: string; homeTeamId: string; awayTeamId: string }) => `${x.date}:${x.homeTeamId}:${x.awayTeamId}`;
    const saved = new Set(games.map(key));
    for (const p of official.games) expect(saved.has(key(p))).toBe(true);
    expect(games.filter((x) => x.isCupGame)).toHaveLength(official.games.filter((x) => x.cup).length);
  });

  it('without the Cup knockout, fills the two Cup-window games per team to 82 / 41 home each', () => {
    const teams = league.teams.map((t) => ({ id: t.id, conference: t.conference, division: t.division }));
    const { games: built, filled } = buildOfficialSeason(official, teams, opts);
    expect(filled).toBe(30);
    const games = built.map((g) => ({ ...g, isCupGame: g.cup === true }));
    const key = (x: { date: string; homeTeamId: string; awayTeamId: string }) => `${x.date}:${x.homeTeamId}:${x.awayTeamId}`;
    const total = new Map<string, number>(); const home = new Map<string, number>(); const perDay = new Set<string>();
    for (const x of games) {
      for (const t of [x.homeTeamId, x.awayTeamId]) {
        total.set(t, (total.get(t) ?? 0) + 1);
        expect(perDay.has(`${x.date}:${t}`)).toBe(false);
        perDay.add(`${x.date}:${t}`);
      }
      home.set(x.homeTeamId, (home.get(x.homeTeamId) ?? 0) + 1);
    }
    expect(new Set(total.values())).toEqual(new Set([82]));
    expect(new Set(home.values())).toEqual(new Set([41]));
    const fills = games.filter((x) => !official.games.some((p) => key(p) === key(x)));
    for (const x of fills) expect(x.date >= cal.cupKnockoutStart && x.date < cal.cupFinal).toBe(true);
  });

  it('is deterministic per save seed', () => {
    const a = make(41, true).games.map((x) => `${x.id}:${x.date}:${x.homeTeamId}:${x.awayTeamId}`);
    const b = make(41, true).games.map((x) => `${x.id}:${x.date}:${x.homeTeamId}:${x.awayTeamId}`);
    expect(a).toEqual(b);
  });

  it('keeps the generated schedule for saves that did not opt in', () => {
    const { games, source } = make(41, false);
    expect(source).toMatchObject({ kind: 'GENERATED_CUP', season: 2026, cupKnockout: 'PENDING' });
    expect(games).toHaveLength(1200);
    expect(games.filter((x) => x.isCupGame)).toHaveLength(60);
  });

  it('falls back to the generated schedule, recorded, when the file changed after the save opted in', () => {
    const path = join(dir, 'changed.json');
    const changed = { ...official, games: official.games.slice(1) };
    writeFileSync(path, JSON.stringify({ ...changed, gamesSha256: sha256Games(changed.games) }));
    const { games, source } = make(41, true, path);
    expect(games).toHaveLength(1200);
    expect(games.filter((x) => x.isCupGame)).toHaveLength(60);
    expect(source).toMatchObject({ kind: 'GENERATED_FALLBACK', fallbackReason: expect.stringMatching(/missing or changed/) });
  });
});
