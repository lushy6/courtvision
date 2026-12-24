import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar } from '@nba/cba';
import { CAMP_SLOTS_PER_TEAM, G_LEAGUE_MAX_ASSIGNED, MENTOR_KEYS, MENTOR_PAIRS_PER_TEAM, PRACTICE_EFFECTS } from '@nba/dev';
import type { LeagueFile } from '@nba/league-import';
import { injury, openSaveDb, person, player, playerAttributes, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { TeamDevelopmentDto } from '../api/types.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { buildTeamSnapshot } from '../save/exhibition.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { processRecoveries } from '../season/health.js';
import { developmentTick } from '../season/loop.js';
import {
  activeMentorPairs, applyOffseasonPrograms, defaultCampPicks, defaultMentorPairs, DevelopmentError, gLeagueAssignments, practiceFreshness, practiceLevels,
  programPlayers, setGLeagueAssignment, updateDevelopmentPlan,
} from './programs.js';
import { developmentSettings } from './store.js';
import { savedSettings } from '../save/settingsMemo.js';

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const fresh = (seed = 41) => createSaveFromLeague(':memory:', league, { name: `dev-${seed}`, saveSeed: seed, userTeamId: 'BOS' });
const save = fresh();
afterAll(() => save.close());

it('does not reread the settings document for repeated unchanged practice and assignment views', () => {
  savedSettings(save);
  const currentDate = save.db.select().from(saveMeta).get()!.currentDate;
  const prepare = vi.spyOn(save.sqlite, 'prepare');
  try {
    for (let i = 0; i < 3; i++) { practiceLevels(save); gLeagueAssignments(save, currentDate); }
    expect(prepare.mock.calls.filter(([sql]) => /select\s.*\bsettings\b.*\bfrom\s+"?save_meta"?/i.test(sql))).toHaveLength(0);
  } finally { prepare.mockRestore(); }
});

const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const attrs = (s: SaveHandle) => s.db.select().from(playerAttributes).all().map((a) => `${a.playerId}:${a.attrKey}:${a.current}`).sort();
const code = (fn: () => void) => { try { fn(); } catch (e) { return e instanceof DevelopmentError ? e.statusCode : String(e); } return 200; };

/** Run `fn` and roll the save back afterwards (a rejected rollover, a crashed day). */
function inSavepoint<T>(s: SaveHandle, fn: () => T): T {
  s.sqlite.exec('SAVEPOINT dev_test');
  try { return fn(); } finally { s.sqlite.exec('ROLLBACK TO dev_test; RELEASE dev_test'); }
}

describe('practice and load', () => {
  it('CPU teams stay NORMAL; the user setting maps to bounded effects and leaves recovery unchanged', () => {
    inSavepoint(save, () => {
      expect(practiceLevels(save)('BOS')).toBe('NORMAL');
      updateDevelopmentPlan(save, 'BOS', { practice: 'HEAVY' });
      const level = practiceLevels(save);
      expect(level('BOS')).toBe('HEAVY');
      expect(level('LAL')).toBe('NORMAL');
      expect(practiceFreshness('NORMAL', true)).toBe(92);
      expect(practiceFreshness('NORMAL', false)).toBe(100);
      expect(practiceFreshness('HEAVY', true)).toBeLessThan(92);
      expect(PRACTICE_EFFECTS[level('BOS')].injury).toBeGreaterThan(1);
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { practice: 'BRUTAL' }))).toBe(400);
      expect(code(() => updateDevelopmentPlan(save, 'LAL', { practice: 'LIGHT' }))).toBe(403);

      // Recovery is calendar-based and independent of load: an injury heals on its expected date.
      const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'BOS')).all()[0]!;
      save.db.insert(injury).values({ id: 'inj-test', playerId: slot.playerId, class: 'MINOR', bodyPart: 'Ankle', gameId: null, dateOccurred: date(save),
        expectedReturn: '2026-11-04', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
      save.db.update(player).set({ injuryStatus: 'Out (Ankle)' }).where(eq(player.personId, slot.playerId)).run();
      processRecoveries(save, '2026-11-03', true);
      expect(save.db.select().from(injury).where(eq(injury.id, 'inj-test')).get()!.actualReturn).toBeNull();
      processRecoveries(save, '2026-11-04', true);
      expect(save.db.select().from(injury).where(eq(injury.id, 'inj-test')).get()!.actualReturn).toBe('2026-11-04');
    });
  });

  it('a weekly tick date applies once: repeating it changes nothing', () => {
    inSavepoint(save, () => {
      developmentTick(save, '2026-11-02');
      const once = attrs(save);
      developmentTick(save, '2026-11-02');
      expect(attrs(save)).toEqual(once);
      expect(developmentSettings(save).lastWeeklyTick).toBe('2026-11-02');
    });
  });
});

