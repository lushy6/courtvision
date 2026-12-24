import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coach, coachProfile, openSaveDb, person, staff, team, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import type { PlayerSimView } from '@nba/engine';
import { coachSchemeFriction, ensureCoachingProfiles, getCoachProfile, getEffectiveTactics, updateCoachScheme } from './coachService.js';

function makeMockPlayer(id: string, name: string): PlayerSimView {
  return {
    playerId: id,
    name,
    positions: ['PG'],
    heightIn: 75,
    attrs: new Int16Array(ATTRIBUTE_KEYS.length).fill(65),
    freshness: 100,
    available: true,
    usage: 20,
    threePointTendency: 0.35,
  };
}

describe('Coach Service & Tactics Integration', () => {
  it('bounds forced-scheme friction and exempts compatible schemes and adaptable coaches', () => {
    const preferred = ['PACE_AND_SPACE'] as const;
    const forced = coachSchemeFriction(preferred, 'GRIT_AND_GRIND', { ego: 100, adaptable: false });
    expect(forced.factor).toBe(0.8);
    expect(coachSchemeFriction(preferred, 'GRIT_AND_GRIND', { ego: 100, adaptable: true }).factor).toBe(1);
    expect(coachSchemeFriction(preferred, 'PACE_AND_SPACE', { ego: 100, adaptable: false }).factor).toBe(1);
    expect(coachSchemeFriction(preferred, 'GRIT_AND_GRIND').factor).toBe(1);
  });
  let save: SaveHandle;

  beforeEach(() => {
    save = openSaveDb(':memory:');
    save.db.insert(team).values([
      {
        id: 'BOS',
        abbrev: 'BOS',
        city: 'Boston',
        name: 'Harbors',
        conference: 'EAST',
        division: 'ATLANTIC',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
      {
        id: 'MIA',
        abbrev: 'MIA',
        city: 'Miami',
        name: 'Heat',
        conference: 'EAST',
        division: 'SOUTHEAST',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
    ]).run();
  });

  afterEach(() => {
    save.close();
  });

  it('ensures coaching profiles are deterministically created for all teams', () => {
    ensureCoachingProfiles(save);

    const bosCoach = getCoachProfile(save, 'BOS');
    expect(bosCoach.teamId).toBe('BOS');
    expect(bosCoach.preferredScheme).toBe('FIVE_OUT_MOTION');
    expect(bosCoach.tacticalOffense).toBeGreaterThanOrEqual(60);
    expect(bosCoach.tacticalDefense).toBeGreaterThanOrEqual(60);
    expect(bosCoach.rotationDepth).toBeGreaterThanOrEqual(8);

    const miaCoach = getCoachProfile(save, 'MIA');
    expect(miaCoach.preferredScheme).toBe('GRIT_AND_GRIND');
  });

  it('repairs partial legacy staff at the mutation boundary without replacing a custom head coach', () => {
    save.db.insert(person).values({ id: 'custom-person', firstName: 'Existing', lastName: 'Coach', nationality: [], kind: 'STAFF' }).run();
    save.db.insert(staff).values({ id: 'custom-head', personId: 'custom-person', teamId: 'BOS', role: 'HEAD_COACH', ratings: {}, salary: 123, reputation: 88, securityScore: 80 }).run();
    save.db.insert(coach).values({ staffId: 'custom-head', tacticalOffense: 91, tacticalDefense: 82, playerDevelopment: 83, manManagement: 84, preferredScheme: 'PRINCETON', analyticsAffinity: 85 }).run();
    const before = save.db.select().from(coach).all();
    ensureCoachingProfiles(save);
    expect(save.db.select().from(coach).where(eq(coach.staffId, 'custom-head')).get()).toEqual(before[0]);
    expect(save.db.select().from(coachProfile).where(eq(coachProfile.staffId, 'custom-head')).get()).toBeDefined();
    expect(save.db.select().from(staff).where(eq(staff.teamId, 'BOS')).all()).toHaveLength(6);
    expect(getCoachProfile(save, 'BOS')).toMatchObject({ staffId: 'custom-head', preferredScheme: 'PRINCETON', tacticalOffense: 91 });
    const rows = save.sqlite.serialize(); ensureCoachingProfiles(save); expect(save.sqlite.serialize()).toEqual(rows);
  });

  it('allows updating coach preferred offensive scheme', () => {
    ensureCoachingProfiles(save);

    updateCoachScheme(save, 'BOS', 'PACE_AND_SPACE');
    const updated = getCoachProfile(save, 'BOS');
    expect(updated.preferredScheme).toBe('PACE_AND_SPACE');
    expect(updated.preferredSystems).toContain('PACE_AND_SPACE');
  });

  it('resolves effective engine tactics within strict bounds', () => {
    ensureCoachingProfiles(save);
    const players = Array.from({ length: 10 }, (_, i) => makeMockPlayer(`p${i}`, `Player ${i}`));

    const effective = getEffectiveTactics(save, 'BOS', players);
    expect(effective.tactics.tempo).toBeGreaterThanOrEqual(0.85);
    expect(effective.tactics.tempo).toBeLessThanOrEqual(1.15);
    expect(effective.tactics.threePointBias).toBeGreaterThanOrEqual(-0.20);
    expect(effective.tactics.threePointBias).toBeLessThanOrEqual(0.20);

    expect(effective.schemeFit.fitScore).toBeGreaterThanOrEqual(0);
    expect(effective.schemeFit.fitScore).toBeLessThanOrEqual(1);
    expect(effective.synergy.overallSynergy).toBeGreaterThanOrEqual(40);
  });
});
