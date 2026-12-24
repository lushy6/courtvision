import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import { facility, leagueFinancials, manager, owner, saveMeta, season, team } from '@nba/schema';
import {
  checkOwnerSpendingConstraint,
  ensureFranchiseOwners,
  evaluateBoardConfidence,
  getOwner,
} from './ownerService.js';
import {
  deductAnnualFacilityUpkeep,
  ensureFranchiseFacilities,
  getFacilities,
  requestFacilityUpgrade,
} from './facilityService.js';
import { ensureFranchiseStaff, getStaff } from './staffService.js';

describe('Franchise Management & Owner System', () => {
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
        id: 'CHA',
        abbrev: 'CHA',
        city: 'Charlotte',
        name: 'Crowns',
        conference: 'EAST',
        division: 'SOUTHEAST',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
      {
        id: 'GSW',
        abbrev: 'GSW',
        city: 'Golden State',
        name: 'Fog',
        conference: 'WEST',
        division: 'PACIFIC',
        baeUsedSeasons: [],
        designatedPlayerSlotsUsed: 0,
      },
    ]).run();

    save.db.insert(saveMeta).values({
      id: 'save-test',
      name: 'franchise-test',
      saveSeed: 42,
      currentDate: '2026-10-20',
      dayIndex: 0,
      userTeamId: 'OKC',
      settings: {},
      engineVersion: 'test',
      schemaVersion: 4,
      createdAt: '2026-10-20',
    }).run();

    save.db.insert(season).values({
      season: 2026,
      phase: 'REGULAR_SEASON_PRE_DEADLINE',
    }).run();

    save.db.insert(leagueFinancials).values({
      season: 2026,
      cap: 154_647_000,
      floor: 139_182_000,
      tax: 187_895_000,
      apron1: 195_945_000,
      apron2: 208_315_000,
      ntMle: 15_100_000,
      tpMle: 5_700_000,
      roomMle: 9_200_000,
      bae: 4_700_000,
      taxBracketSize: 5_000_000,
      taxRates: { standard: [1.5, 1.75, 2.5, 3.25], repeater: [2.5, 2.75, 3.5, 4.25] },
      tradeBufferLow: 7_500_000,
      tradeBreakHigh: 29_000_000,
      tradeCushion: 250_000,
      roomCushion: 100_000,
      cashLimit: 7_200_000,
      stretchCapPct: 0.15,
      maxPct: { '25': 0.25, '30': 0.3, '35': 0.35 },
      minSalaryByYos: [1_157_153, 1_862_265, ...Array<number>(9).fill(2_087_519)],
      rookieScale: [],
      twoWaySalary: 578_577,
      avgSalary: 11_000_000,
      isProjection: false,
    }).run();
  });

  afterEach(() => {
    save.close();
  });

  describe('Owner Spending Authority', () => {
    it('seeds distinct owner personalities and spending authorities for franchises', () => {
      ensureFranchiseOwners(save);

      const okc = getOwner(save, 'OKC');
      expect(okc.personality).toBe('PATIENT_BUILDER');
      expect(okc.spendingAuthority).toBe('BELOW_FIRST_APRON');
      expect(okc.patience).toBeGreaterThanOrEqual(80);

      const cha = getOwner(save, 'CHA');
      expect(cha.personality).toBe('PENNY_PINCHER');
      expect(cha.spendingAuthority).toBe('BELOW_TAX');
      expect(cha.frugality).toBeGreaterThanOrEqual(90);

      const gsw = getOwner(save, 'GSW');
      expect(gsw.personality).toBe('WIN_NOW_SPENDER');
      expect(gsw.spendingAuthority).toBe('NO_LIMIT');
    });

    it('blocks spending when team payroll exceeds owner authority limit', () => {
      ensureFranchiseOwners(save);

      // Charlotte owner forbids entering luxury tax (BELOW_TAX limit = $187.895M)
      const resAllowed = checkOwnerSpendingConstraint(save, 'CHA', 170_000_000, 2026);
      expect(resAllowed.allowed).toBe(true);

      const resBlocked = checkOwnerSpendingConstraint(save, 'CHA', 190_000_000, 2026);
      expect(resBlocked.allowed).toBe(false);
      expect(resBlocked.reason).toMatch(/forbids team payroll from exceeding/);
    });

    it('enforces luxury tax tolerance thresholds for spender owners', () => {
      ensureFranchiseOwners(save);

      // GSW owner has NO_LIMIT spending authority but a $120M budget tolerance
      const checkTaxOk = checkOwnerSpendingConstraint(save, 'GSW', 210_000_000, 2026);
      expect(checkTaxOk.allowed).toBe(true);

      // An insane payroll ($260M) generating >$150M in luxury tax is vetoed
      const checkExcessiveTax = checkOwnerSpendingConstraint(save, 'GSW', 260_000_000, 2026);
      expect(checkExcessiveTax.allowed).toBe(false);
      expect(checkExcessiveTax.reason).toMatch(/Owner tax tolerance/);
    });
  });

  describe('Board Confidence & Owner Patience', () => {
    it('mitigates confidence loss for patient owners vs impatient owners', () => {
      ensureFranchiseOwners(save);

      save.db.insert(manager).values([
        {
          id: 'mgr-okc',
          name: 'Manager OKC',
          level: 1,
          xp: 0,
          unspentPoints: 0,
          reputation: 60,
          careerHistory: [],
        },
        {
          id: 'mgr-cha',
          name: 'Manager CHA',
          level: 1,
          xp: 0,
          unspentPoints: 0,
          reputation: 60,
          careerHistory: [],
        },
      ]).run();

      // Same bad performance for patient builder (OKC, patience 90) vs penny pincher (CHA, patience 40)
      const badPerf = {
        winPct: 0.30,
        expectedWinPct: 0.50,
        financialSurplus: 0,
        madePlayoffs: false,
      };

      const resOkc = evaluateBoardConfidence(save, 'OKC', 'mgr-okc', '2027-04-15', badPerf);
      const resCha = evaluateBoardConfidence(save, 'CHA', 'mgr-cha', '2027-04-15', badPerf);

      // OKC's high patience should result in a smaller drop than CHA's impatient owner
      expect(Math.abs(resOkc.delta)).toBeLessThan(Math.abs(resCha.delta));
    });
  });

  describe('Facility Management & Upkeep', () => {
    it('preserves legacy facility IDs, tiers and saved upkeep during initialization', () => {
      save.db.insert(facility).values({ id: 'legacy-practice', teamId: 'OKC', type: 'PRACTICE_FACILITY', tier: 5, annualUpkeep: 123, upgradeInProgress: false }).run();
      ensureFranchiseFacilities(save);
      const facilities = getFacilities(save, 'OKC').facilities;
      expect(facilities).toHaveLength(5);
      expect(facilities.find(f => f.type === 'PRACTICE_FACILITY')).toMatchObject({ id: 'legacy-practice', tier: 5, annualUpkeep: 123 });
    });
    it('initializes standard facilities and calculates annual upkeep', () => {
      ensureFranchiseFacilities(save);

      const { facilities, totalAnnualUpkeep } = getFacilities(save, 'OKC');
      expect(facilities.length).toBe(5);
      expect(totalAnnualUpkeep).toBeGreaterThan(20_000_000);
    });

    it('allows facility upgrade when funds and owner alignment are met', () => {
      ensureFranchiseOwners(save);
      ensureFranchiseFacilities(save);

      // OKC patient builder loves practice facility upgrades
      const upgradeRes = requestFacilityUpgrade(save, 'OKC', 'PRACTICE_FACILITY', '2027-06-01');
      expect(upgradeRes.approved).toBe(true);
      expect(upgradeRes.newTier).toBe(4);
      expect(upgradeRes.remainingCashReserves).toBeLessThan(100_000_000);
    });

    it('rejects facility upgrade if owner frugality/budget disapproves or funds are insufficient', () => {
      ensureFranchiseOwners(save);
      ensureFranchiseFacilities(save);

      // Charlotte penny pincher with limited funds refuses expensive arena upgrades
      const upgradeRes = requestFacilityUpgrade(save, 'CHA', 'ARENA', '2027-06-01');
      expect(upgradeRes.approved).toBe(false);
      expect(upgradeRes.reason).toMatch(/Insufficient cash reserves|declined the request/);
    });

    it('deducts annual upkeep from owner cash reserves at season rollover', () => {
      ensureFranchiseOwners(save);
      ensureFranchiseFacilities(save);

      const before = getOwner(save, 'GSW').cashReserves;
      const deducted = save.sqlite.transaction(() => deductAnnualFacilityUpkeep(save, 'GSW', 2026, '2027-10-05'))();
      const after = getOwner(save, 'GSW').cashReserves;

      expect(after).toBe(before - deducted);
      expect(save.sqlite.transaction(() => deductAnnualFacilityUpkeep(save, 'GSW', 2026, '2027-10-06'))()).toBe(deducted);
      expect(getOwner(save, 'GSW').cashReserves).toBe(after);
    });
  });

  describe('Staff Organization & Operating Budget', () => {
    it('initializes essential staff roles without cap-counting', () => {
      ensureFranchiseStaff(save);

      const { staffList, totalStaffPayroll } = getStaff(save, 'OKC');
      expect(staffList.length).toBe(6);
      expect(staffList.some((s) => s.role === 'HEAD_COACH')).toBe(true);
      expect(staffList.some((s) => s.role === 'PLAYER_DEV_COACH')).toBe(true);
      expect(totalStaffPayroll).toBeGreaterThan(10_000_000);
    });
  });
});
