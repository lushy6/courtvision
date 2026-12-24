import { afterEach, expect, it } from 'vitest';
import { capException, openSaveDb, saveMeta, season } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { cleanup, fixture, insertFinancials } from '../draft/testFixture.js';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { captureExceptionProrationBalances, exceptionProrationEvidence } from './exceptionProration.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { advance } from '../season/loop.js';

afterEach(cleanup);

it('captures actual January 10 unused balances once, before later usage, with exact rollback', () => {
  const s = fixture(); insertFinancials(s, 2026, []);
  const lf = nextSeasonFinancials(s, 2026)!.lf;
  s.db.update(saveMeta).set({ currentDate: '2027-01-10' }).run();
  s.db.insert(capException).values({ id: 'mle-test', teamId: 'T05', type: 'NT_MLE', season: 2026, originalAmount: lf.ntMLE,
    remainingAmount: lf.ntMLE - 1_000_000, createdDate: '2026-07-01', hardCapOnUse: 'APRON1', usedBy: [] }).run();
  expect(exceptionProrationEvidence(s, 'T05', 2026)).toBeUndefined();
  expect(() => s.sqlite.transaction(() => { captureExceptionProrationBalances(s, 2026, '2027-01-10'); throw new Error('rollback'); }).immediate()).toThrow('rollback');
  expect(exceptionProrationEvidence(s, 'T05', 2026)).toBeUndefined();
  expect(s.sqlite.transaction(() => captureExceptionProrationBalances(s, 2026, '2027-01-10')).immediate()).toBe(true);
  expect(exceptionProrationEvidence(s, 'T05', 2026)?.NT_MLE).toBe(lf.ntMLE - 1_000_000);
  s.db.update(capException).set({ remainingAmount: lf.ntMLE - 2_000_000 }).where(eq(capException.id, 'mle-test')).run();
  const before = s.sqlite.serialize();
  expect(s.sqlite.transaction(() => captureExceptionProrationBalances(s, 2026, '2027-01-10')).immediate()).toBe(false);
  expect(exceptionProrationEvidence(s, 'T05', 2026)?.NT_MLE).toBe(lf.ntMLE - 1_000_000);
  expect(teamSigningState(s, 'T05', 2025).exceptionUnusedOnJan10?.NT_MLE).toBe(lf.ntMLE - 1_000_000);
  expect(s.sqlite.serialize()).toEqual(before);
  const reopened = openSaveDb(s.sqlite.serialize());
  try { expect(exceptionProrationEvidence(reopened, 'T05', 2026)?.NT_MLE).toBe(lf.ntMLE - 1_000_000); }
  finally { reopened.close(); }
});

it('never reconstructs a missing January 10 balance from a later date', () => {
  const s = fixture();
  expect(s.sqlite.transaction(() => captureExceptionProrationBalances(s, 2026, '2027-01-11')).immediate()).toBe(false);
  expect(exceptionProrationEvidence(s, 'T05', 2026)).toBeUndefined();
  s.db.update(saveMeta).set({ currentDate: '2027-01-11' }).run();
  expect(s.sqlite.transaction(() => captureExceptionProrationBalances(s, 2026, '2027-01-10')).immediate()).toBe(false);
});

it('captures the January 10 boundary during a week advance with the actual processed date', () => {
  const s = fixture({ open: false }); insertFinancials(s, 2026, []);
  s.db.update(saveMeta).set({ currentDate: '2027-01-09', userTeamId: null }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_PRE_DEADLINE' }).run();
  const result = advance(s, 'week');
  expect(result.to).toBe('2027-01-16');
  expect(exceptionProrationEvidence(s, 'T05', 2026)?.NT_MLE).toBe(nextSeasonFinancials(s, 2026)!.lf.ntMLE);
});
