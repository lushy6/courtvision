import { buildLeagueCalendar, deriveLeagueFinancials, luxuryTax, type ApronStatus } from '@nba/cba';
import { contract, contractYear, game, openSaveDb, person, player, rosterSlot, saveMeta, season as seasonTable, teamApronHistory, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fixture, insertFinancialsRow, teamId, tempPath, track, USER } from '../draft/testFixture.js';
import { savedApronHistory, savedApronStatus, teamPriorTaxYears, teamSecondApronPenalty } from './apronHistory.js';
import { captureLastRegularSeasonGameBooks } from './lastRegularSeasonGameBooks.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';
import { savedTaxHistory, seasonTaxAssessment, seasonTaxView } from './seasonTaxAssessment.js';

afterEach(cleanup);

/** The fixture's league row for every season (test cap $170M). */
const lfFor = (season: number) => deriveLeagueFinancials(season, 170_000_000);
const endOf = (season: number) => buildLeagueCalendar(season).keyDates.regularSeasonEnd;
type Level = ApronStatus | 'AT_TAX' | 'AT_APRON1' | 'AT_APRON2';
/** A Team Salary for each status, on or just past the lines. */
function salaryFor(level: Level, season: number): number {
  const lf = lfFor(season);
  switch (level) {
    case 'NONE': return lf.cap;
    case 'AT_TAX': return lf.tax;
    case 'TAX': return lf.tax + 1;
    case 'AT_APRON1': return lf.apron1;
    case 'FIRST_APRON': return lf.apron1 + 1;
    case 'AT_APRON2': return lf.apron2;
    case 'SECOND_APRON': return lf.apron2 + 1;
  }
}

