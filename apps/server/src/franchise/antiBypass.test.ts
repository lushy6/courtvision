import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { eq } from 'drizzle-orm';
import {
  contract,
  capHold,
  contractYear,
  freeAgent,
  leagueFinancials,
  openSaveDb,
  owner,
  offerSheet,
  person,
  player,
  playerAttributes,
  playoffSeries,
  rosterSlot,
  saveMeta,
  season,
  team,
  type SaveHandle,
} from '@nba/schema';
import { ATTRIBUTE_KEYS } from '@nba/schema/enums';
import { financialsRowFor } from '../draft/testFixture.js';
import { createOffer, respondToOffers, validateOffer } from '../offseason/freeAgency.js';
import { commitTrade, inspect, validateTradeProposal } from '../transactions/tradeService.js';
import { offseasonSettings, writeOffseasonSettings } from '../offseason/store.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { offseasonContext } from '../offseason/options.js';
import type { OffseasonContext } from '../offseason/options.js';
import type { NextSeasonFinancials } from '../offseason/financials.js';
import type { FaOffer } from '../offseason/freeAgency.js';
import { deriveLeagueFinancials, type Trade } from '@nba/cba';
import { createSaveFromLeague } from '../save/newSave.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { cpuMinimumFill } from '../offseason/rosterTrim.js';
import { ensureAgencies } from '../agencies/service.js';

