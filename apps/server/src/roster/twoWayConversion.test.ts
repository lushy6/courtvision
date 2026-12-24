import { existsSync, readFileSync } from 'node:fs';
import type { LeagueFile } from '@nba/league-import';
import { capException, contract, contractYear, offerSheet, owner, rosterSlot, saveMeta, teamSeasonSnapshot } from '@nba/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { ensureSchedule } from '../season/loop.js';
import { requireActiveListLeague } from '../season/activeListsTestGate.js';
import { conversionPreview, convertTwoWay } from './twoWayConversion.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';

const hasLeague = existsSync(DEFAULT_LEAGUE);
requireActiveListLeague(hasLeague);

describe.skipIf(!hasLeague)('Task 4A current-cap-year conversion books', () => {
  it('blocks a BELOW_TAX conversion in preview and commit and invalidates a formerly allowed preview', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(':memory:', league, { name: 'conversion-owner', saveSeed: 52, userTeamId: 'BOS' });
    try {
      ensureSchedule(s);
      ensureFranchiseOwners(s);
      s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000 }).where(eq(owner.teamId, 'BOS')).run();
      const date = s.db.select().from(saveMeta).get()!.currentDate;
      const tw = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), eq(contract.type, 'TWO_WAY'), isNull(contract.terminatedDate))).get()!;
      const standards = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), sql`${contract.type} != 'TWO_WAY'`, isNull(contract.terminatedDate))).all();
      const released = standards.at(-1)!;
      s.db.update(contract).set({ terminatedDate: date }).where(eq(contract.id, released.id)).run();
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, released.playerId)).run();
      const initial = conversionPreview(s, tw.id);
      const year = s.db.select().from(contractYear).where(and(eq(contractYear.contractId, standards[0]!.id), eq(contractYear.season, 2026))).get()!;
      const salary = year.baseSalary + initial.payroll.tax - initial.payroll.teamSalaryBefore - 100_000;
      s.db.update(contractYear).set({ baseSalary: salary, capHit: salary }).where(eq(contractYear.id, year.id)).run();
      const allowed = conversionPreview(s, tw.id);
      expect(allowed.quote.ok).toBe(true);
      expect(allowed.payroll.teamSalaryAfter).toBeGreaterThan(allowed.payroll.tax);
      s.db.update(owner).set({ spendingAuthority: 'BELOW_TAX' }).where(eq(owner.teamId, 'BOS')).run();
      const blocked = conversionPreview(s, tw.id);
      expect(blocked.quote.ok).toBe(false);
      expect(blocked.quote.blockers).toEqual([expect.objectContaining({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED' })]);
      const command = { contractId: tw.id, expectedVersion: allowed.expectedVersion, idempotencyKey: 'owner-conversion', mode: 'UNILATERAL' };
      const before = s.sqlite.serialize();
      expect(() => convertTwoWay(s, tw.id, command)).toThrowError(expect.objectContaining({ code: 'STALE_VERSION' }));
      expect(() => convertTwoWay(s, tw.id, { ...command, expectedVersion: blocked.expectedVersion })).toThrowError(expect.objectContaining({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED' }));
      expect(s.sqlite.serialize()).toEqual(before);
    } finally { s.close(); }
  });
  it.each(['snapshot', 'used exception', 'pending sheet'] as const)('refuses a conversion at the current hard cap from %s with 422 HARD_CAP_EXCEEDED', async (source) => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = createSaveFromLeague(':memory:', league, { name: 'conversion-books', saveSeed: 52, userTeamId: 'BOS' });
    ensureSchedule(s);
    const app = buildApp(s);
    try {
      const date = s.db.select().from(saveMeta).get()!.currentDate;
      const tw = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), eq(contract.type, 'TWO_WAY'), isNull(contract.terminatedDate))).get()!;
      const standards = s.db.select().from(contract).where(and(eq(contract.teamId, 'BOS'), sql`${contract.type} != 'TWO_WAY'`, isNull(contract.terminatedDate))).all();
      const released = standards.at(-1)!;
      s.db.update(contract).set({ terminatedDate: date }).where(eq(contract.id, released.id)).run();
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, released.playerId)).run();
      const hardCapLevel = source === 'snapshot' ? 'APRON1' as const : 'NONE' as const;
      s.db.insert(teamSeasonSnapshot).values({
        id: 'review-current-snapshot', teamId: 'BOS', season: 2026, hardCapLevel,
        usedRoomThisSeason: false, isRepeater: false, apron2Above: false,
      }).onConflictDoUpdate({ target: [teamSeasonSnapshot.teamId, teamSeasonSnapshot.season], set: { hardCapLevel } }).run();
      s.db.delete(capException).where(and(eq(capException.teamId, 'BOS'), eq(capException.season, 2026))).run();
      const before = conversionPreview(s, tw.id);
      const firstYear = s.db.select().from(contractYear).where(and(eq(contractYear.contractId, standards[0]!.id), eq(contractYear.season, 2026))).get()!;
      // Leave one dollar of headroom: only the conversion (or its outstanding reservation) exceeds it.
      const salary = firstYear.baseSalary + before.payroll.apron1 - before.payroll.teamSalaryBefore - 1;
      s.db.update(contractYear).set({ baseSalary: salary, capHit: salary }).where(eq(contractYear.id, firstYear.id)).run();
      if (source === 'used exception') s.db.insert(capException).values({
        id: 'review-used-exception', teamId: 'BOS', season: 2026, type: 'NT_MLE', originalAmount: 10_000_000,
        remainingAmount: 9_000_000, hardCapOnUse: 'APRON1', usedBy: [standards[0]!.id], createdDate: date,
      }).run();
      if (source === 'pending sheet') s.db.insert(offerSheet).values({
        id: 'review-pending-sheet', playerId: released.playerId, offeringTeamId: 'BOS', priorTeamId: 'NYK',
        terms: { type: 'STANDARD', mechanism: 'NT_MLE', years: [{ season: 2026, baseSalary: 1_000_000, guaranteeAmount: 1_000_000, optionType: 'NONE' }] },
        signedDate: date, matchDeadline: date, arenasProvision: false, status: 'PENDING',
      }).run();
      const p = conversionPreview(s, tw.id);
      expect(p.payroll.hardCap).toBe('APRON1');
      expect(p.payroll.teamSalaryBefore).toBe(p.payroll.apron1 - 1 + (source === 'pending sheet' ? 1_000_000 : 0));
      expect(p.quote.blockers.map(b => b.code)).toEqual(['HARD_CAP_EXCEEDED']);
      const res = await app.inject({ method: 'POST', url: `/api/contracts/${tw.id}/two-way-conversion`, payload: {
        contractId: tw.id, expectedVersion: p.expectedVersion, idempotencyKey: 'review-hard-cap', mode: 'UNILATERAL',
      } });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ code: 'HARD_CAP_EXCEEDED' });
      expect(s.db.select().from(contract).where(eq(contract.id, tw.id)).get()!.terminatedDate).toBeNull();
    } finally { await app.close(); s.close(); }
  });
});
