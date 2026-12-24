import { copyFileSync } from 'node:fs';
import Fastify from 'fastify';
import { buildLeagueCalendar, deriveLeagueFinancials } from '@nba/cba';
import {
  contract, contractYear, deadMoney, freeAgent, inboxMessage, openSaveDb, person, player, rosterSlot, saveMeta, season, team, transactionLedger,
  type SaveHandle,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { simulateDraft } from '../draft/select.js';
import { draftReadiness } from '../draft/service.js';
import { cleanup, fixture, runDraft, tempPath, track } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { registerOffseasonRoutes } from '../offseason/routes.js';
import { rolloverReadiness, startNextSeason } from '../offseason/rollover.js';
import { writeOffseasonSettings } from '../offseason/store.js';
import { SaveReader } from '../save/readModel.js';
import { liveSessionManager } from '../season/liveSession.js';
import { registerRosterRoutes } from './routes.js';
import { owedForYear, proratedEarned, teamWaiveOptions, waiveContract, WaiveError, waivePreview, WAIVER_PERIOD_DAYS } from './waive.js';

afterEach(() => { vi.restoreAllMocks(); cleanup(); });

const USER = 'T05';

/** Rollover-day fixture (as rosterTrim.test.ts): every team at 14 standard contracts on 2027-10-04, before the 2027 rollover. */
function ready(path = ':memory:') {
  const s = fixture({ path, financials: 'scale', secondRound: 'published' });
  runDraft(s);
  for (const r of draftRights(s, 2027).rights.filter(r => r.isUser && r.round === 1)) retainDraftRights(s, { playerId: r.playerId });
  resolveCpuRookieRights(s, 2027);
  const divisions = ['ATLANTIC', 'CENTRAL', 'SOUTHEAST', 'NORTHWEST', 'PACIFIC', 'SOUTHWEST'] as const;
  for (const [i, t] of s.db.select().from(team).all().entries()) {
    s.db.update(team).set({ division: divisions[Math.floor(i / 5)]! }).where(eq(team.id, t.id)).run();
    const n = s.db.select().from(contract).where(eq(contract.teamId, t.id)).all().length;
    for (let j = n; j < 14; j++) addPlayer(s, t.id, `vet-${t.id}-${j}`);
  }
  const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
  writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf } } }));
  advanceOffseason(s, draftReadiness, 'day');
  s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  return s;
}

interface Terms { type?: 'STANDARD' | 'TWO_WAY'; guarantee?: number; salary?: number; years?: number; guaranteeType?: 'FULL' | 'PARTIAL' | 'NONE' }

/** A contract with a 2026 year plus `years` seasons from 2027 (the 2027 guarantee configurable; later years fully guaranteed). */
function addPlayer(s: SaveHandle, teamId: string, id: string, t: Terms = {}) {
  const salary = t.salary ?? 3_000_000;
  const type = t.type ?? 'STANDARD';
  s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type, mechanism: type === 'TWO_WAY' ? 'TWO_WAY_SLOT' : 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  for (const year of [2026, ...Array.from({ length: t.years ?? 1 }, (_, i) => 2027 + i)]) {
    const g = year === 2027 ? (t.guarantee ?? salary) : salary;
    s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId, season: year, baseSalary: salary, capHit: salary, taxHit: salary,
      guaranteeType: year === 2027 && t.guaranteeType ? t.guaranteeType : g === salary ? 'FULL' : g === 0 ? 'NONE' : 'PARTIAL', guaranteeAmount: g,
      optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  }
  s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
}

function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

function expectWaiveError(fn: () => unknown, statusCode: number, code: string) {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(WaiveError);
    expect(error).toMatchObject({ statusCode, code });
    return;
  }
  throw new Error(`expected WaiveError ${code}`);
}

const userBlocker = (s: SaveHandle) => rolloverReadiness(s).blockers.find(b => b.code === 'ROSTER_NOT_SEASON_READY' && b.entityId === USER);