describe('Development League assignment', () => {
  it('CPU two-ways are on assignment during the regular season only and do not dress', () => {
    const assigned = gLeagueAssignments(save, date(save));
    const cpuTwoWays = save.db.select().from(rosterSlot).all().filter((r) => r.slotType === 'TWO_WAY' && r.teamId !== 'BOS');
    expect(cpuTwoWays.length).toBeGreaterThan(20);
    for (const r of cpuTwoWays) expect(assigned.get(r.playerId)).toBe(r.teamId);
    const bosTwoWays = save.db.select().from(rosterSlot).all().filter((r) => r.slotType === 'TWO_WAY' && r.teamId === 'BOS');
    for (const r of bosTwoWays) expect(assigned.has(r.playerId)).toBe(false); // the user decides
    const lal = buildTeamSnapshot(save, 'LAL').players.map((p) => p.playerId);
    for (const r of cpuTwoWays.filter((x) => x.teamId === 'LAL')) expect(lal).not.toContain(r.playerId);
    const offseason = buildLeagueCalendar(2026).keyDates.regularSeasonEnd;
    expect(gLeagueAssignments(save, `${Number(offseason.slice(0, 4))}-08-01`).size).toBe(0);
  });

  it('assign makes a player unavailable, recall restores him; capacity and eligibility are enforced', () => {
    inSavepoint(save, () => {
      const players = programPlayers(save, date(save), 'BOS');
      const eligible = players.filter((p) => (p.slotType === 'TWO_WAY' || p.yos <= 3) && !p.injured);
      expect(eligible.length).toBeGreaterThanOrEqual(1);
      const target = eligible[0]!;
      expect(buildTeamSnapshot(save, 'BOS').players.map((p) => p.playerId)).toContain(target.id);
      setGLeagueAssignment(save, 'BOS', { playerId: target.id, action: 'ASSIGN' });
      expect(buildTeamSnapshot(save, 'BOS').players.map((p) => p.playerId)).not.toContain(target.id);
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: target.id, action: 'ASSIGN' }))).toBe(409);
      setGLeagueAssignment(save, 'BOS', { playerId: target.id, action: 'RECALL' });
      expect(buildTeamSnapshot(save, 'BOS').players.map((p) => p.playerId)).toContain(target.id);
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: target.id, action: 'RECALL' }))).toBe(409);

      const veteran = players.find((p) => p.slotType === 'STANDARD' && p.yos > 3)!;
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: veteran.id, action: 'ASSIGN' }))).toBe(400);
      expect(code(() => setGLeagueAssignment(save, 'LAL', { playerId: veteran.id, action: 'ASSIGN' }))).toBe(403);

      // Capacity: make every BOS player assignable (two-way, healthy) and fill the cap.
      for (const p of players) save.db.update(rosterSlot).set({ slotType: 'TWO_WAY' }).where(eq(rosterSlot.playerId, p.id)).run();
      for (const p of players) save.db.update(player).set({ injuryStatus: 'HEALTHY' }).where(eq(player.personId, p.id)).run();
      for (const p of players.slice(0, G_LEAGUE_MAX_ASSIGNED)) setGLeagueAssignment(save, 'BOS', { playerId: p.id, action: 'ASSIGN' });
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: players[G_LEAGUE_MAX_ASSIGNED]!.id, action: 'ASSIGN' }))).toBe(409);
    });
  });

  it('P10-1 rehab: needs both an explicit opt-in and an actual injury; an injured assignee logs no weeks', () => {
    inSavepoint(save, () => {
      const players = programPlayers(save, date(save), 'BOS');
      const vet = players.find((p) => p.slotType === 'STANDARD' && p.yos > 3 && !p.injured)!;
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: vet.id, action: 'ASSIGN', rehab: true }))).toBe(400);
      save.db.update(player).set({ injuryStatus: 'OUT (Ankle)' }).where(eq(player.personId, vet.id)).run();
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: vet.id, action: 'ASSIGN' }))).toBe(400);
      expect(code(() => setGLeagueAssignment(save, 'BOS', { playerId: vet.id, action: 'ASSIGN', rehab: true }))).toBe(200);
      expect(developmentSettings(save).gLeague?.[2026]?.[vet.id]).toMatchObject({ teamId: 'BOS', rehab: true });
      expect(gLeagueAssignments(save, date(save)).get(vet.id)).toBe('BOS');
      developmentTick(save, '2026-11-02');
      expect(developmentSettings(save).gLeagueWeeks?.[2026]?.[vet.id]).toBeUndefined();
    });
  });

  it('a weekly tick credits one week per assigned player, once per tick date', () => {
    inSavepoint(save, () => {
      const cpuTwoWay = save.db.select().from(rosterSlot).all().find((r) => r.slotType === 'TWO_WAY' && r.teamId !== 'BOS')!;
      developmentTick(save, '2026-11-02');
      developmentTick(save, '2026-11-02');
      expect(developmentSettings(save).gLeagueWeeks?.[2026]?.[cpuTwoWay.playerId]?.weeks).toBe(1);
      developmentTick(save, '2026-11-09');
      expect(developmentSettings(save).gLeagueWeeks?.[2026]?.[cpuTwoWay.playerId]?.weeks).toBe(2);
    });
  });
});