describe.each(['new', 'legacy'])('Owner Constraint Enforcement on %s saves', mode => {
  let save: SaveHandle;

  beforeEach(() => {
    save = openSaveDb(':memory:');

    save.db.insert(team).values([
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

    save.db.insert(saveMeta).values({
      id: 'save-test',
      name: 'bypass-test',
      saveSeed: 42,
      currentDate: '2026-12-15',
      dayIndex: 50,
      userTeamId: 'CHA',
      settings: {},
      engineVersion: 'test',
      schemaVersion: 4,
      createdAt: '2026-10-20',
    }).run();

    save.db.insert(season).values({ season: 2026, phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
    save.db.insert(leagueFinancials).values(financialsRowFor(2026, [])).run();
    if (mode === 'new') {
      const teams = save.db.select().from(team).all();
      save.close();
      const source = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
      save = createSaveFromLeague(':memory:', { ...source, teams, players: [], contracts: [], injuries: [], deadMoney: [], picks: undefined },
        { name: 'new-owner-boundary', saveSeed: 42, userTeamId: 'CHA', startDate: '2026-12-15' });
      save.db.update(leagueFinancials).set(financialsRowFor(2026, [])).run();
    }
  });

  afterEach(() => {
    save.close();
  });

  function setupPlayerWithContract(opts: {
    id: string;
    teamId: string;
    salary: number;
    season: number;
  }) {
    const { id, teamId, salary, season: s } = opts;
    save.db.insert(person).values({
      id,
      firstName: 'Player',
      lastName: id,
      nationality: ['USA'],
      kind: 'PLAYER',
    }).run();

    save.db.insert(player).values({
      personId: id,
      positions: ['SF'],
      yos: 6,
      noTradeClause: false,
      injuryStatus: 'HEALTHY',
    }).run();

    for (const k of ATTRIBUTE_KEYS) {
      save.db.insert(playerAttributes).values({
        playerId: id,
        attrKey: k,
        current: 78,
        potential: 78,
        lastDelta: 0,
        updatedAt: '2027-07-01',
        dataQuality: 'REAL',
      }).run();
    }

    save.db.insert(contract).values({
      id: `c-${id}`,
      playerId: id,
      teamId,
      type: 'STANDARD',
      mechanism: 'CAP_ROOM',
      startSeason: s,
      signedDate: '2027-07-01',
      tradeKickerWaived: false,
      isDesignated: false,
      conditionalMaxClause: false,
      poisonPillActive: false,
      over38Adjust: false,
      signedViaSignAndTrade: false,
      offerSheetArenasAveraging: false,
    }).run();

    save.db.insert(contractYear).values({
      id: `cy-${id}-${s}`,
      contractId: `c-${id}`,
      season: s,
      teamId,
      baseSalary: salary,
      capHit: salary,
      taxHit: salary,
      guaranteeType: 'FULL',
      guaranteeAmount: salary,
      optionType: 'NONE',
      likelyBonus: 0,
      unlikelyBonus: 0,
      isReimbursedMin: false,
    }).run();

    save.db.insert(rosterSlot).values({
      id: `slot-${id}`,
      teamId,
      playerId: id,
      slotType: 'STANDARD',
      since: '2027-07-01',
      twoWayActiveGames: 0,
      isInactive: false,
    }).run();
  }

  it.each([
    { count: 12, payroll: 150_000_000, salary: 5_000_000, hold: 60_000_000, mechanism: 'FULL_BIRD', post: 155_000_000 },
    { count: 11, payroll: 200_000_000, salary: 6_550_000, hold: 0, mechanism: 'FULL_BIRD', post: 206_550_000 },
    { count: 12, payroll: 206_550_000, salary: 0, hold: 0, mechanism: 'TWO_WAY_SLOT', post: 206_550_000 },
  ] as const)('uses canonical owner books for own hold, incomplete roster and two-way case $mechanism/$count/$hold', test => {
    for (let i = 0; i < test.count; i++) setupPlayerWithContract({ id: `book-${i}`, teamId: 'CHA', season: 2027, salary: i ? 1_000_000 : test.payroll - (test.count - 1) * 1_000_000 });
    setupPlayerWithContract({ id: 'own-fa', teamId: 'CHA', season: 2026, salary: 20_000_000 });
    save.db.update(contract).set({ terminatedDate: '2027-07-01' }).where(eq(contract.id, 'c-own-fa')).run();
    save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'own-fa')).run();
    if (test.mechanism === 'TWO_WAY_SLOT') save.db.update(player).set({ yos: 0 }).where(eq(player.personId, 'own-fa')).run();
    if (test.hold) save.db.insert(capHold).values({ id: 'own-hold', teamId: 'CHA', playerId: 'own-fa', season: 2027, kind: 'FULL_BIRD', amount: test.hold, renounced: false }).run();
    save.db.insert(freeAgent).values({ id: 'own-fa-row', playerId: 'own-fa', season: 2027, type: 'UFA', priorTeamId: 'CHA', birdLevel: 'FULL_BIRD', capHoldId: test.hold ? 'own-hold' : null }).run();
    const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    writeOffseasonSettings(save, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 0, priorCap: lf.cap, date: '2027-06-20', lf } } }));
    const ctx = { season: 2026, nextSeason: 2027, date: '2027-07-10', phase: 'FREE_AGENCY_OPEN', seasonComplete: true, userTeamId: 'CHA' } as OffseasonContext;
    const offer: FaOffer = { id: 'own-offer', playerId: 'own-fa', teamId: 'CHA', season: 2027, mechanism: test.mechanism,
      salaries: [test.salary || lf.twoWaySalary], raisePct: 0, status: 'PENDING', createdDate: '2027-07-09', decidedDate: null, explanation: null, contractId: null };
    const before = save.sqlite.serialize();
    const result = validateOffer(save, ctx, { lf, source: 'PROJECTED', projection: null }, offer, ctx.date);
    expect(result.postSalary).toBe(test.post);
    expect(result.violations).toEqual([]);
    expect(save.sqlite.serialize()).toEqual(before);
    if (test.hold) {
      // Neither another player's hold nor a binding sheet reservation is replaced by this signing.
      save.db.insert(capHold).values({ id: 'other-hold', teamId: 'CHA', playerId: 'book-0', season: 2027, kind: 'FULL_BIRD', amount: 60_000_000, renounced: false }).run();
      expect(validateOffer(save, ctx, { lf, source: 'PROJECTED', projection: null }, offer, ctx.date).violations).toContainEqual(expect.objectContaining({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED' }));
      save.db.delete(capHold).where(eq(capHold.id, 'other-hold')).run();
      save.db.insert(offerSheet).values({ id: 'binding-sheet', playerId: 'book-0', offeringTeamId: 'CHA', priorTeamId: 'BOS', signedDate: '2027-07-09', matchDeadline: '2027-07-11', arenasProvision: false, status: 'PENDING',
        terms: { type: 'OFFER_SHEET', mechanism: 'CAP_ROOM', years: [{ season: 2027, baseSalary: 60_000_000, guaranteeAmount: 60_000_000, optionType: 'NONE' }] } }).run();
      expect(validateOffer(save, ctx, { lf, source: 'PROJECTED', projection: null }, offer, ctx.date).violations).toContainEqual(expect.objectContaining({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED' }));
    }
  });

  it('voids retired and missing profiles before pricing, advances the calendar and continues healthy responses after reopen', () => {
    save.db.update(leagueFinancials).set({ cap: 164_961_000, isProjection: false }).where(eq(leagueFinancials.season, 2026)).run();
    for (const id of ['a-retired', 'z-healthy']) {
      setupPlayerWithContract({ id, teamId: 'CHA', salary: 20_000_000, season: 2026 });
      save.db.update(contract).set({ terminatedDate: '2027-07-01' }).where(eq(contract.id, `c-${id}`)).run();
      save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, id)).run();
      save.db.insert(freeAgent).values({ id: `fa-${id}`, playerId: id, season: 2027, type: 'UFA', priorTeamId: 'CHA', birdLevel: 'FULL_BIRD' }).run();
    }
    save.db.update(player).set({ retiredSeason: 2026 }).where(eq(player.personId, 'a-retired')).run();
    save.db.update(person).set({ kind: 'RETIRED' }).where(eq(person.id, 'a-retired')).run();
    save.db.update(saveMeta).set({ currentDate: '2027-07-09' }).run();
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'BOS', lowSeedTeamId: 'CHA', highSeed: 1, lowSeed: 2,
      highWins: 4, lowWins: 0, bestOf: 7, format: '2-2-1-1-1', gameIds: [], winnerTeamId: 'BOS' }).run();
    const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    const offers: Record<string, FaOffer> = Object.fromEntries(['a-retired', 'missing-profile', 'z-healthy'].map(playerId => [playerId, {
      id: playerId, season: 2027, playerId, teamId: 'CHA', mechanism: playerId === 'z-healthy' ? 'FULL_BIRD' : 'MINIMUM', salaries: [playerId === 'z-healthy' ? 30_000_000 : lf.minSalaryByYOS[6]!], raisePct: 0, status: 'PENDING', createdDate: '2027-07-08', decidedDate: null, explanation: null, contractId: null,
    }]));
    writeOffseasonSettings(save, o => ({ ...o, offers, financials: { 2027: { version: 1, season: 2027, growth: 0, priorCap: lf.cap, date: '2027-06-20', lf } } }));
    const history = (s: SaveHandle) => ({ player: s.db.select().from(player).where(eq(player.personId, 'a-retired')).get(), person: s.db.select().from(person).where(eq(person.id, 'a-retired')).get(),
      contract: s.db.select().from(contract).where(eq(contract.id, 'c-a-retired')).get(), years: s.db.select().from(contractYear).where(eq(contractYear.contractId, 'c-a-retired')).all() });
    // Real saves represent every player; the daily agency scan would otherwise backfill these fixture rows mid-test.
    ensureAgencies(save);
    const before = history(save);
    const dir = mkdtempSync(join(tmpdir(), 'stale-offers-')); const path = join(dir, 'save.sqlite');
    save.sqlite.prepare('VACUUM INTO ?').run(path); const reopened = openSaveDb(path);
    try {
      for (const s of [save, reopened]) {
        expect(advanceOffseason(s, (_s, year) => ({ year, complete: true, unresolvedPickIds: [] }), 'day').daysAdvanced).toBe(1);
        const after = offseasonSettings(s).offers!;
        expect(after['a-retired']).toMatchObject({ status: 'VOID', explanation: expect.stringMatching(/retired/i) });
        expect(after['missing-profile']).toMatchObject({ status: 'VOID', explanation: expect.stringMatching(/unavailable/i) });
        expect(after['z-healthy']?.status).toBe('ACCEPTED');
        expect(history(s)).toEqual(before);
        expect(s.db.select().from(contract).where(eq(contract.playerId, 'a-retired')).all()).toHaveLength(1);
        const state = s.sqlite.serialize();
        expect(respondToOffers(s, offseasonContext(s), { lf, source: 'PROJECTED', projection: null }, '2027-07-11', { shareFor: () => 0 })).toEqual([]);
        expect(s.sqlite.serialize()).toEqual(state);
      }
      expect(offseasonSettings(reopened).offers).toEqual(offseasonSettings(save).offers);
    } finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks free agency signings that violate owner spending authority', () => {
    // Charlotte has a PENNY_PINCHER owner with BELOW_TAX spending authority ($206.55M at $170M cap)
    // Setup existing payroll at $200M
    setupPlayerWithContract({ id: 'CHA_VET', teamId: 'CHA', salary: 200_000_000, season: 2026 });

    // Target FA
    save.db.insert(person).values({ id: 'FA_TARGET', firstName: 'Target', lastName: 'FA', nationality: ['USA'], kind: 'PLAYER' }).run();
    save.db.insert(player).values({ personId: 'FA_TARGET', positions: ['PF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    for (const k of ATTRIBUTE_KEYS) {
      save.db.insert(playerAttributes).values({ playerId: 'FA_TARGET', attrKey: k, current: 80, potential: 80, lastDelta: 0, updatedAt: '2026-12-15', dataQuality: 'REAL' }).run();
    }

    save.db.insert(freeAgent).values({
      id: 'fa-target-2026',
      playerId: 'FA_TARGET',
      season: 2026,
      type: 'UFA',
      priorTeamId: null,
      birdLevel: 'NONE',
      signedContractId: null,
    }).run();

    save.db.insert(freeAgent).values({
      id: 'fa-target-2027',
      playerId: 'FA_TARGET',
      season: 2027,
      type: 'UFA',
      priorTeamId: null,
      birdLevel: 'NONE',
      signedContractId: null,
    }).run();

    const nsf: NextSeasonFinancials = {
      lf: deriveLeagueFinancials(2026, 170_000_000),
      source: 'LEAGUE',
      projection: null,
    };

    const ctx = {
      season: 2026,
      nextSeason: 2026,
      date: '2026-12-15',
      phase: 'FREE_AGENCY_OPEN',
      seasonComplete: false,
      userTeamId: 'CHA',
    } as unknown as OffseasonContext;

    // An offer of $10M pushes team payroll to $210M (> tax $206.55M)
    const offer: FaOffer = {
      id: 'offer-fa-target',
      season: 2026,
      playerId: 'FA_TARGET',
      teamId: 'CHA',
      mechanism: 'NT_MLE',
      salaries: [10_000_000],
      raisePct: 0,
      status: 'PENDING',
      createdDate: '2026-12-15',
      decidedDate: null,
      explanation: null,
      contractId: null,
    };

    const validation = validateOffer(save, ctx, nsf, offer, '2026-12-15');
    expect(validation.legal).toBe(false);
    expect(validation.violations.some((v) => v.code === 'OWNER_SPENDING_LIMIT_EXCEEDED')).toBe(true);
    expect(validation.violations.find((v) => v.code === 'OWNER_SPENDING_LIMIT_EXCEEDED')?.detail).toMatch(/forbids team payroll from exceeding/);
    expect(save.db.select().from(owner).all()).toHaveLength(mode === 'new' ? 2 : 0);

    // The actual user command must apply the same policy on a legacy save with no owners.
    save.db.update(saveMeta).set({ currentDate: '2027-07-10' }).run();
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).run();
    save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'BOS', lowSeedTeamId: 'CHA', highSeed: 1, lowSeed: 2,
      highWins: 4, lowWins: 0, bestOf: 7, format: '2-2-1-1-1', gameIds: [], winnerTeamId: 'BOS' }).run();
    const y = save.db.select().from(contractYear).get()!;
    save.db.insert(contractYear).values({ ...y, id: 'cha-payroll-2027', season: 2027 }).run();
    writeOffseasonSettings(save, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 0, priorCap: 170_000_000, date: '2027-06-20', lf: deriveLeagueFinancials(2027, 170_000_000, { isProjection: true }) } } }));
    const before = save.sqlite.serialize();
    expect(() => createOffer(save, { playerId: 'FA_TARGET', mechanism: 'NT_MLE', years: 1, firstYearSalary: 10_000_000, raisePct: 0 })).toThrow(/Owner policy/);
    expect(save.sqlite.serialize()).toEqual(before);
    const fill = save.sqlite.transaction(() => cpuMinimumFill(save, { ...ctx, userTeamId: 'BOS', nextSeason: 2027, date: '2027-10-04' }))();
    // Ruling 2026-11-14 (a): the forced floor fill (and only it) is exempt from the owner limit.
    expect(fill.fills.filter(f => f.teamId === 'CHA').length).toBeGreaterThan(0);
    expect(fill.shortAfterFill.find(t => t.teamId === 'CHA')).toBeUndefined();
  });

  it('blocks trades that violate owner spending authority', () => {
    // Charlotte ($205M existing payroll) attempts to trade for a player making $12M while sending out a $10M player
    setupPlayerWithContract({ id: 'CHA_BASE', teamId: 'CHA', salary: 195_000_000, season: 2026 });
    setupPlayerWithContract({ id: 'CHA_SEND', teamId: 'CHA', salary: 10_000_000, season: 2026 });
    setupPlayerWithContract({ id: 'BOS_STAR', teamId: 'BOS', salary: 12_000_000, season: 2026 });

    const proposal: Trade = {
      teams: ['CHA', 'BOS'],
      assets: [
        { kind: 'PLAYER', playerId: 'CHA_SEND', from: 'CHA', to: 'BOS' },
        { kind: 'PLAYER', playerId: 'BOS_STAR', from: 'BOS', to: 'CHA' },
      ],
      consents: [],
    };

    const inspection = inspect(save, proposal);
    expect(inspection.preview.committable).toBe(false);
    expect(inspection.preview.blockers.some((b) => b.code === 'OWNER_SPENDING_LIMIT_EXCEEDED')).toBe(true);
    expect(inspection.preview.blockers.find((b) => b.code === 'OWNER_SPENDING_LIMIT_EXCEEDED')?.detail).toMatch(/forbids team payroll from exceeding/);
    const before = save.sqlite.serialize();
    const preview = validateTradeProposal(save, proposal);
    expect(() => commitTrade(save, { idempotencyKey: 'owner-guard', expectedVersion: preview.version, proposal })).toThrow(/Owner policy/);
    expect(save.sqlite.serialize()).toEqual(before);
    expect(save.db.select().from(owner).all()).toHaveLength(mode === 'new' ? 2 : 0);
  });
});
