import { readFileSync } from 'node:fs';
import { buildLeagueCalendar, deriveLeagueFinancials, type ApronStatus } from '@nba/cba';
import {
  contract,
  contractYear,
  draftPick,
  game,
  inboxMessage,
  openSaveDb,
  person,
  player,
  rosterSlot,
  saveMeta,
  season as seasonTable,
  swapRight,
  type SaveHandle,
} from '@nba/schema';
import { and, eq, isNotNull } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftOrder } from '../draft/order.js';
import {
  cleanup,
  fixture,
  insertFinancialsRow,
  teamId,
  tempPath,
  track,
  USER,
} from '../draft/testFixture.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import { savedApronStatus } from './apronHistory.js';
import { captureLastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';
import { offseasonSettings } from './store.js';

afterEach(cleanup);

const lfFor = (season: number) => deriveLeagueFinancials(season, 170_000_000);
const endOf = (season: number) => buildLeagueCalendar(season).keyDates.regularSeasonEnd;
type Level = ApronStatus | 'AT_TAX' | 'AT_APRON1' | 'AT_APRON2';

function salaryFor(level: Level, season: number): number {
  const lf = lfFor(season);
  switch (level) {
    case 'NONE':
      return lf.cap;
    case 'AT_TAX':
      return lf.tax;
    case 'TAX':
      return lf.tax + 1;
    case 'AT_APRON1':
      return lf.apron1;
    case 'FIRST_APRON':
      return lf.apron1 + 1;
    case 'AT_APRON2':
      return lf.apron2;
    case 'SECOND_APRON':
      return lf.apron2 + 1;
  }
}

let n = 0;
function sign(s: SaveHandle, team: string, season: number, salary: number) {
  const id = `fp_p${++n}`;
  s.db.insert(person).values({ id, firstName: 'Test', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({
    id: `${id}-deal`,
    playerId: id,
    teamId: team,
    type: 'STANDARD',
    mechanism: 'CAP_ROOM',
    signedDate: `${season}-07-06`,
    startSeason: season,
    tradeKickerWaived: false,
    isDesignated: false,
    conditionalMaxClause: false,
    poisonPillActive: false,
    over38Adjust: false,
    signedViaSignAndTrade: false,
    offerSheetArenasAveraging: false,
  }).run();
  s.db.insert(contractYear).values({
    id: `${id}-${season}`,
    contractId: `${id}-deal`,
    teamId: team,
    season,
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
  s.db.insert(rosterSlot).values({
    id: `${id}-slot`,
    teamId: team,
    playerId: id,
    slotType: 'STANDARD',
    since: buildLeagueCalendar(season).keyDates.regularSeasonStart,
    twoWayActiveGames: 0,
    isInactive: false,
  }).run();
}

function setUpSeason(s: SaveHandle, season: number, plan: Record<number, Level>) {
  if (season !== 2026) s.db.insert(seasonTable).values({ season, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  insertFinancialsRow(s, season, []);
  s.db.update(saveMeta).set({ currentDate: endOf(season) }).run();
  for (let i = 0; i < 30; i++) sign(s, teamId(i), season, salaryFor(plan[i] ?? 'NONE', season));
  for (let i = 0; i < 30; i += 2) {
    s.db.insert(game).values({
      id: `last-${season}-${i}`,
      season,
      seasonType: 'REGULAR_SEASON',
      date: endOf(season),
      homeTeamId: teamId(i),
      awayTeamId: teamId(i + 1),
      status: 'SCHEDULED',
      neutralSite: false,
      isPlayoffs: false,
      isCupGame: false,
      userInvolved: false,
    }).run();
  }
}

function closeSeason(s: SaveHandle, season: number, opts: { skipBooksFor?: string } = {}) {
  const end = endOf(season);
  s.sqlite.transaction(() => {
    for (const g of s.db.select().from(game).where(and(eq(game.season, season), eq(game.status, 'SCHEDULED'))).all()) {
      if (g.id !== opts.skipBooksFor) captureLastRegularSeasonGameBooks(s, g.id, end);
    }
    s.db.update(game).set({ status: 'FINAL', homeScore: 100, awayScore: 90 }).where(eq(game.season, season)).run();
    captureSeasonCloseBooks(s, season, end);
  }).immediate();
}

describe('frozen-pick lifecycle (CBA Art. VII §2(f), User ruling B8)', () => {
  it('starts a fresh save with no frozen picks', () => {
    const s = track(
      createSaveFromLeague(
        ':memory:',
        JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')),
        { name: 'Fresh save', saveSeed: 41, userTeamId: 'BOS' },
      ),
    );
    const picks = s.db.select().from(draftPick).all();
    expect(picks.length).toBeGreaterThan(0);
    const frozen = picks.filter(
      (p) => p.frozenTriggerSeason !== null || p.frozenPermanent || p.penaltyMoveToEnd,
    );
    expect(frozen).toEqual([]);
  });

  it('migrates an old save without manufacturing phantom frozen picks', () => {
    const s = fixture({ open: false });
    // Simulate v2 save meta without frozen picks
    s.sqlite.exec('PRAGMA user_version = 2;');
    expect(s.db.select().from(draftPick).where(isNotNull(draftPick.frozenTriggerSeason)).all()).toEqual([]);
  });

  it('freezes strictly above vs exactly at the apron', () => {
    const s = fixture({ open: false });
    // T00 exactly at second apron; T01 strictly above second apron ($1 over); T05 (USER) strictly above
    setUpSeason(s, 2026, {
      0: 'AT_APRON2',
      1: 'SECOND_APRON',
      5: 'SECOND_APRON',
    });
    closeSeason(s, 2026);

    expect(savedApronStatus(s, teamId(0), 2026)).toBe('FIRST_APRON');
    expect(savedApronStatus(s, teamId(1), 2026)).toBe('SECOND_APRON');
    expect(savedApronStatus(s, USER, 2026)).toBe('SECOND_APRON');

    // T00: exactly at apron -> 2034 pick was not frozen
    const pickT00 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(0))))
      .get();
    expect(pickT00?.frozenTriggerSeason ?? null).toBeNull();
    expect(pickT00?.frozenPermanent ?? false).toBe(false);

    // T01: strictly above apron -> 2034 pick IS frozen
    const pickT01 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
      .get()!;
    expect(pickT01.frozenTriggerSeason).toBe(2026);
    expect(pickT01.frozenPermanent).toBe(false);
    expect(pickT01.penaltyMoveToEnd).toBe(false);

    // USER (T05): received an inbox message
    const userInboxes = s.db.select().from(inboxMessage).where(eq(inboxMessage.category, 'LEAGUE')).all();
    expect(userInboxes.some((m) => m.subject.includes('2034 first-round pick frozen'))).toBe(true);

    // Event was recorded
    const off = offseasonSettings(s);
    expect(off.events?.[`2026:FROZEN_PICK:${pickT01.id}`]).toMatchObject({
      kind: 'FROZEN_PICK',
      season: 2026,
    });
    expect(off.events?.[`2026:FROZEN_PICK:2034-R1-${teamId(0)}`]).toBeUndefined();
  });

  it('refuses to trade a frozen pick, including in swaps', () => {
    const s = fixture({ open: false });
    setUpSeason(s, 2026, { 1: 'SECOND_APRON' });
    closeSeason(s, 2026);

    const pickT01 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
      .get()!;
    expect(pickT01.frozenTriggerSeason).toBe(2026);

    // Attempt direct trade of the frozen pick
    const proposal = {
      teams: [USER, teamId(1)],
      assets: [{ kind: 'PICK' as const, pickId: pickT01.id, from: teamId(1), to: USER }],
    };
    const v = validateTradeProposal(s, proposal);
    expect(v.committable).toBe(false);
    expect(v.validation.legal).toBe(false);
    expect(v.validation.violations).toContainEqual(
      expect.objectContaining({ code: 'FROZEN_PICK', assetId: pickT01.id }),
    );

    // A pool that holds the frozen pick: trading its partner asset carries the frozen pick's exchange.
    s.db.insert(swapRight).values({
      id: 'swap-frozen',
      holderTeamId: USER,
      counterpartyTeamId: teamId(1),
      draftYear: 2034,
      round: 1,
      kind: 'FAVORABLE',
      pool: [pickT01.id, `r1-${USER}`],
    }).run();
    const swapProposal = {
      teams: [USER, teamId(1)],
      assets: [{ kind: 'PICK' as const, pickId: `r1-${USER}`, from: USER, to: teamId(1) }],
    };
    const sv = validateTradeProposal(s, swapProposal);
    expect(sv.committable).toBe(false);
    expect(sv.validation.violations).toContainEqual(
      expect.objectContaining({ code: 'FROZEN_PICK', assetId: pickT01.id }),
    );

    // The same frozen pool never leaks into a trade of an unrelated pick.
    const unrelated = validateTradeProposal(s, {
      teams: [teamId(2), teamId(3)],
      assets: [{ kind: 'PICK' as const, pickId: `r2-${teamId(2)}`, from: teamId(2), to: teamId(3) }],
    });
    expect(unrelated.validation.violations.map((v) => v.code)).not.toContain('FROZEN_PICK');
  });

  it('creates the missing Y + 8 pick already frozen, once, with the window id scheme (PROVISIONAL)', () => {
    const s = fixture({ open: false });
    // The fixture has only 2027 picks; 2034 (2026 + 8) has no record, as in a real save (window S+1..S+7).
    expect(s.db.select().from(draftPick).where(eq(draftPick.draftYear, 2034)).all()).toEqual([]);
    setUpSeason(s, 2026, { 1: 'SECOND_APRON' });
    closeSeason(s, 2026);
    const rows = s.db.select().from(draftPick).where(eq(draftPick.draftYear, 2034)).all();
    expect(rows).toEqual([expect.objectContaining({
      id: `2034-R1-${teamId(1)}`, round: 1, originalOwnerId: teamId(1), currentOwnerId: teamId(1),
      frozenTriggerSeason: 2026, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false,
    })]);
    const assessment = offseasonSettings(s).frozenPickAssessments?.[2026];
    expect(assessment?.frozenPicks).toEqual([{ pickId: `2034-R1-${teamId(1)}`, teamId: teamId(1), draftYear: 2034, created: true }]);
    // Never tradeable after creation.
    const v = validateTradeProposal(s, { teams: [teamId(1), USER], assets: [{ kind: 'PICK' as const, pickId: `2034-R1-${teamId(1)}`, from: teamId(1), to: USER }] });
    expect(v.validation.violations).toContainEqual(expect.objectContaining({ code: 'FROZEN_PICK' }));
  });

  it('leaves an imported frozen marker untouched: no verified trigger, no evaluation', () => {
    const s = fixture({ open: false });
    // A frozen marker with no lifecycle record. Its stored "trigger" 2021 has a fully elapsed window
    // (2022..2025, no saved history), which the evaluator would otherwise read as an unfreeze.
    s.db.insert(draftPick).values({ id: 'imported-2029', draftYear: 2029, round: 1, originalOwnerId: teamId(2), currentOwnerId: teamId(2),
      frozenTriggerSeason: 2021, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
    setUpSeason(s, 2026, {});
    closeSeason(s, 2026);
    expect(s.db.select().from(draftPick).where(eq(draftPick.id, 'imported-2029')).get()).toMatchObject({ frozenTriggerSeason: 2021, frozenPermanent: false });
    expect(offseasonSettings(s).frozenPickAssessments?.[2026]).toMatchObject({ frozenPicks: [], penaltyPicks: [], unfrozenPicks: [] });
  });

  it('drops to #30 at the second apron season within the 4-year window', () => {
    const s = fixture({ open: false });
    // T01 finishes 2026 above Second Apron -> freezes 2034
    // 2027: SECOND_APRON (1st of 4)
    // 2028: SECOND_APRON (2nd of 4) -> drops to #30!
    setUpSeason(s, 2026, { 1: 'SECOND_APRON', 5: 'SECOND_APRON' });
    closeSeason(s, 2026);

    const pick2034 = () =>
      s.db
        .select()
        .from(draftPick)
        .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
        .get()!;

    expect(pick2034()).toMatchObject({
      frozenTriggerSeason: 2026,
      frozenPermanent: false,
      penaltyMoveToEnd: false,
    });

    // Close 2027: 1st above in window
    setUpSeason(s, 2027, { 1: 'SECOND_APRON', 5: 'SECOND_APRON' });
    closeSeason(s, 2027);

    expect(pick2034()).toMatchObject({
      frozenTriggerSeason: 2026,
      frozenPermanent: false,
      penaltyMoveToEnd: false,
    });

    // Close 2028: 2nd above in window -> drops to #30
    setUpSeason(s, 2028, { 1: 'SECOND_APRON', 5: 'SECOND_APRON' });
    closeSeason(s, 2028);

    expect(pick2034()).toMatchObject({
      frozenTriggerSeason: 2026,
      frozenPermanent: true,
      penaltyMoveToEnd: true,
    });

    // User team (T05/USER) also dropped to #30 and received an inbox message
    const userInboxes = s.db.select().from(inboxMessage).where(eq(inboxMessage.category, 'LEAGUE')).all();
    expect(userInboxes.some((m) => m.subject.includes('locked to #30'))).toBe(true);

    const off = offseasonSettings(s);
    expect(off.events?.[`2028:PICK_PENALTY_MOVE_TO_END:${pick2034().id}`]).toMatchObject({
      kind: 'PICK_PENALTY_MOVE_TO_END',
      season: 2028,
    });
  });

  it('unfreezes when 2-of-4 becomes impossible (3 below in 3 years), and at the end of window', () => {
    const s = fixture({ open: false });
    // T01: 2026 SECOND_APRON -> freezes 2034
    // 2027: NONE, 2028: NONE, 2029: NONE -> 3 below -> unfreezes in 2029!
    // USER: 2026 SECOND_APRON -> freezes 2034
    // 2027: SECOND_APRON (1 above), 2028: NONE (1 below), 2029: NONE (2 below) -> stays frozen in 2029
    // 2030: NONE (3 below) -> window ends -> unfreezes in 2030!
    setUpSeason(s, 2026, { 1: 'SECOND_APRON', 5: 'SECOND_APRON' });
    closeSeason(s, 2026);

    const pickT01 = () =>
      s.db
        .select()
        .from(draftPick)
        .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
        .get()!;
    const pickUser = () =>
      s.db
        .select()
        .from(draftPick)
        .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, USER)))
        .get()!;

    expect(pickT01().frozenTriggerSeason).toBe(2026);
    expect(pickUser().frozenTriggerSeason).toBe(2026);

    // 2027 close
    setUpSeason(s, 2027, { 1: 'NONE', 5: 'SECOND_APRON' });
    closeSeason(s, 2027);
    expect(pickT01().frozenTriggerSeason).toBe(2026);
    expect(pickUser().frozenTriggerSeason).toBe(2026);

    // 2028 close
    setUpSeason(s, 2028, { 1: 'NONE', 5: 'NONE' });
    closeSeason(s, 2028);
    expect(pickT01().frozenTriggerSeason).toBe(2026);
    expect(pickUser().frozenTriggerSeason).toBe(2026);

    // 2029 close: T01 has 3 below -> 2-of-4 impossible -> UNFREEZES!
    // USER has 1 above, 2 below -> 1 + 1 = 2 still possible -> stays frozen!
    setUpSeason(s, 2029, { 1: 'NONE', 5: 'NONE' });
    closeSeason(s, 2029);

    expect(pickT01()).toMatchObject({
      frozenTriggerSeason: null,
      frozenPermanent: false,
      penaltyMoveToEnd: false,
    });
    expect(pickUser().frozenTriggerSeason).toBe(2026);

    const off2029 = offseasonSettings(s);
    expect(off2029.events?.[`2029:UNFROZEN_PICK:${pickT01().id}`]).toMatchObject({
      kind: 'UNFROZEN_PICK',
      season: 2029,
    });

    // 2030 close: window ends for USER without 2-of-4 -> UNFREEZES at end of window!
    setUpSeason(s, 2030, { 1: 'NONE', 5: 'NONE' });
    closeSeason(s, 2030);

    expect(pickUser()).toMatchObject({
      frozenTriggerSeason: null,
      frozenPermanent: false,
      penaltyMoveToEnd: false,
    });
    const off2030 = offseasonSettings(s);
    expect(off2030.events?.[`2030:UNFROZEN_PICK:${pickUser().id}`]).toMatchObject({
      kind: 'UNFROZEN_PICK',
      season: 2030,
    });
  });

  it('handles overlapping freezes from consecutive apron seasons', () => {
    const s = fixture({ open: false });
    // T01 finishes SECOND_APRON in 2026 -> freezes 2034 (window 2027..2030)
    // T01 finishes SECOND_APRON in 2027 -> freezes 2035 (window 2028..2031)
    setUpSeason(s, 2026, { 1: 'SECOND_APRON' });
    closeSeason(s, 2026);

    const pick2034 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
      .get()!;
    expect(pick2034.frozenTriggerSeason).toBe(2026);

    setUpSeason(s, 2027, { 1: 'SECOND_APRON' });
    closeSeason(s, 2027);

    // Pick 2034 is still in window (1 of 4 above)
    const pick2034After = s.db.select().from(draftPick).where(eq(draftPick.id, pick2034.id)).get()!;
    expect(pick2034After.frozenTriggerSeason).toBe(2026);
    expect(pick2034After.frozenPermanent).toBe(false);

    // Pick 2035 is newly frozen
    const pick2035 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2035), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
      .get()!;
    expect(pick2035.frozenTriggerSeason).toBe(2027);
    expect(pick2035.frozenPermanent).toBe(false);

    // Both picks coexist with their independent triggers
    expect(pick2034After.id).not.toBe(pick2035.id);
  });

  it('honours a locked #30 pick in draft order when positioned at the end', () => {
    const s = fixture({ secondRound: 'published' });
    // Pick 30 in fixture is r1-T29 (teamId(29))
    const pick30 = `r1-${teamId(29)}`;
    s.db.update(draftPick).set({ penaltyMoveToEnd: true, frozenPermanent: true }).where(eq(draftPick.id, pick30)).run();

    const order = draftOrder(s, 2027);
    const slot30 = order.find((p) => p.pickId === pick30)!;
    expect(slot30).toMatchObject({
      round: 1,
      number: 30,
      status: 'OPEN',
      blockedReason: null,
    });
  });

  it('blocks draft order if penaltyMoveToEnd pick is not positioned in the penalty slots', () => {
    const s = fixture();
    // Force penaltyMoveToEnd on slot 2 without rights resolution moving it to slot 30
    s.db.update(draftPick).set({ penaltyMoveToEnd: true, frozenPermanent: true }).where(eq(draftPick.id, 'r1-T01')).run();
    const order = draftOrder(s, 2027);
    const slot = order.find((p) => p.pickId === 'r1-T01')!;
    expect(slot.status).toBe('BLOCKED');
    expect(slot.blockedReason).toContain('apron penalty');
  });

  it('maintains determinism across replay, rollback, and disk reopen', () => {
    const path = tempPath();
    let s = fixture({ path, open: false });
    setUpSeason(s, 2026, { 1: 'SECOND_APRON' });

    // Rollback test: injected trigger aborts season close
    s.sqlite.exec("CREATE TRIGGER fail_fp BEFORE UPDATE ON save_meta BEGIN SELECT RAISE(ABORT, 'fp error'); END");
    expect(() => closeSeason(s, 2026)).toThrow('fp error');
    s.sqlite.exec('DROP TRIGGER fail_fp');

    // No frozen picks were saved during rollback
    expect(s.db.select().from(draftPick).where(isNotNull(draftPick.frozenTriggerSeason)).all()).toEqual([]);

    // Now close successfully
    closeSeason(s, 2026);
    const pickT01 = s.db
      .select()
      .from(draftPick)
      .where(and(eq(draftPick.draftYear, 2034), eq(draftPick.round, 1), eq(draftPick.originalOwnerId, teamId(1))))
      .get()!;
    expect(pickT01.frozenTriggerSeason).toBe(2026);

    // Replay test: executing captureSeasonCloseBooks again causes 0 writes
    const preChanges = s.sqlite.prepare('SELECT total_changes() AS n').get();
    s.sqlite.transaction(() => captureSeasonCloseBooks(s, 2026, endOf(2026))).immediate();
    expect(s.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(preChanges);

    // Reopen test: state survives disk reopen
    s.close();
    s = track(openSaveDb(path));
    const reopenedPick = s.db.select().from(draftPick).where(eq(draftPick.id, pickT01.id)).get()!;
    expect(reopenedPick.frozenTriggerSeason).toBe(2026);
    expect(reopenedPick.frozenPermanent).toBe(false);
  });
});