describe('user waive: rollover-day round trip (work-queue Item 8)', { timeout: 120_000 }, () => {
  it('a user at 16 contracts waives a guaranteed player over HTTP, reaches 15, and the dead cap lands in the right seasons', async () => {
    const s = ready();
    addPlayer(s, USER, 'user-ng', { guarantee: 0 });
    addPlayer(s, USER, 'user-long', { years: 2, salary: 5_000_000 });
    expect(userBlocker(s)?.detail).toMatch(/16 standard/);
    const reader = new SaveReader(s);
    const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    const payroll2027 = reader.teamSalaryFor(USER, 2027, lf);

    const app = Fastify(); registerRosterRoutes(app, s); registerOffseasonRoutes(app, s);
    try {
      const options = (await app.inject({ method: 'GET', url: `/api/teams/${USER.toLowerCase()}/waive-options` })).json();
      expect(options.isUserTeam).toBe(true);
      expect(options.players.find((p: { playerId: string }) => p.playerId === 'user-long')).toEqual({ playerId: 'user-long', contractId: 'c-user-long', waivable: true, reason: null });

      const before = snapshot(s);
      const preview = await app.inject({ method: 'GET', url: '/api/contracts/c-user-long/waive-preview' });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({
        contractId: 'c-user-long', teamId: USER, capYear: 2027, totalDeadMoney: 10_000_000,
        deadMoney: [{ season: 2027, amount: 5_000_000, stretched: false }, { season: 2028, amount: 5_000_000, stretched: false }],
        roster: { season: 2027, standardBefore: 16, standardAfter: 15, standardMax: 15 },
        // Oct 4 is after the Aug 31 stretch cutoff: only 2028 stretches, over 3 seasons.
        stretch: { available: true, legal: true, deadMoney: [{ season: 2027, amount: 5_000_000, stretched: false },
          { season: 2028, amount: 1_666_668, stretched: true }, { season: 2029, amount: 1_666_666, stretched: true }, { season: 2030, amount: 1_666_666, stretched: true }] },
      });
      expect(snapshot(s)).toBe(before); // the preview writes nothing

      const posted = await app.inject({ method: 'POST', url: '/api/contracts/c-user-long/waive', payload: {} });
      expect(posted.statusCode).toBe(200);
      expect(posted.json()).toMatchObject({ applied: true, stretched: false, totalDeadMoney: 10_000_000, freeAgentSeason: 2027, roster: { standardAfter: 15 } });

      // Replays are refused cleanly and write nothing.
      const after = snapshot(s);
      const replay = await app.inject({ method: 'POST', url: '/api/contracts/c-user-long/waive', payload: {} });
      expect(replay.statusCode).toBe(409);
      expect(replay.json()).toMatchObject({ code: 'ALREADY_WAIVED' });
      expect(snapshot(s)).toBe(after);

      // Rows: dead money, terminated contract, no slot, unrestricted free agent, ledger, inbox.
      expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'user-long')).all().map(d => [d.teamId, d.season, d.amount, d.isStretched, d.source]))
        .toEqual([[USER, 2027, 5_000_000, false, 'WAIVE'], [USER, 2028, 5_000_000, false, 'WAIVE']]);
      expect(s.db.select().from(contract).where(eq(contract.id, 'c-user-long')).get()!.terminatedDate).toBe('2027-10-04');
      expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'user-long')).get()).toBeUndefined();
      expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'user-long')).get()).toMatchObject({ season: 2027, type: 'UFA', priorTeamId: USER, birdLevel: 'NONE', signedContractId: null });
      expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, 'waive-c-user-long')).get()).toMatchObject({ type: 'WAIVE', teamId: USER, salaryDelta: 0 });
      expect(s.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'waive-c-user-long')).get()!.body).toMatch(/Dead money: \$10\.00M \(2027-28: \$5\.00M; 2028-29: \$5\.00M\)/);
      // A guaranteed waive keeps the payroll: the contract leaves, the same money returns as dead cap.
      expect(reader.teamSalaryFor(USER, 2027, lf)).toBe(payroll2027);
      expect(s.sqlite.pragma('foreign_key_check')).toEqual([]);

      // No longer soft-locked at 16: the user's roster blocker is gone and the season starts.
      expect(userBlocker(s)).toBeUndefined();
      const rolled = await app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: { season: 2026 } });
      expect(rolled.statusCode).toBe(200);
      expect(rolled.json().result.applied).toBe(true);
    } finally { await app.close(); }

    // Financial sheet after the rollover (2027 is now the current season).
    const sheet = new SaveReader(s).capSheet(USER)!;
    expect(sheet.deadMoney.filter(d => d.playerId === 'user-long').map(d => [d.season, d.amount])).toEqual([[2027, 5_000_000], [2028, 5_000_000]]);
    // The waived deal keeps only its 2026 history row; from 2027 on it is carried by dead money alone.
    expect(Object.keys(sheet.rows.find(r => r.playerId === 'user-long')!.hits)).toEqual(['2026']);
    for (const yr of [2027, 2028]) {
      const hits = sheet.rows.reduce((a, r) => a + (r.hits[yr] ?? 0), 0);
      const dead = sheet.deadMoney.filter(d => d.season === yr).reduce((a, d) => a + d.amount, 0);
      expect(dead).toBe(5_000_000);
      expect(sheet.totals[yr]).toBe(hits + dead);
    }
  });

  it('a partial guarantee books only the guaranteed amount; a non-guaranteed waive books none', () => {
    const s = ready();
    addPlayer(s, USER, 'user-pg', { guarantee: 1_000_000 });
    addPlayer(s, USER, 'user-ng', { guarantee: 0 });
    expect(waivePreview(s, 'c-user-pg').years).toEqual([expect.objectContaining({ season: 2027, owed: 1_000_000, basis: 'GUARANTEE', guaranteeType: 'PARTIAL' })]);
    expect(waiveContract(s, 'c-user-pg').deadMoney).toEqual([{ season: 2027, amount: 1_000_000, stretched: false }]);
    const r = waiveContract(s, 'c-user-ng');
    expect(r.totalDeadMoney).toBe(0);
    expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'user-ng')).all()).toEqual([]);
    expect(userBlocker(s)).toBeUndefined();
  });

  it('applies the @nba/cba stretch provision when asked, and refuses it where it cannot apply', () => {
    const s = ready();
    s.db.update(saveMeta).set({ currentDate: '2027-08-15' }).run(); // on or before Aug 31: the current season stretches too
    addPlayer(s, USER, 'user-stretch', { years: 2, salary: 3_000_000 });
    addPlayer(s, USER, 'user-one', { salary: 2_000_000 });
    const p = waivePreview(s, 'c-user-stretch');
    expect(p.stretch.deadMoney).toEqual([2027, 2028, 2029, 2030, 2031].map(season => ({ season, amount: 1_200_000, stretched: true })));
    const r = waiveContract(s, 'c-user-stretch', { stretch: true });
    expect(r.stretched).toBe(true);
    expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'user-stretch')).all().map(d => [d.season, d.amount, d.isStretched]))
      .toEqual([2027, 2028, 2029, 2030, 2031].map(y => [y, 1_200_000, true]));
    s.db.update(saveMeta).set({ currentDate: '2027-09-10' }).run();
    expectWaiveError(() => waiveContract(s, 'c-user-one', { stretch: true }), 422, 'STRETCH_UNAVAILABLE');
    expectWaiveError(() => waiveContract(s, 'c-user-one', { stretch: 'yes' }), 400, 'INVALID_REQUEST');
    expectWaiveError(() => waiveContract(s, 'c-user-one', { force: true }), 400, 'INVALID_REQUEST');
  });

  it('validates ownership, liveness, contract kind and guarantee data before any write', () => {
    const s = ready();
    addPlayer(s, USER, 'user-tw', { type: 'TWO_WAY' });
    addPlayer(s, USER, 'user-broken', { guarantee: 0, guaranteeType: 'PARTIAL' });
    const before = snapshot(s);
    expectWaiveError(() => waiveContract(s, 'c-nope'), 404, 'CONTRACT_NOT_FOUND');
    expectWaiveError(() => waiveContract(s, 'c-vet-T10-1'), 403, 'NOT_USER_CONTRACT');
    expectWaiveError(() => waiveContract(s, 'c-user-tw'), 422, 'TWO_WAY_UNSUPPORTED');
    expectWaiveError(() => waiveContract(s, 'c-user-broken'), 422, 'GUARANTEE_DATA_MISSING');
    expectWaiveError(() => waivePreview(s, 'c-user-broken'), 422, 'GUARANTEE_DATA_MISSING');
    expectWaiveError(() => waiveContract(s, '../etc'), 400, 'INVALID_REQUEST');
    s.db.update(contract).set({ terminatedDate: '2027-09-01' }).where(eq(contract.id, 'c-vet-T05-0')).run();
    expectWaiveError(() => waiveContract(s, 'c-vet-T05-0'), 409, 'CONTRACT_NOT_LIVE');
    s.db.update(contract).set({ terminatedDate: null }).where(eq(contract.id, 'c-vet-T05-0')).run();
    expect(snapshot(s)).toBe(before);
    const opts = teamWaiveOptions(s, USER)!;
    expect(opts.players.find(p => p.playerId === 'user-broken')).toMatchObject({ waivable: false, reason: expect.stringMatching(/partially guaranteed without a partial amount/) });
    expect(teamWaiveOptions(s, 'T10')).toEqual({ teamId: 'T10', isUserTeam: false, players: [] });
  });

  it('respects the live-game lock', () => {
    const s = ready();
    addPlayer(s, USER, 'user-x');
    vi.spyOn(liveSessionManager, 'getActiveSession').mockReturnValue({ gameId: 'g1' } as ReturnType<typeof liveSessionManager.getActiveSession>);
    expectWaiveError(() => waiveContract(s, 'c-user-x'), 409, 'LIVE_GAME_ACTIVE');
  });

  it.each(['dead_money', 'inbox_message', 'transaction_ledger'])('rolls the whole waive back on an injected %s failure', table => {
    const s = ready();
    addPlayer(s, USER, 'user-long', { years: 2 });
    const before = snapshot(s);
    s.sqlite.exec(`CREATE TRIGGER fail_waive BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'waive injection'); END`);
    expect(() => waiveContract(s, 'c-user-long')).toThrow('waive injection');
    s.sqlite.exec('DROP TRIGGER fail_waive');
    expect(snapshot(s)).toBe(before);
    expect(waiveContract(s, 'c-user-long').applied).toBe(true);
  });

  it('maps a held writer to SAVE_BUSY, then survives reopen and a backup restore', () => {
    const path = tempPath(); const backup = tempPath();
    let s = ready(path);
    addPlayer(s, USER, 'user-long', { years: 2 });
    s.sqlite.prepare('VACUUM INTO ?').run(backup);
    const before = snapshot(s);
    const other = track(openSaveDb(path)); other.sqlite.pragma('busy_timeout = 0');
    s.sqlite.exec('BEGIN IMMEDIATE');
    expectWaiveError(() => waiveContract(other, 'c-user-long'), 503, 'SAVE_BUSY');
    s.sqlite.exec('ROLLBACK');
    expect(snapshot(s)).toBe(before);

    expect(waiveContract(other, 'c-user-long').applied).toBe(true);
    other.close(); s.close();
    s = track(openSaveDb(path));
    expect(s.db.select().from(contract).where(eq(contract.id, 'c-user-long')).get()!.terminatedDate).toBe('2027-10-04');
    expectWaiveError(() => waiveContract(s, 'c-user-long'), 409, 'ALREADY_WAIVED');
    s.close();
    copyFileSync(backup, path);
    s = track(openSaveDb(path));
    expect(s.db.select().from(contract).where(eq(contract.id, 'c-user-long')).get()!.terminatedDate).toBeNull();
    expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'user-long')).all()).toEqual([]);
    expect(waiveContract(s, 'c-user-long').totalDeadMoney).toBe(6_000_000);
  });
});

