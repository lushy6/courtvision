import { afterEach, describe, expect, it } from 'vitest';
import { contract, contractYear, game, inboxMessage, openSaveDb, player, playoffSeries, saveMeta } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { cleanup, fixture, runDraft, track, USER } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { advance } from './loop.js';
import { buildApp } from '../app.js';
import { inbox } from './views.js';
import { LiveSessionManager } from './liveSession.js';
import { buildLeagueCalendar } from '@nba/cba';
import { ensureExtensionWindowsInTransaction } from '../contracts/extensionWindows.js';
import { deadlineReminderGate, deadlineReminders, dismissDeadlineReminder, syncDeadlineReminders, upcomingDeadlineReminders } from './deadlineReminders.js';

afterEach(cleanup);
function setup(date = '2027-01-07') {
  const save = fixture({ financials: 'scale', secondRound: 'published' });
  runDraft(save);
  save.db.delete(inboxMessage).run();
  const p = save.db.select().from(player).get()!;
  save.db.update(saveMeta).set({ currentDate: date }).run();
  save.db.insert(contract).values({ id: 'reminder-contract', playerId: p.personId, teamId: USER, type: 'STANDARD', mechanism: 'MINIMUM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  save.db.insert(contractYear).values({ id: 'reminder-year', contractId: 'reminder-contract', teamId: USER, season: 2026, baseSalary: 2e6, capHit: 2e6, taxHit: 2e6, guaranteeType: 'NONE', guaranteeAmount: 0, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  return save;
}
describe('blocking deadline reminders', () => {
  it('forecasts the next week without creating inbox mail and respects dismissals', () => {
    const s = setup('2027-01-02');
    const before = s.sqlite.serialize();
    const [upcoming] = upcomingDeadlineReminders(s, '2027-01-02');
    expect(upcoming).toMatchObject({ kind: 'GUARANTEE', deadline: '2027-01-07', href: expect.stringMatching(/#contract$/) });
    expect(s.sqlite.serialize()).toEqual(before);
    expect(deadlineReminders(s, '2027-01-02')).toEqual([]);
    syncDeadlineReminders(s, '2027-01-07');
    s.db.update(saveMeta).set({ currentDate: '2027-01-08' }).run();
    expect(inbox(s).find(m => m.id === upcoming!.id)?.deadlineReminder).toMatchObject({ expired: true, resolved: true });
    expect(upcomingDeadlineReminders(s, '2027-01-08')).toEqual([]);
    expect(dismissDeadlineReminder(s, upcoming!.id)).toBe(true);
    expect(upcomingDeadlineReminders(s, '2027-01-07')).toEqual([]);
  });
  it('blocks live-game entry without erasing the newly committed reminder', () => {
    const s = setup();
    expect(() => new LiveSessionManager().startSession(s)).toThrow(/Review Inbox/);
    expect(s.db.select().from(inboxMessage).get()?.resolved).toBe(false);
  });
  it('prioritizes blockers over the inbox limit and requires an explicit API dismissal, not mark-all-read', async () => {
    const s = setup();
    s.db.insert(game).values({ id: 'api-game', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-01-07', homeTeamId: USER, awayTeamId: 'T01', neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
    const app = buildApp(s);
    try {
      expect((await app.inject({ method: 'POST', url: '/api/advance', payload: { mode: 'day' } })).json().stoppedReason).toBe('USER_DECISIONS_PENDING');
      const id = inbox(s)[0]!.id;
      s.db.insert(inboxMessage).values({ id: 'newer', date: '2028-01-01', category: 'LEAGUE', from: 'Other', subject: 'Ordinary mail', body: '', actions: [], read: false, resolved: false }).run();
      expect(inbox(s, 1)[0]!.id).toBe(id);
      expect((await app.inject({ method: 'POST', url: '/api/inbox/read-all' })).statusCode).toBe(200);
      expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(1);
      expect((await app.inject({ method: 'POST', url: '/api/inbox/newer/dismiss-deadline' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/inbox/${encodeURIComponent(id)}/dismiss-deadline` })).statusCode).toBe(200);
      expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(0);
      expect(inbox(s).find(m => m.id === id)?.deadlineReminder).toMatchObject({ dismissed: true, resolved: true });
    } finally { await app.close(); }
  });
  it('keeps ordinary weekly reminder checks below the existing 25ms budget without writes', () => {
    const s = setup('2026-11-03'), before = s.sqlite.serialize(), samples: number[] = [];
    for (let n = 0; n < 25; n++) {
      const start = performance.now(), check = deadlineReminderGate(s, '2026-11-03');
      for (const date of ['2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09']) expect(check(date)).toBe(false);
      samples.push(performance.now() - start);
    }
    expect(samples.sort((a,b) => a-b)[12]).toBeLessThan(25);
    expect(s.sqlite.serialize()).toEqual(before);
  });
  it('uses the actual final regular-season game for two-way conversion, never March 4', () => {
    const s = setup('2027-03-04');
    s.db.update(contract).set({ type: 'TWO_WAY' }).run();
    expect(deadlineReminders(s, '2027-03-04')).toHaveLength(0);
    s.db.insert(game).values({ id: 'last-user-game', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-10', homeTeamId: USER, awayTeamId: 'T01', neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
    expect(deadlineReminders(s, '2027-04-10')).toHaveLength(1);
    s.db.update(game).set({ status: 'FINAL' }).run();
    expect(deadlineReminders(s, '2027-04-10')).toHaveLength(0);
  });
  it('never invents an extension deadline when window authority is unknown', () => {
    const s = setup('2026-10-19');
    s.db.update(contract).set({ type: 'ROOKIE_SCALE' }).run();
    s.db.update(contractYear).set({ guaranteeType: 'FULL', guaranteeAmount: 2e6, optionType: 'ROOKIE_TEAM_OPTION', optionExercised: true }).run();
    expect(deadlineReminders(s, '2026-10-19')).toHaveLength(0);
  });
  it('uses a sourced rookie extension close and removes it when a successor contract is signed', () => {
    const date = buildLeagueCalendar(2026).keyDates.rookieExtensionDeadline;
    const s = setup(date);
    s.db.update(contract).set({ type: 'ROOKIE_SCALE' }).run();
    s.db.update(contractYear).set({ guaranteeType: 'FULL', guaranteeAmount: 2e6, optionType: 'ROOKIE_TEAM_OPTION', optionExercised: true }).run();
    s.sqlite.transaction(() => ensureExtensionWindowsInTransaction(s, 2026, '2026-07-01')).immediate();
    expect(deadlineReminders(s, date)).toHaveLength(1);
    const c = s.db.select().from(contract).get()!;
    s.db.insert(contract).values({ ...c, id: 'successor', startSeason: 2027 }).run();
    expect(deadlineReminders(s, date)).toHaveLength(0);
  });
  it('stops a multi-day offseason advance on arrival at the saved trigger date', () => {
    const s = setup('2027-06-20');
    s.db.update(contractYear).set({ guaranteeTriggerDates: ['2027-06-21'] }).run();
    const result = advanceOffseason(s, () => ({ year: 2027, complete: true, unresolvedPickIds: [] }), 'week');
    expect(result).toMatchObject({ to: '2027-06-21', daysAdvanced: 1, stoppedReason: 'USER_DECISIONS_PENDING' });
    expect(s.db.select().from(inboxMessage).all().some(m => m.actions.some(a => a.kind === 'DEADLINE_REMINDER'))).toBe(true);
  });
  it('uses the waiver decision cutoff, posts once, and reading is not dismissal', () => {
    const s = setup();
    expect(deadlineReminders(s, '2027-01-06')).toHaveLength(0);
    expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(1);
    const [m] = s.db.select().from(inboxMessage).all();
    expect(m!.subject).toContain('Deadline');
    s.db.update(inboxMessage).set({ read: true }).run();
    expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(1);
    expect(s.db.select().from(inboxMessage).all()).toHaveLength(1);
  });
  it('persists an explicit dismissal across reopen and ignores stale ownership', () => {
    const s = setup(); const [due] = syncDeadlineReminders(s, '2027-01-07');
    expect(dismissDeadlineReminder(s, due!.id)).toBe(true);
    const reopened = track(openSaveDb(s.sqlite.serialize()));
    expect(syncDeadlineReminders(reopened, '2027-01-07')).toHaveLength(0);
    expect(dismissDeadlineReminder(reopened, 'missing')).toBe(false);
    s.db.update(contract).set({ teamId: 'T01' }).run();
    expect(deadlineReminders(s, '2027-01-07')).toHaveLength(0);
  });
  it('resolves a pending reminder when the contract is terminated and rolls all reminder writes back with its transaction', () => {
    const s = setup(), before = s.sqlite.serialize();
    expect(() => s.sqlite.transaction(() => { syncDeadlineReminders(s, '2027-01-07'); throw Error('rollback'); }).immediate()).toThrow('rollback');
    expect(s.sqlite.serialize()).toEqual(before);
    syncDeadlineReminders(s, '2027-01-07');
    s.db.update(contract).set({ terminatedDate: '2027-01-07' }).run();
    expect(inbox(s)[0]?.deadlineReminder?.resolved).toBe(true);
    expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(0);
    expect(s.db.select().from(inboxMessage).get()!.resolved).toBe(true);
    s.db.update(contract).set({ terminatedDate: null }).run();
    expect(syncDeadlineReminders(s, '2027-01-07')).toHaveLength(1);
  });
  it('blocks a regular Continue and commits the new inbox reminder without running the day', () => {
    const s = setup();
    const result = advance(s, 'week');
    expect(result).toMatchObject({ daysAdvanced: 0, gamesPlayed: 0, stoppedReason: 'USER_DECISIONS_PENDING' });
    expect(s.db.select().from(inboxMessage).get()!.resolved).toBe(false);
  });
  it('stops a regular multi-day advance at the reached cutoff before playing its games', () => {
    const s = setup('2027-01-06');
    s.db.delete(playoffSeries).run();
    s.db.insert(game).values({ id: 'cutoff-game', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-01-07', homeTeamId: USER, awayTeamId: 'T01', neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
    expect(advance(s, 'week')).toMatchObject({ to: '2027-01-07', daysAdvanced: 1, gamesPlayed: 0, stoppedReason: 'USER_DECISIONS_PENDING' });
    expect(s.db.select().from(game).get()!.status).toBe('SCHEDULED');
  });
  it('blocks an offseason day and week until an explicit dismissal', () => {
    const s = setup('2027-06-20');
    s.db.update(contractYear).set({ guaranteeTriggerDates: ['2027-06-20'] }).run();
    for (const mode of ['day', 'week'] as const) expect(advanceOffseason(s, () => ({ year: 2027, complete: true, unresolvedPickIds: [] }), mode)).toMatchObject({ daysAdvanced: 0, stoppedReason: 'USER_DECISIONS_PENDING' });
    const [due] = syncDeadlineReminders(s, '2027-06-20');
    expect(dismissDeadlineReminder(s, due!.id)).toBe(true);
    expect(syncDeadlineReminders(s, '2027-06-20')).toHaveLength(0);
  });
});
