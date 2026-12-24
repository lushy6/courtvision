import { existsSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { coach, coachProfile, person, player, rosterSlot, staff, teamTactics } from '@nba/schema';
import { and, asc, eq } from 'drizzle-orm';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from './newSave.js';
import { buildTeamSnapshot } from './exhibition.js';
import { loadTactics } from './gamePlan.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
describe.skipIf(!hasLeague)('advanced game-plan persistence and validation', () => {
  const save = hasLeague ? createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile, { name: 'phase9', saveSeed: 9, userTeamId: 'BOS' }) : undefined!;
  const app = hasLeague ? buildApp(save) : undefined!;
  beforeEach(() => { save.sqlite.exec('SAVEPOINT advanced_plan'); });
  afterEach(() => { save.sqlite.exec('ROLLBACK TO advanced_plan; RELEASE advanced_plan'); });
  afterAll(async () => { await app?.close(); save?.close(); });
  const put = (tactics: unknown, rotation?: unknown) => app.inject({ method: 'PUT', url: '/api/teams/BOS/game-plan', payload: { tactics, ...(rotation !== undefined ? { rotation } : {}) } });

  it('persists hunt, coverage and locked decisions and compiles them into game input', async () => {
    const target = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    const tactics = { tempo: 'FAST', shotProfile: 1, pnrHuntPolicy: 'SLOW_FOOTED_BIG', pnrCoverageScheme: 'BLITZ_AND_RECOVER', clutch: {
      twoForOnePolicy: { mode: 'USER_LOCKED', value: false },
      foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'UNDER_7_SEC_NO_TIMEOUTS' },
      atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: target },
    } };
    const response = await put(tactics);
    expect(response.statusCode, response.body).toBe(200);
    expect(loadTactics(save, 'BOS')).toEqual(tactics);
    expect(buildTeamSnapshot(save, 'BOS').tactics).toMatchObject({ pnrHuntPolicy: 'SLOW_FOOTED_BIG', pnrCoverageScheme: 'BLITZ_AND_RECOVER', clutch: tactics.clutch });
    expect(save.db.select().from(teamTactics).where(eq(teamTactics.teamId, 'BOS')).get()!.pnrCoverage).toBe('BLITZ');
    await put({ tempo: 'SLOW', shotProfile: -1 });
    expect(loadTactics(save, 'BOS')).toMatchObject({ ...tactics, tempo: 'SLOW', shotProfile: -1 });
  });

  it.each([
    null, [], { tempo: 'NORMAL', shotProfile: 0, pnrHuntPolicy: 'FAKE' },
    { tempo: 'NORMAL', shotProfile: 0, pnrCoverageScheme: 'SWITCH' },
    { tempo: 'NORMAL', shotProfile: 0, clutch: null },
    { tempo: 'NORMAL', shotProfile: 0, clutch: { twoForOnePolicy: { mode: 'USER_LOCKED', value: 'false' } } },
    { tempo: 'NORMAL', shotProfile: 0, clutch: { foulUpThreePolicy: { mode: 'USER_LOCKED', value: true } } },
    { tempo: 'NORMAL', shotProfile: 0, clutch: { atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'not-on-roster' } } },
    { tempo: 'NORMAL', shotProfile: 0, clutch: { twoForOnePolicy: { mode: 'FAKE' } } },
  ])('rejects malformed tactical settings without writing %j', async tactics => {
    const before = save.db.select().from(teamTactics).all();
    expect((await put(tactics)).statusCode).toBe(400);
    expect(save.db.select().from(teamTactics).all()).toEqual(before);
  });

  it('rolls back tactical edits when a combined rotation update fails', async () => {
    const before = loadTactics(save, 'BOS');
    expect((await put({ tempo: 'FAST', shotProfile: 2 }, [])).statusCode).toBe(400);
    expect(loadTactics(save, 'BOS')).toEqual(before);
  });

  it('preserves other clutch fields during a partial update and tolerates an old saved target leaving the roster', async () => {
    const target = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    expect((await put({ clutch: { twoForOnePolicy: { mode: 'USER_LOCKED', value: false }, atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: target } } })).statusCode).toBe(200);
    expect((await put({ clutch: { foulUpThreePolicy: { mode: 'USER_LOCKED', value: 'ALWAYS' } } })).statusCode).toBe(200);
    expect(loadTactics(save, 'BOS').clutch?.twoForOnePolicy).toEqual({ mode: 'USER_LOCKED', value: false });
    save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, target)).run();
    expect((await put({ tempo: 'FAST', shotProfile: 1 })).statusCode).toBe(200);
    expect((await put({ ...loadTactics(save, 'BOS'), tempo: 'SLOW' })).statusCode).toBe(200);
    expect((await put({ clutch: { atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: 'a-different-nonroster-player' } } })).statusCode).toBe(400);
    expect(buildTeamSnapshot(save, 'BOS').tactics.clutch?.atoPrimaryTargetPlayerId).toEqual({ mode: 'USER_LOCKED', value: 'BEST_CLUTCH_SCORER' });
  });

  it('falls back from an injured ATO target without changing the stored selection', async () => {
    const target = buildTeamSnapshot(save, 'BOS').players[0]!.playerId;
    await put({ clutch: { atoPrimaryTargetPlayerId: { mode: 'USER_LOCKED', value: target } } });
    save.db.update(player).set({ injuryStatus: 'Out (knee)' }).where(eq(player.personId, target)).run();
    expect(buildTeamSnapshot(save, 'BOS').tactics.clutch?.atoPrimaryTargetPlayerId).toEqual({ mode: 'USER_LOCKED', value: 'BEST_CLUTCH_SCORER' });
    expect(loadTactics(save, 'BOS').clutch?.atoPrimaryTargetPlayerId).toEqual({ mode: 'USER_LOCKED', value: target });
  });

  it('maps legacy persisted coverage and hunt settings', async () => {
    await put({ tempo: 'NORMAL', shotProfile: 0 });
    save.db.update(teamTactics).set({ pnrCoverage: 'SWITCH', huntMismatch: true, lateGame: {} }).where(eq(teamTactics.teamId, 'BOS')).run();
    expect(loadTactics(save, 'BOS')).toMatchObject({ pnrCoverageScheme: 'SWITCH_ALL', pnrHuntPolicy: 'WEAKEST_PERIMETER_DEFENDER' });
  });

  it.each([
    [49, 0.39, false, 'NEVER'],
    [50, 0.4, true, 'UNDER_7_SEC_NO_TIMEOUTS'],
    [80, 0.75, true, 'ALWAYS'],
  ] as const)('loads real coach tendencies at analytics %i and foul aggression %f', (analytics, hack, twoForOne, foulUpThree) => {
    // Master seeds a head coach per team (Phase 7 coaching service); drive that coach when present.
    const seeded = save.db.select({ id: staff.id }).from(staff).where(and(eq(staff.teamId, 'BOS'), eq(staff.role, 'HEAD_COACH'))).orderBy(asc(staff.id)).get();
    const coachId = seeded?.id ?? 'test-head-coach';
    if (!seeded) {
      save.db.insert(person).values({ id: coachId, kind: 'STAFF', firstName: 'Test', lastName: 'Coach', birthDate: '1970-01-01', nationality: ['USA'] }).run();
      save.db.insert(staff).values({ id: coachId, personId: coachId, teamId: 'BOS', role: 'HEAD_COACH', ratings: {}, salary: 1 }).run();
    }
    save.db.delete(coach).where(eq(coach.staffId, coachId)).run();
    save.db.delete(coachProfile).where(eq(coachProfile.staffId, coachId)).run();
    save.db.insert(coach).values({ staffId: coachId, tacticalOffense: 75, tacticalDefense: 75, playerDevelopment: 75, manManagement: 75, analyticsAffinity: analytics }).run();
    save.db.insert(coachProfile).values({ staffId: coachId, rotationDepth: 10, staggerStars: true, foulTroublePolicy: 'STANDARD', timeoutAggressiveness: 0.7, hackAggressiveness: hack, preferredSystems: [], adaptivity: 0.7 }).run();
    expect(buildTeamSnapshot(save, 'BOS').tactics.coachClutch).toMatchObject({ twoForOne, foulUpThree });
    save.db.update(coachProfile).set({ hackAggressiveness: 0 }).where(eq(coachProfile.staffId, coachId)).run();
    expect(buildTeamSnapshot(save, 'BOS').tactics.coachClutch?.foulUpThree).toBe('NEVER');
  });
});