describe('user waive: draft window (work-queue Item 8)', { timeout: 60_000 }, () => {
  it('is open before the first pick, locked while the draft is under way, and refuses an expiring deal', () => {
    const s = fixture({ financials: 'scale', secondRound: 'published' }); // 2027-06-20, draft open, no pick made
    addPlayer(s, USER, 'user-next', { years: 1 });
    addPlayer(s, USER, 'user-exp', { years: 0 });
    // June is still cap year 2026: its season charge stays (fully guaranteed after Jan 7), and 2027 is owed too.
    expect(waivePreview(s, 'c-user-next')).toMatchObject({ capYear: 2026, deadMoney: [{ season: 2026, amount: 3_000_000, stretched: false }, { season: 2027, amount: 3_000_000, stretched: false }] });
    expectWaiveError(() => waivePreview(s, 'c-user-exp'), 422, 'CONTRACT_EXPIRING');
    expect(simulateDraft(s, 'to-user').stoppedReason).toBe('USER_ON_CLOCK');
    expectWaiveError(() => waiveContract(s, 'c-user-next'), 409, 'DRAFT_IN_PROGRESS');
  });
});

describe('in-season dead money rules', () => {
  const cal = buildLeagueCalendar(2026);
  const k = cal.keyDates;
  const year = (over: Partial<typeof contractYear.$inferSelect> = {}) => ({ id: 'y', contractId: 'c', teamId: 'T', season: 2026, baseSalary: 1_740_000, capHit: 1_740_000,
    taxHit: 1_740_000, guaranteeType: 'NONE', guaranteeAmount: 0, guaranteeTriggerDates: null, optionType: 'NONE', optionDeadline: null, optionExercised: null,
    likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false, leagueReimbursement: null, ...over }) as typeof contractYear.$inferSelect;

  it('prorates earned salary through waiver clearance between opening night and Jan 7', () => {
    const total = Math.round((Date.parse(k.regularSeasonEnd) - Date.parse(k.regularSeasonStart)) / 86_400_000) + 1;
    expect(WAIVER_PERIOD_DAYS).toBe(2);
    expect(proratedEarned(total * 1000, k.regularSeasonStart, cal)).toBe(3 * 1000);
    expect(proratedEarned(1_000_000, '2026-08-01', cal)).toBe(0);
    expect(proratedEarned(1_000_000, k.regularSeasonEnd, cal)).toBe(1_000_000);
    const nov = owedForYear(year(), '2026-11-20', 2026, cal);
    expect(nov.basis).toBe('PRORATED_EARNED');
    expect(nov.owed).toBe(proratedEarned(1_740_000, '2026-11-20', cal));
    // A partial guarantee above what has been earned still counts in full.
    expect(owedForYear(year({ guaranteeType: 'PARTIAL', guaranteeAmount: 1_500_000 }), '2026-11-20', 2026, cal)).toEqual({ owed: 1_500_000, basis: 'GUARANTEE' });
  });

  it('charges the full salary after the waive-for-guarantee date, and the stored guarantee before opening night and for later seasons', () => {
    expect(owedForYear(year(), '2027-01-08', 2026, cal)).toEqual({ owed: 1_740_000, basis: 'FULL_AFTER_GUARANTEE_DATE' });
    expect(owedForYear(year(), '2026-10-01', 2026, cal)).toEqual({ owed: 0, basis: 'GUARANTEE' });
    expect(owedForYear(year({ season: 2027 }), '2027-01-08', 2026, cal)).toEqual({ owed: 0, basis: 'GUARANTEE' });
    expect(owedForYear(year({ season: 2027, optionType: 'TEAM', guaranteeType: 'FULL', guaranteeAmount: 1_740_000 }), '2026-11-20', 2026, cal))
      .toEqual({ owed: 0, basis: 'TEAM_OPTION_UNDECIDED' });
    expect(owedForYear(year({ season: 2027, optionType: 'TEAM', optionExercised: true }), '2026-11-20', 2026, cal)).toEqual({ owed: 1_740_000, basis: 'OPTION_EXERCISED' });
  });
});
