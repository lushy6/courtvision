import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSaveDb, team, type SaveHandle } from '@nba/schema';
import { ensureFranchiseStaff } from '../franchise/staffService.js';
import { ensureCoachingProfiles } from './coachService.js';
import { calculateStaffSynergy } from './staffSynergy.js';

describe('Coaching Staff Synergy System', () => {
  let save: SaveHandle;

  beforeEach(() => {
    save = openSaveDb(':memory:');
    save.db.insert(team).values([
      {
        id: 'OKC',
        abbrev: 'OKC',
        city: 'Oklahoma City',
        name: 'Thunder',
        conference: 'WEST',
        division: 'NORTHWEST',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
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
    ]).run();

    ensureFranchiseStaff(save);
    ensureCoachingProfiles(save);
  });

  afterEach(() => {
    save.close();
  });

  it('calculates bounded synergy scores for franchise coaching staff', () => {
    const synergy = calculateStaffSynergy(save, 'OKC');
    expect(synergy.overallSynergy).toBeGreaterThanOrEqual(40);
    expect(synergy.overallSynergy).toBeLessThanOrEqual(95);
    expect(synergy.offensiveSynergy).toBeGreaterThanOrEqual(40);
    expect(synergy.offensiveSynergy).toBeLessThanOrEqual(95);
    expect(synergy.defensiveSynergy).toBeGreaterThanOrEqual(40);
    expect(synergy.defensiveSynergy).toBeLessThanOrEqual(95);
    expect(synergy.developmentSynergy).toBeGreaterThanOrEqual(40);
    expect(synergy.developmentSynergy).toBeLessThanOrEqual(95);
    expect(synergy.notes.length).toBeGreaterThan(0);
  });

  it('rewards tactical balance and alignment across departments', () => {
    const bosSynergy = calculateStaffSynergy(save, 'BOS');
    expect(bosSynergy.analyticsSynergy).toBeGreaterThanOrEqual(50);
    expect(bosSynergy.notes.some((n) => n.length > 0)).toBe(true);
  });
});