let n = 0;
function sign(s: SaveHandle, team: string, season: number, salary: number) {
  const id = `ah${++n}`;
  s.db.insert(person).values({ id, firstName: 'Test', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: `${id}-deal`, playerId: id, teamId: team, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: `${season}-07-06`, startSeason: season,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  s.db.insert(contractYear).values({ id: `${id}-${season}`, contractId: `${id}-deal`, teamId: team, season, baseSalary: salary, capHit: salary, taxHit: salary,
    guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  s.db.insert(rosterSlot).values({ id: `${id}-slot`, teamId: team, playerId: id, slotType: 'STANDARD', since: buildLeagueCalendar(season).keyDates.regularSeasonStart,
    twoWayActiveGames: 0, isInactive: false }).run();
}

/** Books for one season: a one-year deal per team at its planned level (default NONE) and one final-day game per pair. */
function setUpSeason(s: SaveHandle, season: number, plan: Record<number, Level>) {
  if (season !== 2026) s.db.insert(seasonTable).values({ season, phase: 'TRAINING_CAMP_PRESEASON' }).run();
  insertFinancialsRow(s, season, []);
  s.db.update(saveMeta).set({ currentDate: endOf(season) }).run();
  for (let i = 0; i < 30; i++) sign(s, teamId(i), season, salaryFor(plan[i] ?? 'NONE', season));
  for (let i = 0; i < 30; i += 2) s.db.insert(game).values({ id: `last-${season}-${i}`, season, seasonType: 'REGULAR_SEASON', date: endOf(season), homeTeamId: teamId(i),
    awayTeamId: teamId(i + 1), status: 'SCHEDULED', neutralSite: false, isPlayoffs: false, isCupGame: false, userInvolved: false }).run();
}

/** The final day without a game engine, as in seasonTaxAssessment.test.ts: pre-game books, results and the close, in one IMMEDIATE transaction. */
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

function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map((t) => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

const allTeams = Array.from({ length: 30 }, (_, i) => teamId(i));

describe('end-of-season apron history', () => {
  it('starts a fresh save with no prior tax years and no Second Apron penalty for any team', () => {
    const s = fixture({ open: false });
    expect(s.db.select().from(teamApronHistory).all()).toEqual([]);
    for (const t of allTeams) {
      expect(teamPriorTaxYears(s, t, 2026)).toEqual({ total: 0, streak: 0, window: 4 });
      expect(teamSecondApronPenalty(s, t, 2026)).toEqual({ seasonsAbove: [], window: 4, penalty: false });
      expect(savedTaxHistory(s, t, 2026).history).toEqual({ 2022: false, 2023: false, 2024: false, 2025: false });
    }
  });

  it('classifies exactly-at and one-dollar-over each line on the taxed last-game salary', () => {
    const s = fixture({ open: false });
    setUpSeason(s, 2026, { 0: 'AT_TAX', 1: 'TAX', 2: 'AT_APRON1', 3: 'FIRST_APRON', 4: 'AT_APRON2', 5: 'SECOND_APRON' });
    closeSeason(s, 2026);
    const a = seasonTaxAssessment(s, 2026)!;
    const expected: ApronStatus[] = ['NONE', 'TAX', 'TAX', 'FIRST_APRON', 'FIRST_APRON', 'SECOND_APRON'];
    expected.forEach((status, i) => {
      const row = s.db.select().from(teamApronHistory).where(and(eq(teamApronHistory.teamId, teamId(i)), eq(teamApronHistory.season, 2026))).get()!;
      expect(row).toMatchObject({ status, teamSalary: a.teams[teamId(i)]!.salary, measuredDate: endOf(2026), taxLine: lfFor(2026).tax, apron1: lfFor(2026).apron1, apron2: lfFor(2026).apron2 });
      // In the tax exactly when the assessment charged a bill.
      expect(status !== 'NONE').toBe(a.teams[teamId(i)]!.taxBill > 0);
    });
    expect(s.db.select().from(teamApronHistory).all()).toHaveLength(30); // once per team
    // The read-only view shows each team's saved status.
    const v = seasonTaxView(s, 2026, USER)!;
    expect(v.userTeam!.apronStatus).toBe('SECOND_APRON');
    expect(v.teams.find((t) => t.teamId === teamId(0))!.apronStatus).toBe('NONE');
  });

  it('accumulates across four season closes with mixed statuses, and the repeater reads the same history', () => {
    const s = fixture({ open: false });
    // T00 taxed every season; T01 2nd apron, none, 2nd apron, 1st apron; T02 taxed, taxed, none, taxed; T03 1st apron then 2nd apron ×3.
    const plans: Record<number, Record<number, Level>> = {
      2026: { 0: 'TAX', 1: 'SECOND_APRON', 2: 'TAX', 3: 'FIRST_APRON' },
      2027: { 0: 'FIRST_APRON', 1: 'NONE', 2: 'TAX', 3: 'SECOND_APRON' },
      2028: { 0: 'SECOND_APRON', 1: 'SECOND_APRON', 2: 'AT_TAX', 3: 'SECOND_APRON' },
      2029: { 0: 'TAX', 1: 'FIRST_APRON', 2: 'TAX', 3: 'SECOND_APRON' },
    };
    // Expected helper results for the season AFTER each close (window: previous four seasons).
    const after: Record<number, Record<number, { total: number; streak: number; above2: number[] }>> = {
      2026: { 0: { total: 1, streak: 1, above2: [] }, 1: { total: 1, streak: 1, above2: [2026] }, 2: { total: 1, streak: 1, above2: [] }, 3: { total: 1, streak: 1, above2: [] } },
      2027: { 0: { total: 2, streak: 2, above2: [] }, 1: { total: 1, streak: 0, above2: [2026] }, 2: { total: 2, streak: 2, above2: [] }, 3: { total: 2, streak: 2, above2: [2027] } },
      2028: { 0: { total: 3, streak: 3, above2: [2028] }, 1: { total: 2, streak: 1, above2: [2026, 2028] }, 2: { total: 2, streak: 0, above2: [] }, 3: { total: 3, streak: 3, above2: [2027, 2028] } },
      2029: { 0: { total: 4, streak: 4, above2: [2028] }, 1: { total: 3, streak: 2, above2: [2026, 2028] }, 2: { total: 3, streak: 1, above2: [] }, 3: { total: 4, streak: 4, above2: [2027, 2028, 2029] } },
    };
    for (const season of [2026, 2027, 2028, 2029]) {
      // Before the close: every team's repeater flag must equal "3 of the previous 4" from the saved history.
      const prior = Object.fromEntries(allTeams.map((t) => [t, teamPriorTaxYears(s, t, season)]));
      setUpSeason(s, season, plans[season]!);
      closeSeason(s, season);
      const a = seasonTaxAssessment(s, season)!;
      expect(a.status).toBe('ASSESSED');
      for (const t of allTeams) {
        expect(a.teams[t]!.isRepeater).toBe(prior[t]!.total >= 3);
        expect(savedApronStatus(s, t, season)).not.toBeNull();
      }
      expect(s.db.select().from(teamApronHistory).where(eq(teamApronHistory.season, season)).all()).toHaveLength(30);
      for (const [idx, want] of Object.entries(after[season]!)) {
        const t = teamId(Number(idx));
        expect(teamPriorTaxYears(s, t, season + 1), `${t} after ${season}`).toEqual({ total: want.total, streak: want.streak, window: 4 });
        expect(teamSecondApronPenalty(s, t, season + 1), `${t} after ${season}`).toEqual({ seasonsAbove: want.above2, window: 4, penalty: want.above2.length >= 2 });
      }
      // A team that never left the cap level stays clean.
      expect(teamPriorTaxYears(s, teamId(9), season + 1)).toEqual({ total: 0, streak: 0, window: 4 });
      expect(teamSecondApronPenalty(s, teamId(9), season + 1).penalty).toBe(false);
    }
    // The first possible repeater is the fourth saved season: T00 (taxed 2026–2028) pays 2029 at repeater rates.
    const a2029 = seasonTaxAssessment(s, 2029)!;
    expect(a2029.teams[teamId(0)]).toMatchObject({ isRepeater: true, taxpayerHistory: [false, true, true, true], taxBill: luxuryTax(salaryFor('TAX', 2029), lfFor(2029), true) });
    expect(a2029.teams[teamId(2)]).toMatchObject({ isRepeater: false, taxpayerHistory: [false, true, true, false] }); // exactly at the line in 2028
    expect(a2029.teams[teamId(3)]!.isRepeater).toBe(true);
    expect(a2029.historyBasis).toEqual({ 2025: 'NOT_IN_SAVE', 2026: 'SAVED_ASSESSMENT', 2027: 'SAVED_ASSESSMENT', 2028: 'SAVED_ASSESSMENT' });
    expect(savedApronHistory(s, teamId(1))).toEqual({ 2026: 'SECOND_APRON', 2027: 'NONE', 2028: 'SECOND_APRON', 2029: 'FIRST_APRON' });
    // The 2027 window has dropped out by 2031: T01's 2026 finish no longer counts.
    expect(teamSecondApronPenalty(s, teamId(1), 2031)).toEqual({ seasonsAbove: [2028], window: 4, penalty: false });
  });

  it('records nothing for an UNAVAILABLE season, which then counts as not in the tax', () => {
    const s = fixture({ open: false });
    setUpSeason(s, 2026, { 0: 'SECOND_APRON', 2: 'SECOND_APRON' });
    closeSeason(s, 2026, { skipBooksFor: 'last-2026-0' }); // T00/T01 lack last-game books
    expect(seasonTaxAssessment(s, 2026)!.status).toBe('UNAVAILABLE');
    expect(s.db.select().from(teamApronHistory).all()).toEqual([]);
    expect(teamPriorTaxYears(s, teamId(2), 2027)).toEqual({ total: 0, streak: 0, window: 4 });
    expect(teamSecondApronPenalty(s, teamId(2), 2027).penalty).toBe(false);
  });

  it('is a no-op on replay of the closed final day', () => {
    const s = fixture({ open: false });
    setUpSeason(s, 2026, { 0: 'SECOND_APRON', 1: 'TAX' });
    closeSeason(s, 2026);
    const before = snapshot(s), changes = s.sqlite.prepare('SELECT total_changes() AS n').get();
    s.sqlite.transaction(() => captureSeasonCloseBooks(s, 2026, endOf(2026))).immediate();
    expect(snapshot(s)).toBe(before);
    expect(s.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
    expect(s.db.select().from(teamApronHistory).all()).toHaveLength(30);
  });

  it('rolls back the whole final day when the history write fails', () => {
    const s = fixture({ open: false });
    setUpSeason(s, 2026, { 0: 'SECOND_APRON', 1: 'TAX' });
    const before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_apron BEFORE INSERT ON team_apron_history BEGIN SELECT RAISE(ABORT, 'apron injection'); END");
    expect(() => closeSeason(s, 2026)).toThrow('apron injection');
    expect(snapshot(s)).toBe(before); // books, assessment, ledgers, events and game results all rolled back
    expect(seasonTaxAssessment(s, 2026)).toBeNull();
    s.sqlite.exec('DROP TRIGGER fail_apron');
    closeSeason(s, 2026);
    expect(savedApronStatus(s, teamId(0), 2026)).toBe('SECOND_APRON');
  });

  it('keeps the history after a reopen from disk', () => {
    const path = tempPath();
    let s = fixture({ path, open: false });
    for (const season of [2026, 2027]) {
      setUpSeason(s, season, { 0: 'SECOND_APRON', 1: season === 2026 ? 'TAX' : 'NONE' });
      closeSeason(s, season);
    }
    const rows = s.db.select().from(teamApronHistory).all();
    s.close();
    s = track(openSaveDb(path));
    expect(s.db.select().from(teamApronHistory).all()).toEqual(rows);
    expect(teamSecondApronPenalty(s, teamId(0), 2028)).toEqual({ seasonsAbove: [2026, 2027], window: 4, penalty: true });
    expect(teamPriorTaxYears(s, teamId(1), 2028)).toEqual({ total: 1, streak: 0, window: 4 });
  });
});
