import { readFileSync } from 'node:fs';
import { buildLeagueCalendar } from '@nba/cba';
import { addDays, deriveSeed, type IsoDate } from '@nba/core';
import { contract, contractYear, freeAgent, person, player, rosterSlot, saveMeta, teamSeasonSnapshot, teamStrategyState, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { SaveReader } from '../save/readModel.js';
import { ensureSchedule } from '../season/loop.js';
import { runCpuRosterDay } from './cpuRoster.js';

const cal = buildLeagueCalendar(2026);
function fixture() {
  const s = createSaveFromLeague(':memory:', JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'CPU roster', saveSeed: 41, userTeamId: 'BOS' });
  ensureSchedule(s);
  return s;
}
const run = (s: SaveHandle, date: IsoDate) => s.sqlite.transaction(() => runCpuRosterDay(s, date)).immediate();
const live = (s: SaveHandle) => s.db.select().from(contract).where(and(eq(contract.teamId, 'WAS'), isNull(contract.terminatedDate))).all();

describe('CPU two-way promotion through shared conversion rules', () => {
  it.each(['eligible', 'full roster', 'low value', 'hard cap', 'user team'] as const)('%s', mode => {
    const s = fixture();
    try {
      const tw = live(s).find(c => c.type === 'TWO_WAY')!;
      s.db.update(player).set({ overallOffset: mode === 'low value' ? -80 : 80 }).where(eq(player.personId, tw.playerId)).run();
      if (mode !== 'full roster') {
        const cut = live(s).find(c => c.type !== 'TWO_WAY')!;
        s.db.update(contract).set({ terminatedDate: cal.keyDates.waiveForGuarantee }).where(eq(contract.id, cut.id)).run();
        s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, cut.playerId)).run();
      }
      if (mode === 'hard cap') {
        s.db.update(teamSeasonSnapshot).set({ hardCapLevel: 'APRON1' }).where(and(eq(teamSeasonSnapshot.teamId, 'WAS'), eq(teamSeasonSnapshot.season, 2026))).run();
        const c = live(s).find(c => c.type !== 'TWO_WAY')!;
        s.db.update(contractYear).set({ baseSalary: 400_000_000, capHit: 400_000_000 }).where(and(eq(contractYear.contractId, c.id), eq(contractYear.season, 2026))).run();
      }
      if (mode === 'user team') s.db.update(saveMeta).set({ userTeamId: 'WAS' }).run();
      const meta = s.db.select().from(saveMeta).get()!;
      const r = run(s, cal.keyDates.waiveForGuarantee);
      expect(r.conversions.includes(tw.playerId)).toBe(mode === 'eligible');
      expect(s.db.select().from(saveMeta).get()).toEqual(meta); // Explicit day clock never impersonates the user.
      if (mode === 'eligible') {
        const row = s.db.select().from(transactionLedger).where(eq(transactionLedger.id, `convert-${tw.id}`)).get()!;
        expect(row).toMatchObject({ type: 'CONVERT_TWO_WAY', date: cal.keyDates.waiveForGuarantee, teamId: 'WAS' });
        expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, tw.playerId)).get()?.slotType).toBe('STANDARD');
        expect(run(s, cal.keyDates.waiveForGuarantee).conversions).not.toContain(tw.playerId);
      }
    } finally { s.close(); }
  });
});

describe('CPU veteran buyout through shared waiver rules', () => {
  it.each(['eligible', 'low value rotation', 'valuable starter', 'contender', 'young', 'cheap', 'before deadline', 'bad guarantee', 'user team'] as const)('%s', mode => {
    const s = fixture();
    try {
      const vet = live(s).find(c => c.type === 'STANDARD')!;
      s.db.update(player).set({ overallOffset: -80 }).where(eq(player.personId, vet.playerId)).run();
      if (mode === 'low value rotation') {
        const others = live(s).filter(c => c.playerId !== vet.playerId);
        for (const [i, c] of others.entries()) {
          s.db.update(player).set({ overallOffset: i < 3 ? 80 : -80 }).where(eq(player.personId, c.playerId)).run();
          s.db.update(person).set({ birthDate: '2002-01-01' }).where(eq(person.id, c.playerId)).run(); // only the test veteran is a buyout candidate
        }
        const overall = new SaveReader(s).ratings([vet.playerId]).get(vet.playerId)!.overall;
        s.db.update(player).set({ overallOffset: -80 + 75 - overall }).where(eq(player.personId, vet.playerId)).run();
      }
      if (mode === 'valuable starter') s.db.update(player).set({ overallOffset: 80 }).where(eq(player.personId, vet.playerId)).run();
      s.db.update(person).set({ birthDate: mode === 'young' ? '2002-01-01' : '1991-01-01' }).where(eq(person.id, vet.playerId)).run();
      s.db.update(contractYear).set({ baseSalary: mode === 'cheap' ? 1_000_000 : 20_000_000, capHit: 20_000_000, guaranteeType: 'FULL', guaranteeAmount: mode === 'bad guarantee' ? 0 : 20_000_000, optionType: 'NONE' }).where(eq(contractYear.contractId, vet.id)).run();
      const date = mode === 'before deadline' ? cal.keyDates.tradeDeadline : addDays(cal.keyDates.tradeDeadline, 1 + deriveSeed(41, 'cpu-buyout-review', 2026, 'WAS') % 21);
      s.db.delete(teamStrategyState).where(eq(teamStrategyState.teamId, 'WAS')).run();
      s.db.insert(teamStrategyState).values({ id: 'cpu-test-rebuild', teamId: 'WAS', season: 2026, phase: 'REGULAR_SEASON_POST_DEADLINE', date,
        direction: mode === 'contender' ? 'CONTENDER' : 'REBUILD', scores: {}, talentWins: 20, titleOdds: 0, coreAge: 25, youngCoreValue: 1, pickCapital: 1,
        apron2Pressure: 0, starDisgruntled: false, ownerMandateWin: false, ownerMandateCut: false, retoolNotRebuild: false }).run();
      if (mode === 'user team') s.db.update(saveMeta).set({ userTeamId: 'WAS' }).run();
      const r = run(s, date);
      expect(r.buyouts.includes(vet.playerId)).toBe(mode === 'eligible' || mode === 'low value rotation');
      if (mode === 'eligible' || mode === 'low value rotation') {
        expect(s.db.select().from(contract).where(eq(contract.id, vet.id)).get()?.terminatedDate).toBe(date);
        expect(s.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, vet.playerId), eq(freeAgent.season, 2026))).get()).toMatchObject({ type: 'UFA', signedContractId: null });
        expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, `waive-${vet.id}`)).get()).toMatchObject({ type: 'BUYOUT', date, phase: 'REGULAR_SEASON_POST_DEADLINE' });
        expect(run(s, date).buyouts).not.toContain(vet.playerId);
      }
    } finally { s.close(); }
  });
});
