import { copyFileSync, readFileSync } from 'node:fs';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays } from '@nba/core';
import { expenseLedger, game, openSaveDb, revenueLedger, saveMeta, team, teamApronHistory, teamFinanceSeason, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, tempPath, track } from '../draft/testFixture.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { SaveReader } from '../save/readModel.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { syncDeadlineReminders, dismissDeadlineReminder } from '../season/deadlineReminders.js';
import { seasonTaxAssessment } from './seasonTaxAssessment.js';
import { savedApronStatus, teamPriorTaxYears, teamSecondApronPenalty } from './apronHistory.js';
import { captureSeasonCloseBooks } from './seasonCloseBooks.js';

afterEach(cleanup);
const end = buildLeagueCalendar(2026).keyDates.regularSeasonEnd;

/**
 * Approved private dataset (missing provisioning fails, never skips). The real generated schedule is kept;
 * games before the earliest team's last-game date are marked final so only the closing stretch is simulated
 * through `advance`, which captures every team's own last-game books and then closes the season.
 */
function realSave(path = ':memory:') {
  const s = track(createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'Season tax', saveSeed: 7, userTeamId: 'BOS' }));
  ensureSchedule(s);
  const last = new Map<string, string>();
  for (const g of s.db.select().from(game).all()) for (const t of [g.homeTeamId, g.awayTeamId]) if ((last.get(t) ?? '') < g.date) last.set(t, g.date);
  const from = [...last.values()].sort()[0]!;
  s.sqlite.prepare("UPDATE game SET status = 'FINAL', home_score = 101, away_score = 99 WHERE date < ?").run(from);
  s.db.update(saveMeta).set({ currentDate: from }).run();
  // Acknowledge the known closing-stretch reminders before rollback snapshots. Otherwise the helper's
  // stopped advance commits reminders before a later, separate advance reaches the injected tax failure.
  for (let date = from; date <= end; date = addDays(date, 1))
    for (const reminder of syncDeadlineReminders(s, date)) expect(dismissDeadlineReminder(s, reminder.id)).toBe(true);
  return s;
}
const closeRegularSeason = (s: SaveHandle) => {
  for (let i = 0; i < 5; i++) {
    const result = advance(s, 'month');
    if (result.stoppedReason === 'REGULAR_SEASON_END') return;
    if (result.stoppedReason === 'USER_DECISIONS_PENDING') {
      const reminders = syncDeadlineReminders(s, s.db.select().from(saveMeta).get()!.currentDate);
      expect(reminders.length).toBeGreaterThan(0);
      for (const reminder of reminders) expect(dismissDeadlineReminder(s, reminder.id)).toBe(true);
    }
  }
  throw new Error('regular season did not end');
};
function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map((t) => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

describe('season tax assessment on the approved real league', () => {
  it('probe: assesses every team from its last-game books and balances the ledger', () => {
    const s = realSave();
    // Nothing changes the books between the closing games here, so the live cap-sheet salary is the measured salary.
    const reader = new SaveReader(s), lf = reader.financials(2026);
    const live = new Map(s.db.select().from(team).all().map((t) => [t.id, reader.teamSalaryFor(t.id, 2026, lf)]));
    // A fresh save carries no pre-save tax or apron history for any team.
    for (const id of live.keys()) {
      expect(teamPriorTaxYears(s, id, 2026)).toEqual({ total: 0, streak: 0, window: 4 });
      expect(teamSecondApronPenalty(s, id, 2026).penalty).toBe(false);
    }
    closeRegularSeason(s);
    const a = seasonTaxAssessment(s, 2026)!;
    expect(a.status).toBe('ASSESSED');
    const teams = Object.values(a.teams);
    expect(teams).toHaveLength(30);
    const rows = teams.map((t) => ({ team: t.teamId, salary: t.salary, tax: t.taxBill, repeater: t.isRepeater, shortfall: t.floorShortfall, distribution: t.distributionReceived }));
    console.log(`[season-tax probe] 2026-27 tax line ${a.financials.tax}, floor ${a.financials.floor}, projected=${a.financials.projected}`);
    console.table(rows);
    console.log('[season-tax probe] distribution', JSON.stringify({ ...a.distribution, shares: undefined }));
    for (const t of teams) {
      expect(t.salary).toBe(live.get(t.teamId));
      expect(t.isRepeater).toBe(false); // first saved season: no saved history, so no repeaters
      const status = savedApronStatus(s, t.teamId, 2026);
      expect(status !== 'NONE').toBe(t.taxBill > 0);
      expect(status === 'SECOND_APRON').toBe(t.salary > lf.apron2);
      expect(t.floorShortfall).toBe(Math.max(0, a.financials.floor - t.salary));
      expect(Object.values(t.floorShortfallPayments).reduce((x, v) => x + v, 0) + t.floorShortfallUnpaid).toBe(t.floorShortfall);
    }
    const d = a.distribution!;
    expect(d.totalProceeds).toBe(teams.reduce((x, t) => x + t.taxBill, 0));
    expect(d.recipients.every((id) => a.teams[id]!.taxBill === 0 && !a.teams[id]!.belowFloor)).toBe(true);
    expect(d.recipients.length).toBe(teams.filter((t) => t.taxBill === 0 && !t.belowFloor).length);
    const revenue = s.db.select().from(revenueLedger).all(), expense = s.db.select().from(expenseLedger).all();
    expect(revenue.reduce((x, r) => x + r.amount, 0)).toBe(d.distributed);
    expect(expense.filter((r) => r.category === 'LUXURY_TAX').reduce((x, r) => x + r.amount, 0)).toBe(d.totalProceeds);
    expect(s.db.select().from(teamFinanceSeason).all()).toHaveLength(30);
    expect(s.db.select().from(teamApronHistory).all()).toHaveLength(30);
    console.log('[season-tax probe] apron history', JSON.stringify(Object.fromEntries(s.db.select().from(teamApronHistory).all().map((r) => [r.teamId, r.status]))));
  }, 120_000);

  it('replays the closed final day without writes and rewinds it to an identical result', () => {
    const path = tempPath();
    let s = realSave(path);
    const backup = tempPath();
    s.sqlite.prepare('VACUUM INTO ?').run(backup);
    closeRegularSeason(s);
    const after = snapshot(s), assessment = seasonTaxAssessment(s, 2026);
    // Replay: the closing hooks run again and must change nothing.
    const changes = s.sqlite.prepare('SELECT total_changes() AS n').get();
    s.sqlite.transaction(() => captureSeasonCloseBooks(s, 2026, end)).immediate();
    expect(snapshot(s)).toBe(after);
    expect(s.sqlite.prepare('SELECT total_changes() AS n').get()).toEqual(changes);
    // A second connection sees the committed assessment; a reopen keeps it.
    const other = track(openSaveDb(path));
    expect(seasonTaxAssessment(other, 2026)).toEqual(assessment);
    other.close();
    s.close(); s = track(openSaveDb(path));
    expect(snapshot(s)).toBe(after);
    // Rewind: restore the pre-closing backup and play the final stretch again.
    s.close(); copyFileSync(backup, path); s = track(openSaveDb(path));
    expect(seasonTaxAssessment(s, 2026)).toBeNull();
    closeRegularSeason(s);
    expect(seasonTaxAssessment(s, 2026)).toEqual(assessment);
    expect(snapshot(s)).toBe(after);
  }, 240_000);

  it('rolls back the final day, its games and every payment when the tax write fails', () => {
    const s = realSave(), before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_real_tax BEFORE INSERT ON team_finance_season BEGIN SELECT RAISE(ABORT, 'real tax injection'); END");
    expect(() => closeRegularSeason(s)).toThrow('real tax injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_real_tax');
    closeRegularSeason(s);
    expect(seasonTaxAssessment(s, 2026)?.status).toBe('ASSESSED');
    expect(s.db.select().from(game).where(eq(game.date, end)).all().every((g) => g.status === 'FINAL')).toBe(true);
  }, 240_000);
});