describe('camps and mentorship', () => {
  it('enforce capacity and eligibility on the user plan', () => {
    inSavepoint(save, () => {
      const players = programPlayers(save, date(save), 'BOS');
      const ids = players.map((p) => p.id);
      const tooMany = ids.slice(0, CAMP_SLOTS_PER_TEAM + 1).map((playerId) => ({ playerId, focus: 'SHOOTING' }));
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { camps: tooMany }))).toBe(400);
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { camps: [{ playerId: ids[0], focus: 'SHOOTING' }, { playerId: ids[0], focus: 'DEFENSE' }] }))).toBe(400);
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { camps: [{ playerId: ids[0], focus: 'JUGGLING' }] }))).toBe(400);
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { camps: [{ playerId: 'not-a-player', focus: 'SHOOTING' }] }))).toBe(400);
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { camps: tooMany.slice(0, CAMP_SLOTS_PER_TEAM) }))).toBe(200);

      // Synthetic eligibility so the test does not depend on the real roster's ages.
      const [m1, m2, m3, y1, y2, y3] = players;
      const mentors = [m1!, m2!, m3!].map((m) => m.id);
      const mentees = [y1!, y2!, y3!].map((y) => y.id);
      for (const id of mentors) {
        save.db.update(player).set({ yos: 12 }).where(eq(player.personId, id)).run();
        save.db.update(person).set({ birthDate: '1990-01-01' }).where(eq(person.id, id)).run();
      }
      for (const id of mentees) {
        save.db.update(player).set({ yos: 1 }).where(eq(player.personId, id)).run();
        save.db.update(person).set({ birthDate: '2005-01-01' }).where(eq(person.id, id)).run();
      }
      const pair = (i: number, j: number) => ({ mentorId: mentors[i], menteeId: mentees[j] });
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [pair(0, 0), pair(0, 1)] }))).toBe(400); // one mentee per mentor
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [pair(0, 0), pair(1, 0)] }))).toBe(400); // one mentor per mentee
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [pair(0, 0), pair(1, 1), pair(2, 2)] }))).toBe(400); // capacity
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [{ mentorId: mentees[0], menteeId: mentees[1] }] }))).toBe(400); // too young to mentor
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [{ mentorId: mentors[0], menteeId: mentors[1] }] }))).toBe(400); // too old to be mentored
      expect(code(() => updateDevelopmentPlan(save, 'BOS', { mentorships: [pair(0, 0), pair(1, 1)] }))).toBe(200);
      expect(MENTOR_PAIRS_PER_TEAM).toBe(2);
      // The pairs apply once at the yearly step, and the mentee gains (mentor scale ≥ 0.5, IQ group below potential).
      const r = applyOffseasonPrograms(save, 2026, '2027-09-29', 41);
      expect(r.mentorships.filter((m) => m.teamId === 'BOS').map((m) => [m.mentorId, m.menteeId])).toEqual([[mentors[0], mentees[0]], [mentors[1], mentees[1]]]);
    });
  });

  it('P10-2: an active pair is applied weekly to the mentee only and is dropped once the mentee leaves', () => {
    const run = (pairs: { mentorId: string; menteeId: string }[]) => inSavepoint(save, () => {
      const [m, y] = programPlayers(save, date(save), 'BOS');
      save.db.update(player).set({ yos: 12 }).where(eq(player.personId, m!.id)).run();
      save.db.update(person).set({ birthDate: '1990-01-01' }).where(eq(person.id, m!.id)).run();
      save.db.update(player).set({ yos: 1 }).where(eq(player.personId, y!.id)).run();
      save.db.update(person).set({ birthDate: '2005-01-01' }).where(eq(person.id, y!.id)).run();
      // Room to grow so the mental keys can move.
      save.db.update(playerAttributes).set({ potential: 99 }).where(eq(playerAttributes.playerId, y!.id)).run();
      updateDevelopmentPlan(save, 'BOS', { mentorships: pairs.length ? [{ mentorId: m!.id, menteeId: y!.id }] : [] });
      const active = activeMentorPairs(save, date(save)).filter((a) => a.teamId === 'BOS');
      for (let w = 0; w < 5; w++) developmentTick(save, `2026-11-${String(2 + w * 7).padStart(2, '0')}`);
      const mental = save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, y!.id)).all()
        .filter((a) => (MENTOR_KEYS as readonly string[]).includes(a.attrKey)).reduce((t, a) => t + a.current, 0);
      const others = attrs(save).filter((r) => !r.startsWith(`${y!.id}:`));
      const recorded = developmentSettings(save).activeMentees ?? [];
      save.db.update(rosterSlot).set({ teamId: 'NYK' }).where(eq(rosterSlot.playerId, y!.id)).run();
      const afterTrade = activeMentorPairs(save, date(save)).some((a) => a.teamId === 'BOS' && a.menteeId === y!.id);
      return { active, mental, others, recorded, menteeId: y!.id, afterTrade };
    });
    const off = run([]);
    const on = run([{ mentorId: 'x', menteeId: 'y' }]);
    expect(off.active).toEqual([]);
    expect(on.active.map((a) => a.menteeId)).toEqual([on.menteeId]);
    expect(on.recorded).toContain(on.menteeId);
    expect(off.recorded).not.toContain(on.menteeId);
    // ~0.007/attribute/week (size checked in @nba/dev), so 5 rounded weeks may not move yet; never lower.
    expect(on.mental).toBeGreaterThanOrEqual(off.mental);
    expect(on.others).toEqual(off.others); // own RNG stream: nobody else's development moves
    expect(on.afterTrade).toBe(false);
  });

  it('P10-2: revalidates mentor eligibility after a pairing was saved', () => inSavepoint(save, () => {
    const [m, y] = programPlayers(save, date(save), 'BOS');
    save.db.update(player).set({ yos: 12 }).where(eq(player.personId, m!.id)).run();
    save.db.update(person).set({ birthDate: '1990-01-01' }).where(eq(person.id, m!.id)).run();
    save.db.update(player).set({ yos: 1 }).where(eq(player.personId, y!.id)).run();
    save.db.update(person).set({ birthDate: '2005-01-01' }).where(eq(person.id, y!.id)).run();
    updateDevelopmentPlan(save, 'BOS', { mentorships: [{ mentorId: m!.id, menteeId: y!.id }] });
    expect(activeMentorPairs(save, date(save)).some((p) => p.mentorId === m!.id)).toBe(true);
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, m!.id)).run();
    expect(activeMentorPairs(save, date(save)).some((p) => p.mentorId === m!.id)).toBe(false);
  }));

  it('CPU defaults are deterministic and within capacity for every team', () => {
    const all = programPlayers(save, date(save));
    for (const teamId of new Set(all.map((p) => p.teamId))) {
      const team = all.filter((p) => p.teamId === teamId);
      const camps = defaultCampPicks(team);
      const pairs = defaultMentorPairs(team);
      expect(camps.length).toBeLessThanOrEqual(CAMP_SLOTS_PER_TEAM);
      expect(new Set(camps.map((c) => c.playerId)).size).toBe(camps.length);
      expect(pairs.length).toBeLessThanOrEqual(MENTOR_PAIRS_PER_TEAM);
      expect(new Set(pairs.flatMap((x) => [x.mentorId, x.menteeId])).size).toBe(pairs.length * 2);
      expect(defaultCampPicks([...team].reverse())).toEqual(camps);
      expect(defaultMentorPairs([...team].reverse())).toEqual(pairs);
    }
    expect(all.some((p) => defaultCampPicks(all.filter((x) => x.teamId === p.teamId)).length === CAMP_SLOTS_PER_TEAM)).toBe(true);
  });

  it('apply exactly once: a second call is a no-op, a rolled-back call leaves nothing, and replays are identical', () => {
    inSavepoint(save, () => {
      const before = attrs(save);
      // Rolled back (e.g. a rejected rollover): no ledger, no ratings change.
      inSavepoint(save, () => applyOffseasonPrograms(save, 2026, '2027-09-29', 41));
      expect(attrs(save)).toEqual(before);
      expect(developmentSettings(save).applied?.[2026]).toBeUndefined();

      const first = applyOffseasonPrograms(save, 2026, '2027-09-29', 41);
      const after = attrs(save);
      expect(after).not.toEqual(before);
      expect(first.camps.length).toBeGreaterThan(50);
      expect(first.camps.every((c) => c.points >= 0)).toBe(true);
      expect(first.mentorships.every((m) => m.points >= 0)).toBe(true);
      const second = applyOffseasonPrograms(save, 2026, '2027-09-29', 41);
      expect(second).toEqual(first);
      expect(attrs(save)).toEqual(after);

      // Same seed and plan on a fresh save: identical result (determinism).
      const other = fresh(41);
      try {
        expect(applyOffseasonPrograms(other, 2026, '2027-09-29', 41)).toEqual(first);
        expect(attrs(other)).toEqual(after);
      } finally { other.close(); }
    });
  });

  it('new draft arrivals get no offseason programs (same rule as the yearly tick); a user pick of one is skipped', () => {
    inSavepoint(save, () => {
      const target = programPlayers(save, date(save), 'BOS')[0]!;
      save.db.update(player).set({ draftYear: 2027 }).where(eq(player.personId, target.id)).run();
      updateDevelopmentPlan(save, 'BOS', { camps: [{ playerId: target.id, focus: 'SHOOTING' }] });
      const before = save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, target.id)).all();
      const r = applyOffseasonPrograms(save, 2026, '2027-09-29', 41);
      expect(r.camps.some((c) => c.playerId === target.id)).toBe(false);
      expect(r.skipped).toContainEqual(expect.objectContaining({ teamId: 'BOS', playerId: target.id }));
      expect(save.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, target.id)).all()).toEqual(before);
    });
  });

  it('a user plan of [] means no camps for that team; staff default otherwise', () => {
    inSavepoint(save, () => {
      updateDevelopmentPlan(save, 'BOS', { camps: [], mentorships: [] });
      const r = applyOffseasonPrograms(save, 2026, '2027-09-29', 41);
      expect(r.camps.filter((c) => c.teamId === 'BOS')).toEqual([]);
      expect(r.mentorships.filter((c) => c.teamId === 'BOS')).toEqual([]);
      expect(r.camps.filter((c) => c.teamId === 'LAL').length).toBeGreaterThan(0);
    });
  });
});

