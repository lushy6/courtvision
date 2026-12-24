import { buildLeagueCalendar, deriveLeagueFinancials, luxuryTax } from '@nba/cba';
import {
  contract, contractYear, expenseLedger, game, inboxMessage, person, player, revenueLedger, rosterSlot, saveMeta, teamApronHistory, teamFinanceSeason, teamSeasonSnapshot,
  type SaveHandle,
} from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancialsRow, teamId, USER } from '../draft/testFixture.js';
import { captureLastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';
import { assessSeasonTax, seasonTaxAssessment, seasonTaxView, type SeasonTaxAssessment } from './seasonTaxAssessment.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';

afterEach(cleanup);
const cal = buildLeagueCalendar(2026).keyDates;
const end = cal.regularSeasonEnd;
const LF = deriveLeagueFinancials(2026, 170_000_000); // the fixture's league row
const B = LF.taxBracketSize;

let n = 0;
/** One standard contract (and roster slot) worth `salary` for 2026 on `team`. */
function sign(s: SaveHandle, team: string, salary: number, since: string = cal.regularSeasonStart, slotType: 'STANDARD' | 'TWO_WAY' = 'STANDARD') {
  const id = `p${++n}`;
  s.db.insert(person).values({ id, firstName: 'Test', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: `${id}-deal`, playerId: id, teamId: team, type: slotType === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  s.db.insert(contractYear).values({ id: `${id}-2026`, contractId: `${id}-deal`, teamId: team, season: 2026, baseSalary: salary, capHit: salary, taxHit: salary,
    guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  s.db.insert(rosterSlot).values({ id: `${id}-slot`, teamId: team, playerId: id, slotType, since, twoWayActiveGames: 0, isInactive: false }).run();
  return id;
}

/** Salaries keyed by team index; everyone else sits at the cap (between floor and tax). */
function league(salaries: Record<number, number> = {}) {
  const s = fixture({ open: false });
  insertFinancialsRow(s, 2026, []);
  s.db.update(saveMeta).set({ currentDate: end }).run();
  for (let i = 0; i < 30; i++) sign(s, teamId(i), salaries[i] ?? LF.cap);
  for (let i = 0; i < 30; i += 2) s.db.insert(game).values({ id: `last-${i}`, season: 2026, seasonType: 'REGULAR_SEASON', date: end, homeTeamId: teamId(i), awayTeamId: teamId(i + 1),
    status: 'SCHEDULED', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
  return s;
}

/** The final day without a game engine: pre-game books, results, then the closing capture, in one IMMEDIATE transaction. */
function closeSeason(s: SaveHandle, between?: () => void) {
  s.sqlite.transaction(() => {
    for (const g of s.db.select().from(game).where(eq(game.status, 'SCHEDULED')).all()) captureLastRegularSeasonGameBooks(s, g.id, end);
    between?.();
    s.db.update(game).set({ status: 'FINAL', homeScore: 100, awayScore: 90 }).run();
    captureSeasonCloseBooks(s, 2026, end);
  }).immediate();
}

/** Saved prior seasons: the assessment records plus, for ASSESSED ones, the apron history rows the repeater reads. */
function saveHistory(s: SaveHandle, teamIdx: number, paidSeasons: number[], status: SeasonTaxAssessment['status'] = 'ASSESSED') {
  if (status === 'ASSESSED') for (const season of paidSeasons) s.db.insert(teamApronHistory).values({ teamId: teamId(teamIdx), season, status: 'TAX',
    teamSalary: LF.tax + 1, taxLine: LF.tax, apron1: LF.apron1, apron2: LF.apron2, measuredDate: `${season + 1}-04-12` }).run();
  const records = savedHistory(teamIdx, paidSeasons, status);
  writeOffseasonSettings(s, (off) => ({ ...off, seasonTaxAssessments: { ...off.seasonTaxAssessments, ...records } as never }));
}

function savedHistory(teamIdx: number, paidSeasons: number[], status: SeasonTaxAssessment['status'] = 'ASSESSED') {
  return Object.fromEntries(paidSeasons.map((season) => [season, {
    version: 1, season, date: `${season + 1}-04-12`, status, measurement: 'TEAM_LAST_REGULAR_SEASON_GAME_BOOKS', conventions: [], historyBasis: {}, distribution: null,
    financials: { floor: 0, tax: 0, taxBracketSize: 0, projected: true },
    teams: status === 'ASSESSED' ? { [teamId(teamIdx)]: { teamId: teamId(teamIdx), taxBill: 1 } } : {},
  }]));
}

function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map((t) => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

describe('season-end luxury tax, distribution and floor shortfall', () => {
  it('taxes exactly at the line, one dollar over, and repeater versus non-repeater from saved history only', () => {
    const s = league({ 0: LF.tax, 1: LF.tax + 1, 2: LF.tax + 1, 3: LF.tax + 10_000_000, 4: LF.tax + 10_000_000 });
    saveHistory(s, 2, [2022, 2023, 2025]); // T02: 3 of the previous 4 saved seasons → repeater
    // An imported/operational flag is not saved tax history and must not make T01 a repeater.
    s.db.insert(teamFinanceSeason).values({ teamId: teamId(1), season: 2026, revenueTotal: 7, expenseTotal: 3, operatingProfit: 4, taxPaid: 0, isRepeater: true,
      taxpayerHistory: [true, true, true, true], cashSentInTrades: 3, cashReceivedInTrades: 7 }).run();
    closeSeason(s);
    const a = seasonTaxAssessment(s, 2026)!;
    expect(a.status).toBe('ASSESSED');
    expect(a.teams[teamId(0)]).toMatchObject({ salary: LF.tax, taxBill: 0, isRepeater: false });
    expect(a.teams[teamId(1)]).toMatchObject({ salary: LF.tax + 1, taxBill: 1, isRepeater: false, taxpayerHistory: [false, false, false, false] });
    expect(a.teams[teamId(2)]).toMatchObject({ salary: LF.tax + 1, taxBill: 3, isRepeater: true, taxpayerHistory: [true, true, false, true] });
    expect(a.teams[teamId(3)]!.taxBill).toBe(B * 1.0 + (10_000_000 - B) * 1.25);
    expect(a.teams[teamId(4)]!.taxBill).toBe(luxuryTax(LF.tax + 10_000_000, LF, false));
    expect(a.historyBasis).toEqual({ 2022: 'SAVED_ASSESSMENT', 2023: 'SAVED_ASSESSMENT', 2024: 'NOT_IN_SAVE', 2025: 'SAVED_ASSESSMENT' });
    // Trade cash already on the season's finance row is kept and the tax is added to it.
    const f1 = s.db.select().from(teamFinanceSeason).where(and(eq(teamFinanceSeason.teamId, teamId(1)), eq(teamFinanceSeason.season, 2026))).get()!;
    expect(f1).toMatchObject({ taxPaid: 1, isRepeater: false, payrollAtTaxDate: LF.tax + 1, revenueTotal: 7, expenseTotal: 4, operatingProfit: 3, cashReceivedInTrades: 7 });
  });

  it('never treats an unavailable saved season or pre-save seasons as tax paid', () => {
    const s = league({ 2: LF.tax + 1 });
    saveHistory(s, 2, [2022, 2023]);
    saveHistory(s, 2, [2025], 'UNAVAILABLE');
    closeSeason(s);
    expect(seasonTaxAssessment(s, 2026)!.teams[teamId(2)]).toMatchObject({ isRepeater: false, taxBill: 1, taxpayerHistory: [true, true, false, false] });
  });

  it('distributes the declared half evenly to non-taxpayers above the floor, with rounding accounted for', () => {
    const s = league({ 0: LF.tax + 10_000_000, 1: LF.tax + 3_333_333, 2: LF.floor - 1, 3: LF.floor });
    closeSeason(s);
    const a = seasonTaxAssessment(s, 2026)!, d = a.distribution!;
    const proceeds = luxuryTax(LF.tax + 10_000_000, LF, false) + luxuryTax(LF.tax + 3_333_333, LF, false);
    expect(d.totalProceeds).toBe(proceeds);
    expect(d.declaredPool).toBe(Math.floor(proceeds / 2));
    expect(d.recipients).toHaveLength(27);
    expect(d.recipients).not.toContain(teamId(0));
    expect(d.recipients).not.toContain(teamId(1));
    expect(d.recipients).not.toContain(teamId(2)); // one dollar below the floor
    expect(d.recipients).toContain(teamId(3)); // exactly at the floor is not below it
    expect(d.perTeam).toBe(Math.floor(d.declaredPool / 27));
    expect(d.distributed + d.roundingRetained).toBe(d.declaredPool);
    const revenue = s.db.select().from(revenueLedger).all();
    expect(revenue).toHaveLength(27);
    expect(revenue.every((r) => r.stream === 'TAX_DISTRIBUTION' && r.amount === d.perTeam && r.date === end)).toBe(true);
    expect(revenue.reduce((x, r) => x + r.amount, 0)).toBe(d.distributed);
    const tax = s.db.select().from(expenseLedger).where(eq(expenseLedger.category, 'LUXURY_TAX')).all();
    expect(tax.map((r) => [r.teamId, r.amount]).sort()).toEqual([[teamId(0), a.teams[teamId(0)]!.taxBill], [teamId(1), a.teams[teamId(1)]!.taxBill]]);
    const snap = s.db.select().from(teamSeasonSnapshot).where(eq(teamSeasonSnapshot.teamId, teamId(3))).get()!;
    expect(snap).toMatchObject({ endOfSeasonSalary: LF.floor, taxBill: 0, floorShortfall: 0, taxDistributionReceived: d.perTeam, hardCapLevel: 'NONE' });
  });

  it('pays a floor shortfall exactly once, to roster players pro rata by days, and never again on replay', () => {
    const s = league({ 7: LF.floor - 10_000_001 - 3_000_000 - 1_000_000 });
    // Extra T07 players: a full-season player and one who joined halfway; a two-way player is not paid.
    const full = sign(s, teamId(7), 3_000_000);
    const half = sign(s, teamId(7), 1_000_000, cal.allStarGame);
    sign(s, teamId(7), 500_000, cal.regularSeasonStart, 'TWO_WAY');
    closeSeason(s);
    const t = seasonTaxAssessment(s, 2026)!.teams[teamId(7)]!;
    expect(t).toMatchObject({ salary: LF.floor - 10_000_001, belowFloor: true, floorShortfall: 10_000_001, floorShortfallUnpaid: 0, distributionReceived: 0 });
    const payments = t.floorShortfallPayments;
    expect(Object.keys(payments)).toHaveLength(3);
    expect(Object.values(payments).reduce((x, v) => x + v, 0)).toBe(10_000_001);
    expect(payments[full]).toBeGreaterThan(payments[half]!);
    const paid = () => s.db.select().from(expenseLedger).where(and(eq(expenseLedger.teamId, teamId(7)), eq(expenseLedger.category, 'PLAYER_SALARY'))).all();
    expect(paid()).toEqual([expect.objectContaining({ amount: 10_000_001, date: end, season: 2026 })]);
    expect(s.db.select().from(teamFinanceSeason).where(eq(teamFinanceSeason.teamId, teamId(7))).get()).toMatchObject({ expenseTotal: 10_000_001, operatingProfit: -10_000_001, taxPaid: 0 });
    expect(offseasonSettings(s).events?.[`2026:FLOOR_SHORTFALL:${teamId(7)}`]).toMatchObject({ kind: 'FLOOR_SHORTFALL', entityId: teamId(7) });

    const before = snapshot(s), changes = s.sqlite.prepare('SELECT total_changes() AS n').get();
    s.sqlite.transaction(() => {
      captureSeasonCloseBooks(s, 2026, end);
      assessSeasonTax(s, 2026, end, { lf: LF, projected: true });
    }).immediate();
    expect(snapshot(s)).toBe(before);
    expect(s.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
    expect(paid()).toHaveLength(1);
  });

  it('reads the books from the start of the last game, not later mutable state', () => {
    const s = league({ 9: LF.tax + 2_000_000 });
    closeSeason(s, () => s.db.update(contractYear).set({ baseSalary: 1, capHit: 1, taxHit: 1 }).run());
    expect(seasonTaxAssessment(s, 2026)!.teams[teamId(9)]).toMatchObject({ salary: LF.tax + 2_000_000, taxBill: 2_000_000 });
  });

  it('sends the managed team a finance statement and records one league event', () => {
    const s = league({ 5: LF.tax + 1_000_000 });
    closeSeason(s);
    const mail = s.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'season-tax-2026')).all();
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ category: 'FINANCE', from: 'League office', date: end, subject: '2026-27 luxury tax bill: $1,000,000' });
    expect(teamId(5)).toBe(USER);
    expect(offseasonSettings(s).events?.['2026:SEASON_TAX']).toMatchObject({ kind: 'SEASON_TAX', date: end });
  });

  it('records an unavailable assessment without charges when any team lacks last-game books', () => {
    const s = league({ 0: LF.tax + 1, 2: LF.floor - 5 });
    s.db.update(game).set({ status: 'FINAL', homeScore: 1, awayScore: 0 }).where(eq(game.id, 'last-0')).run(); // T00/T01 already final: no books
    closeSeason(s);
    const a = seasonTaxAssessment(s, 2026)!;
    expect(a).toMatchObject({ status: 'UNAVAILABLE', missingTeamIds: [teamId(0), teamId(1)], teams: {}, distribution: null });
    expect(s.db.select().from(expenseLedger).all()).toEqual([]);
    expect(s.db.select().from(revenueLedger).all()).toEqual([]);
    expect(s.db.select().from(teamFinanceSeason).all()).toEqual([]);
    expect(offseasonSettings(s).events?.['2026:SEASON_TAX']).toMatchObject({ kind: 'SEASON_TAX_UNAVAILABLE' });
  });

  it('rolls back the books, assessment and every payment when a later write fails', () => {
    const s = league({ 0: LF.tax + 10_000_000, 2: LF.floor - 5 }), before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_tax BEFORE INSERT ON revenue_ledger BEGIN SELECT RAISE(ABORT, 'tax injection'); END");
    expect(() => closeSeason(s)).toThrow('tax injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_tax');
    closeSeason(s);
    expect(seasonTaxAssessment(s, 2026)?.status).toBe('ASSESSED');
  });

  it('projects the saved assessment read-only for the offseason view, with the managed team\'s shortfall payees', () => {
    const s = league({ 5: LF.floor - 1_000_001, 0: LF.tax + 1 });
    expect(seasonTaxView(s, 2026, USER)).toBeNull();
    closeSeason(s);
    const before = snapshot(s);
    const v = seasonTaxView(s, 2026, USER)!;
    expect(snapshot(s)).toBe(before);
    expect(v).toMatchObject({ status: 'ASSESSED', reason: null, date: end });
    expect(v.teams).toHaveLength(30);
    expect(v.userTeam).toMatchObject({ teamId: USER, belowFloor: true, floorShortfall: 1_000_001 });
    expect(v.userTeam!.shortfallPayments).toEqual([expect.objectContaining({ amount: 1_000_001, name: expect.stringMatching(/^Test p\d+$/) })]);
    expect(v.distribution).not.toHaveProperty('shares');
    expect(v.distribution!.recipients).not.toContain(USER);
    expect(seasonTaxView(s, 2026, null)!.userTeam).toBeNull();
  });

  it('requires the season-close transaction', () => {
    const s = league();
    expect(() => assessSeasonTax(s, 2026, end, { lf: LF, projected: true })).toThrow(/SEASON_TAX requires/);
  });
});
