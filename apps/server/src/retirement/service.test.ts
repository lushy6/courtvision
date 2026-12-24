import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSaveDb, type SaveHandle } from '@nba/schema';
import { evaluateRetirements } from './service.js';
import {
  contract,
  contractYear,
  inboxMessage,
  person,
  player,
  playerAttributes,
  rosterSlot,
  saveMeta,
  team,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';

describe('Retirement Service Integration', () => {
  let save: SaveHandle;

  beforeEach(() => {
    save = openSaveDb(':memory:');
    save.db.insert(saveMeta).values({
      id: 'save-test',
      name: 'retirement-test',
      saveSeed: 42,
      currentDate: '2027-10-04',
      dayIndex: 350,
      userTeamId: null,
      settings: {},
      engineVersion: 'test',
      schemaVersion: 4,
      createdAt: '2026-10-01',
    }).run();
  });

  afterEach(() => {
    save.close();
  });

  function setupPlayer(opts: {
    id: string;
    teamId: string | null;
    age: number;
    ovr: number;
    yos: number;
    hasFutureContract: boolean;
  }) {
    const { id, teamId, age, ovr, yos, hasFutureContract } = opts;
    const birthYear = 2027 - age;
    const birthDate = `${birthYear}-01-15`;

    save.db.insert(person).values({
      id,
      firstName: 'First',
      lastName: `Player_${id}`,
      birthDate,
      nationality: ['USA'],
      kind: 'PLAYER',
    }).run();

    save.db.insert(player).values({
      personId: id,
      positions: ['PG'],
      yos,
      noTradeClause: false,
      injuryStatus: 'HEALTHY',
    }).run();

    for (const k of ATTRIBUTE_KEYS) {
      save.db.insert(playerAttributes).values({
        playerId: id,
        attrKey: k,
        current: ovr,
        potential: ovr,
        lastDelta: 0,
        updatedAt: '2027-10-01',
        dataQuality: 'REAL',
      }).run();
    }

    if (teamId) {
      save.db.insert(rosterSlot).values({
        id: `slot-${id}`,
        teamId,
        playerId: id,
        slotType: 'STANDARD',
        since: '2026-10-01',
        twoWayActiveGames: 0,
        isInactive: false,
      }).run();
    }

    if (hasFutureContract && teamId) {
      save.db.insert(contract).values({
        id: `c-${id}`,
        playerId: id,
        teamId,
        type: 'STANDARD',
        mechanism: 'MINIMUM',
        startSeason: 2026,
        signedDate: '2026-07-01',
        tradeKickerWaived: false,
        isDesignated: false,
        conditionalMaxClause: false,
        poisonPillActive: false,
        over38Adjust: false,
        signedViaSignAndTrade: false,
        offerSheetArenasAveraging: false,
      }).run();

      save.db.insert(contractYear).values({
        id: `cy-${id}-2027`,
        contractId: `c-${id}`,
        season: 2027,
        teamId,
        baseSalary: 5_000_000,
        capHit: 5_000_000,
        taxHit: 5_000_000,
        guaranteeType: 'FULL',
        guaranteeAmount: 5_000_000,
        optionType: 'NONE',
        likelyBonus: 0,
        unlikelyBonus: 0,
        isReimbursedMin: false,
      }).run();
    }
  }

  it('retires old unsigned players and frees their state', () => {
    save.db.insert(team).values({
      id: 'LAL',
      abbrev: 'LAL',
      city: 'Los Angeles',
      name: 'Stars',
      conference: 'WEST',
      division: 'PACIFIC',
      baeUsedSeasons: [],
      designatedPlayerSlotsUsed: 0,
    }).run();

    // Ancient player without contract
    setupPlayer({
      id: 'P_ANCIENT',
      teamId: null,
      age: 42,
      ovr: 72,
      yos: 20,
      hasFutureContract: false,
    });

    // Young star under contract
    setupPlayer({
      id: 'P_YOUNG_STAR',
      teamId: 'LAL',
      age: 25,
      ovr: 88,
      yos: 4,
      hasFutureContract: true,
    });

    const res = evaluateRetirements(save, 2026, '2027-10-04', 42);
    expect(res.evaluatedCount).toBe(2);
    expect(res.retiredCount).toBe(1);
    expect(res.retirements[0]!.playerId).toBe('P_ANCIENT');

    // Check player record
    const retiredP = save.db.select().from(player).where(eq(player.personId, 'P_ANCIENT')).get()!;
    expect(retiredP.retiredSeason).toBe(2026);

    const retiredPerson = save.db.select().from(person).where(eq(person.id, 'P_ANCIENT')).get()!;
    expect(retiredPerson.kind).toBe('RETIRED');

    // Young star unaffected
    const activeP = save.db.select().from(player).where(eq(player.personId, 'P_YOUNG_STAR')).get()!;
    expect(activeP.retiredSeason).toBeNull();
  });

  it('terminates future contracts and clears roster slots when a veteran under contract retires', () => {
    save.db.insert(team).values({
      id: 'MIA',
      abbrev: 'MIA',
      city: 'Miami',
      name: 'Heat',
      conference: 'EAST',
      division: 'SOUTHEAST',
      baeUsedSeasons: [],
      designatedPlayerSlotsUsed: 0,
    }).run();

    // 43-year-old somehow under contract
    setupPlayer({
      id: 'P_ANCIENT_CONTRACT',
      teamId: 'MIA',
      age: 43,
      ovr: 68,
      yos: 21,
      hasFutureContract: true,
    });

    const res = evaluateRetirements(save, 2026, '2027-10-04', 42);
    expect(res.retiredCount).toBe(1);

    // Slot is removed
    const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'P_ANCIENT_CONTRACT')).get();
    expect(slot).toBeUndefined();

    // Contract terminated
    const c = save.db.select().from(contract).where(eq(contract.playerId, 'P_ANCIENT_CONTRACT')).get()!;
    expect(c.terminatedDate).toBe('2027-10-04');
  });

  it('is idempotent on repeated runs in the same season', () => {
    setupPlayer({
      id: 'P_REPEAT',
      teamId: null,
      age: 43,
      ovr: 70,
      yos: 19,
      hasFutureContract: false,
    });

    const run1 = evaluateRetirements(save, 2026, '2027-10-04', 42);
    expect(run1.retiredCount).toBe(1);

    const run2 = evaluateRetirements(save, 2026, '2027-10-04', 42);
    expect(run2.evaluatedCount).toBe(0);
    expect(run2.retiredCount).toBe(0);
  });
});
