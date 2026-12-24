import { readFileSync } from 'node:fs';
import { programKeys, TRAINING_SLOTS_PER_TEAM, type AttrValues } from '@nba/dev';
import type { LeagueFile } from '@nba/league-import';
import { ATTRIBUTE_KEYS, openSaveDb, person, player, playerAttributes, saveMeta, season, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { developmentTick } from '../season/loop.js';
import { progressionState } from '../coaching/progression.js';
import { headCoachStaffId } from '../franchise/staffService.js';
import { DevelopmentError, programPlayers } from './programs.js';
import { developmentSettings } from './store.js';
import { setTrainingProgram, trainingAssignments, weeklyTrainingGrowth } from './training.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const save = createSaveFromLeague(':memory:', league, { name: 'train-41', saveSeed: 41, userTeamId: 'BOS' });
afterAll(() => save.close());

describe('persisted CPU training', () => {
  it('retains the first Shot Doctor ceiling baseline through replay, reopen and a later season', () => {
    let isolated = openSaveDb(save.sqlite.serialize());
    try {
      const id = programPlayers(isolated, today(isolated), 'BOS')[0]!.id;
      const state = progressionState(isolated)!, head = headCoachStaffId(isolated, 'BOS');
      state.coaches[head] = { xp: 600, spent: 6, manual: true, tiers: { SHOT_DOCTOR: 3 } };
      isolated.sqlite.prepare("UPDATE save_meta SET settings=json_set(settings,'$.coachProgression',json(?))").run(JSON.stringify(state));
      isolated.db.update(playerAttributes).set({ current: 70, potential: 70 }).where(eq(playerAttributes.playerId, id)).run();
      isolated.db.update(player).set({ injuryStatus: 'HEALTHY' }).where(eq(player.personId, id)).run();
      setTrainingProgram(isolated, 'BOS', { playerId: id, program: 'CATCH_SHOOT_3' });
      developmentTick(isolated, '2026-11-23');
      const baseline = developmentSettings(isolated).shotDoctorBaselines![id];
      expect(baseline).toEqual({ catchShoot3: 70, freeThrow: 70 });
      const image = isolated.sqlite.serialize();
      developmentTick(isolated, '2026-11-23'); expect(isolated.sqlite.serialize()).toEqual(image);
      isolated.close(); isolated = openSaveDb(image);
      isolated.db.insert(season).values({ season: 2027, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
      isolated.db.update(saveMeta).set({ currentDate: '2027-11-23' }).run();
      setTrainingProgram(isolated, 'BOS', { playerId: id, program: 'CATCH_SHOOT_3' });
      isolated.db.update(playerAttributes).set({ current: 73, potential: 73 }).where(eq(playerAttributes.playerId, id)).run();
      developmentTick(isolated, '2027-11-23');
      expect(developmentSettings(isolated).shotDoctorBaselines![id]).toEqual(baseline);
    } finally { isolated.close(); }
  });
  it('bounds Shot Doctor ceilings to two shooting attributes without mutating or compounding saved potentials', () => {
    const cur = Object.fromEntries(ATTRIBUTE_KEYS.map(k => [k, 70])) as AttrValues;
    const pot = { ...cur }, original = { ...pot };
    const input = { playerId: 'test-shooter', teamId: 'BOS', program: 'CATCH_SHOOT_3' as const, age: 20, yos: 1, mpg: 24, mentored: false, coachRating: 80 };
    expect(weeklyTrainingGrowth(cur, pot, input, 41, '2026-11-02')).toEqual(cur);
    const first = weeklyTrainingGrowth(cur, pot, { ...input, shotDoctorTier: 3 }, 41, '2026-11-02');
    expect(first.catchShoot3).toBeGreaterThan(cur.catchShoot3);
    expect(first.freeThrow).toBeGreaterThan(cur.freeThrow);
    expect(first.offBallMovement).toBe(cur.offBallMovement);
    for (const tier of [1,2,3] as const) {
      let next = { ...cur };
      for (let week = 0; week < 1200; week++) next = weeklyTrainingGrowth(next, pot, { ...input, shotDoctorTier: tier }, 41, `week-${week}`);
      expect(next.catchShoot3).toBeGreaterThan(70);
      expect(next.freeThrow).toBeGreaterThan(70);
      expect(next.catchShoot3).toBeLessThanOrEqual(70 + tier);
      expect(next.freeThrow).toBeLessThanOrEqual(70 + tier);
      for (const k of ATTRIBUTE_KEYS.filter(k => k !== 'catchShoot3' && k !== 'freeThrow')) expect(next[k]).toBe(cur[k]);
    }
    let drifted = { ...cur, catchShoot3: 73, freeThrow: 73 };
    const driftedPotential = { ...pot, catchShoot3: 73, freeThrow: 73 };
    for (let week = 0; week < 1200; week++) drifted = weeklyTrainingGrowth(drifted, driftedPotential,
      { ...input, shotDoctorTier: 3, shotDoctorBaseline: { catchShoot3: 70, freeThrow: 70 } }, 41, `next-season-${week}`);
    expect(drifted.catchShoot3).toBe(73); expect(drifted.freeThrow).toBe(73);
    expect(pot).toEqual(original);
    expect(weeklyTrainingGrowth(cur, pot, { ...input, program: 'POST_SCORING', shotDoctorTier: 3 }, 41, '2026-11-02')).toEqual(cur);
    const max = Object.fromEntries(ATTRIBUTE_KEYS.map(k => [k, 100])) as AttrValues;
    expect(weeklyTrainingGrowth(max, max, { ...input, shotDoctorTier: 3 }, 41, '2026-11-02')).toEqual(max);
  });
  it('records CPU prospect assignments under the same capacity and preserves user choices on replay', () => {
    const isolated = openSaveDb(save.sqlite.serialize());
    try {
    setTrainingProgram(isolated, 'BOS', { playerId: programPlayers(isolated, today(isolated), 'BOS')[0]!.id, program: 'CATCH_SHOOT_3' });
    const beforeUser = [...trainingAssignments(isolated, 2026)].filter(([,p]) => p.teamId === 'BOS');
    developmentTick(isolated, '2026-11-23');
    const assignments = trainingAssignments(isolated, 2026), cpu = [...assignments].filter(([,p]) => p.teamId !== 'BOS');
    expect(cpu.length).toBeGreaterThan(0);
    const roster = new Map(programPlayers(isolated, '2026-11-23').map(p => [p.id,p]));
    const counts = new Map<string, number>();
    for (const [id,a] of cpu) {
      expect(roster.get(id)?.teamId).toBe(a.teamId);
      expect(roster.get(id)?.age).toBeLessThanOrEqual(23);
      counts.set(a.teamId, (counts.get(a.teamId) ?? 0) + 1);
    }
    expect([...counts.values()].every(n => n <= TRAINING_SLOTS_PER_TEAM)).toBe(true);
    expect([...assignments].filter(([,p]) => p.teamId === 'BOS')).toEqual(beforeUser);
    const before = isolated.sqlite.serialize(); developmentTick(isolated, '2026-11-23');
    expect(isolated.sqlite.serialize()).toEqual(before);
    const reopened = openSaveDb(before);
    try { expect([...trainingAssignments(reopened, 2026)]).toEqual([...assignments]); }
    finally { reopened.close(); }
    } finally { isolated.close(); }
  });
});

const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const attrs = (s: SaveHandle) => s.db.select().from(playerAttributes).all().map((a) => `${a.playerId}:${a.attrKey}:${a.current}`).sort();
const code = (fn: () => void) => { try { fn(); } catch (e) { return e instanceof DevelopmentError ? e.statusCode : String(e); } return 200; };
const weeks = ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07', '2026-12-14', '2026-12-21'];

function inSavepoint<T>(s: SaveHandle, fn: () => T): T {
  s.sqlite.exec('SAVEPOINT train_test');
  try { return fn(); } finally { s.sqlite.exec('ROLLBACK TO train_test; RELEASE train_test'); }
}

describe('P10-9 training programs on a save', () => {
  it('validates ownership, program and capacity', () => inSavepoint(save, () => {
    const bos = programPlayers(save, today(save), 'BOS');
    const lal = programPlayers(save, today(save), 'LAL');
    expect(code(() => setTrainingProgram(save, 'LAL', { playerId: lal[0]!.id, program: 'POST_SCORING' }))).toBe(403);
    expect(code(() => setTrainingProgram(save, 'BOS', { playerId: bos[0]!.id, program: 'DUNK_CONTEST' }))).toBe(400);
    expect(code(() => setTrainingProgram(save, 'BOS', { playerId: lal[0]!.id, program: 'POST_SCORING' }))).toBe(400);
    for (let i = 0; i < TRAINING_SLOTS_PER_TEAM; i++) setTrainingProgram(save, 'BOS', { playerId: bos[i]!.id, program: 'CATCH_SHOOT_3' });
    expect(code(() => setTrainingProgram(save, 'BOS', { playerId: bos[TRAINING_SLOTS_PER_TEAM]!.id, program: 'POST_SCORING' }))).toBe(409);
    // Changing an existing assignment does not need a free slot; clearing frees one.
    expect(code(() => setTrainingProgram(save, 'BOS', { playerId: bos[0]!.id, program: 'BADGE_FLOOR_GENERAL' }))).toBe(200);
    setTrainingProgram(save, 'BOS', { playerId: bos[1]!.id, program: null });
    expect(code(() => setTrainingProgram(save, 'BOS', { playerId: bos[TRAINING_SLOTS_PER_TEAM]!.id, program: 'POST_SCORING' }))).toBe(200);
  }));

  it('applies weekly to the trainee only, once per tick date, with a ledger receipt', () => {
    const run = (assign: boolean) => inSavepoint(save, () => {
      const y = programPlayers(save, today(save), 'BOS')[0]!;
      save.db.update(person).set({ birthDate: '2005-06-01' }).where(eq(person.id, y.id)).run();
      save.db.update(player).set({ yos: 1, injuryStatus: 'HEALTHY' }).where(eq(player.personId, y.id)).run();
      save.db.update(playerAttributes).set({ potential: 99 }).where(eq(playerAttributes.playerId, y.id)).run();
      if (assign) setTrainingProgram(save, 'BOS', { playerId: y.id, program: 'CATCH_SHOOT_3' });
      for (const w of weeks) developmentTick(save, w);
      const before = attrs(save);
      developmentTick(save, weeks.at(-1)!); // replay of the same date
      const replayed = attrs(save);
      const keys = programKeys('CATCH_SHOOT_3') as readonly string[];
      const trained = save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, y.id)).all()
        .filter((a) => keys.includes(a.attrKey)).reduce((t, a) => t + a.current, 0);
      return { id: y.id, trained, others: before.filter((r) => !r.startsWith(`${y.id}:`)), same: replayed.join() === before.join(), log: developmentSettings(save).trainingLog };
    });
    const off = run(false), on = run(true);
    // ~0.01/attribute/week before rounding (season size checked in @nba/dev), so 8 weeks may not move a rounded rating yet; never lower.
    expect(on.trained).toBeGreaterThanOrEqual(off.trained);
    expect(on.others).toEqual(off.others); // own RNG stream: nobody else's development moves
    expect(on.same).toBe(true);
    const rec = Object.values(on.log ?? {})[0]?.[on.id];
    expect(rec).toMatchObject({ program: 'CATCH_SHOOT_3', weeks: weeks.length, lastTick: weeks.at(-1) });
    expect(rec!.points).toBeGreaterThan(0);
    expect(off.log === undefined || Object.values(off.log).every((l) => !l[on.id])).toBe(true);
  });

  it('injured players are paused; a mentee leaves IQ keys to the mentor; age scales the gain', () => inSavepoint(save, () => {
    const id = programPlayers(save, today(save), 'BOS')[0]!.id;
    save.db.update(player).set({ injuryStatus: 'Out (Ankle)' }).where(eq(player.personId, id)).run();
    setTrainingProgram(save, 'BOS', { playerId: id, program: 'PNR_PLAYMAKING' });
    developmentTick(save, weeks[0]!);
    expect(Object.values(developmentSettings(save).trainingLog ?? {}).some((l) => l[id])).toBe(false);

    const cur = Object.fromEntries(programKeys('BADGE_FLOOR_GENERAL').map((k) => [k, 60])) as never;
    const pot = Object.fromEntries(programKeys('BADGE_FLOOR_GENERAL').map((k) => [k, 90])) as never;
    const base = { playerId: 'p', teamId: 'BOS', program: 'BADGE_FLOOR_GENERAL' as const, yos: 1, mpg: 30, coachRating: 50 };
    const young = weeklyTrainingGrowth(cur, pot, { ...base, age: 20, mentored: false }, 41, weeks[0]!);
    const mentee = weeklyTrainingGrowth(cur, pot, { ...base, age: 20, mentored: true }, 41, weeks[0]!);
    const vet = weeklyTrainingGrowth(cur, pot, { ...base, age: 31, yos: 10, mentored: false }, 41, weeks[0]!);
    const sum = (a: Record<string, number>) => programKeys('BADGE_FLOOR_GENERAL').reduce((t, k) => t + a[k]!, 0);
    expect(sum(young)).toBeGreaterThan(sum(vet));
    expect((mentee as Record<string, number>).basketballIQ).toBe(60); // IQ_MENTAL left to the mentor
    expect((mentee as Record<string, number>).playmaking).toBeGreaterThan(60);
  }));
});