describe('API and reopen', () => {
  it('serves the plan, accepts edits and keeps them and the ledger across a reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-dev-'));
    const path = join(dir, 'dev.nbasave');
    try {
      const s1 = createSaveFromLeague(path, league, { name: 'dev-reopen', saveSeed: 7, userTeamId: 'BOS' });
      const app = buildApp(s1);
      const get = await app.inject({ method: 'GET', url: '/api/teams/BOS/development' });
      expect(get.statusCode).toBe(200);
      const dto = get.json<TeamDevelopmentDto>();
      expect(dto.training.baselineFactor).toBe(0.86);
      expect(dto.affiliate?.name).toBe('Portland Harbors');
      expect(dto.editable).toBe(true);
      expect(dto.camps.auto).toBe(true);
      expect(JSON.stringify(dto)).not.toMatch(/potential/i);
      const pick = dto.players[0]!.id;
      const put = await app.inject({ method: 'PUT', url: '/api/teams/BOS/development', payload: { practice: 'LIGHT', camps: [{ playerId: pick, focus: 'DEFENSE' }] } });
      expect(put.statusCode).toBe(200);
      expect(put.json<TeamDevelopmentDto>().camps).toMatchObject({ auto: false, picks: [{ playerId: pick, focus: 'DEFENSE' }] });
      expect((await app.inject({ method: 'PUT', url: '/api/teams/LAL/development', payload: { practice: 'HEAVY' } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'GET', url: '/api/teams/LAL/development' })).json<TeamDevelopmentDto>().lastOffseason).toBeNull();
      applyOffseasonPrograms(s1, 2026, '2027-09-29', 7);
      const applied = developmentSettings(s1).applied?.[2026];
      await app.close();
      s1.close();

      const s2 = openSaveDb(path);
      try {
        expect(practiceLevels(s2)('BOS')).toBe('LIGHT');
        expect(developmentSettings(s2).applied?.[2026]).toEqual(applied);
        const before = attrs(s2);
        applyOffseasonPrograms(s2, 2026, '2027-09-29', 7);
        expect(attrs(s2)).toEqual(before);
      } finally { s2.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
