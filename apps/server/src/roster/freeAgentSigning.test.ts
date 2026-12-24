import { contract, contractYear, freeAgent, openSaveDb, person, player, playerAttributes, rosterSlot, saveMeta, season, team, type SaveHandle } from '@nba/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { cleanup, fixture, runDraft, tempPath, track } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { draftReadiness } from '../draft/service.js';
import { startNextSeason } from '../offseason/rollover.js';
import { writeOffseasonSettings } from '../offseason/store.js';
import { buildLeagueCalendar, deriveLeagueFinancials } from '@nba/cba';
import { diffDays } from '@nba/core';
import { freeAgentMarketView, FreeAgentSigningError, previewFreeAgentSigning, signFreeAgent } from './freeAgentSigning.js';

afterEach(cleanup);

/** Rolled-over save with one unsigned veteran free agent left on the market. */
function rolledOver(path: string) {
  const s = fixture({ path, financials: 'scale', secondRound: 'published' });
  runDraft(s);
  for (const r of draftRights(s, 2027).rights.filter(r => r.isUser && r.round === 1)) retainDraftRights(s, { playerId: r.playerId });
  resolveCpuRookieRights(s, 2027);
  expect(draftReadiness(s, 2027).complete).toBe(true);
  const divisions = ['ATLANTIC', 'CENTRAL', 'SOUTHEAST', 'NORTHWEST', 'PACIFIC', 'SOUTHWEST'] as const;
  for (const [i, t] of s.db.select().from(team).all().entries()) {
    s.db.update(team).set({ division: divisions[Math.floor(i / 5)]! }).where(eq(team.id, t.id)).run();
    const n = s.db.select().from(contract).where(eq(contract.teamId, t.id)).all().length;
    for (let j = n; j < 14; j++) {
      const id = `vet-${t.id}-${j}`;
      s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
      s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
      s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId: t.id, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
        tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
      for (const year of [2026, 2027]) s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId: t.id, season: year, baseSalary: 3_000_000,
        capHit: 3_000_000, taxHit: 3_000_000, guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
      s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId: t.id, slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
    }
  }
  const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
  writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf } } }));
  s.db.insert(person).values({ id: 'leftover-vet', firstName: 'Leftover', lastName: 'Vet', birthDate: '1999-01-01', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'leftover-vet', positions: ['SF'], yos: 4, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(freeAgent).values({ id: 'fa-2027-leftover-vet', playerId: 'leftover-vet', season: 2027, type: 'UFA', birdLevel: 'NONE' }).run();
  advanceOffseason(s, draftReadiness, 'day');
  s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  return s;
}

describe('free-agent market after rollover', { timeout: 120_000 }, () => {
  it('previews and commits a midseason minimum at the actual dated pay and cap charge', () => {
    const s = rolledOver(tempPath());
    expect(startNextSeason(s, { season: 2026 }).applied).toBe(true);
    s.db.update(saveMeta).set({ currentDate: '2028-01-15' }).run();
    const row = freeAgentMarketView(s).players.find(p => p.playerId === 'leftover-vet')!;
    const terms = { mechanism: 'MINIMUM', years: 1, firstYearSalary: row.minimumSalary, raisePct: 0 };
    const before = s.sqlite.serialize();
    const preview = previewFreeAgentSigning(s, row.playerId, terms);
    expect(s.sqlite.serialize()).toEqual(before);
    const k = buildLeagueCalendar(2027).keyDates;
    const factor = (diffDays('2028-01-15', k.regularSeasonEnd) + 1) / (diffDays(k.regularSeasonStart, k.regularSeasonEnd) + 1);
    expect(preview.terms.salaries[0]).toBe(Math.round(row.minimumSalary * factor));
    expect(preview.submittable).toBe(true);
    const result = signFreeAgent(s, row.playerId, terms);
    const y = s.db.select().from(contractYear).where(eq(contractYear.contractId, result.contractId)).get()!;
    expect(y.baseSalary).toBe(preview.terms.salaries[0]);
    expect(y.guaranteeAmount).toBe(y.baseSalary);
    expect(y.isReimbursedMin).toBe(true);
    expect(y.leagueReimbursement).toBe(y.baseSalary - y.capHit);
    expect(y.capHit).toBeLessThan(y.baseSalary);
    expect(() => signFreeAgent(s, row.playerId, terms)).toThrow(/already/i);
  });
  it('discovers a rated unsigned veteran without a listing without mutating reads or promoting unrated stubs', () => {
    const path = tempPath();
    const s = rolledOver(path);
    expect(startNextSeason(s, { season: 2026 }).applied).toBe(true);
    s.db.delete(freeAgent).where(eq(freeAgent.playerId, 'leftover-vet')).run();
    const source = s.db.select().from(playerAttributes).get()!;
    const attrs = s.db.select().from(playerAttributes).where(eq(playerAttributes.playerId, source.playerId)).all();
    s.db.insert(playerAttributes).values(attrs.map(a => ({ ...a, playerId: 'leftover-vet', current: 35, potential: 35 }))).run();
    for (const [id, yos, retiredSeason] of [['unrated-vet', 4, null], ['rights-rookie', 0, null], ['retired-vet', 4, 2026], ['contract-vet', 4, null], ['restricted-vet', 4, null], ['expired-short-vet', 4, null]] as const) {
      s.db.insert(person).values({ id, firstName: id, lastName: 'Test', birthDate: '1999-01-01', nationality: [], kind: 'PLAYER' }).run();
      s.db.insert(player).values({ personId: id, positions: ['SF'], yos, retiredSeason, injuryStatus: 'HEALTHY', noTradeClause: false }).run();
      if (id !== 'unrated-vet') s.db.insert(playerAttributes).values(attrs.map(a => ({ ...a, playerId: id }))).run();
    }
    const signed = s.db.select().from(contract).get()!;
    s.db.insert(contract).values({ ...signed, id: 'unrostered-live-contract', playerId: 'contract-vet', terminatedDate: null, termEnd: null }).run();
    s.db.insert(contractYear).values({ ...s.db.select().from(contractYear).get()!, id: 'unrostered-live-year', contractId: 'unrostered-live-contract', season: 2027 }).run();
    s.db.insert(contract).values({ ...signed, id: 'expired-short-contract', playerId: 'expired-short-vet', type: 'HARDSHIP_TEN_DAY',
      signedDate: '2027-09-24', termEnd: '2027-10-03', terminatedDate: null }).run();
    s.db.insert(contractYear).values({ ...s.db.select().from(contractYear).get()!, id: 'expired-short-year', contractId: 'expired-short-contract', season: 2027 }).run();
    // A CPU/other signing path may leave the old listing unlinked. Live player
    // status must win over that stale row, even without a roster-slot record.
    s.db.insert(freeAgent).values(['contract-vet', 'retired-vet'].map(playerId => ({
      id: `stale-listing-${playerId}`, playerId, season: 2027, type: 'UFA' as const, birdLevel: 'NONE' as const,
    }))).run();
    s.db.insert(freeAgent).values({ id: 'older-rfa', playerId: 'restricted-vet', season: 2026, type: 'RFA', birdLevel: 'NONE' }).run();
    const before = s.sqlite.serialize();
    const view = freeAgentMarketView(s);
    expect(view).toHaveProperty('offensiveScheme');
    const fit = view.players.find(p => p.playerId === 'leftover-vet')?.schemeFit;
    expect(fit).toBeGreaterThanOrEqual(1);
    expect(fit).toBeLessThanOrEqual(5);
    expect(view.open && view.players.some(p => p.playerId === 'leftover-vet')).toBe(true);
    for (const id of ['unrated-vet', 'rights-rookie', 'retired-vet', 'contract-vet', 'restricted-vet']) {
      expect(view.players.some(p => p.playerId === id)).toBe(false);
      const preview = () => previewFreeAgentSigning(s, id, { mechanism: 'MINIMUM', years: 1, firstYearSalary: 3_000_000, raisePct: 0 });
      if (id === 'contract-vet' || id === 'retired-vet') expect(preview().submittable).toBe(false);
      else expect(preview).toThrow(/not on/);
    }
    expect(s.sqlite.serialize()).toEqual(before);
    expect(view.players.some(p => p.playerId === 'expired-short-vet')).toBe(true);
    const expiredPreview = previewFreeAgentSigning(s, 'expired-short-vet', { mechanism: 'MINIMUM', years: 1, firstYearSalary: 3_000_000, raisePct: 0 });
    expect(expiredPreview.blockers.map(b => b.code)).not.toContain('ALREADY_SIGNED');
    const row = view.players.find(p => p.playerId === 'leftover-vet')!;
    const terms = { mechanism: 'MINIMUM', years: 1, firstYearSalary: row.minimumSalary, raisePct: 0 };
    expect(previewFreeAgentSigning(s, row.playerId, terms).submittable).toBe(true);
    expect(s.sqlite.serialize()).toEqual(before);
    signFreeAgent(s, row.playerId, terms);
    expect(s.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, row.playerId), eq(freeAgent.season, 2027))).get()?.signedContractId).toBeTruthy();
    expect(() => signFreeAgent(s, row.playerId, terms)).toThrow(/already/i);
    s.close();
    const restored = track(openSaveDb(path));
    expect(freeAgentMarketView(restored).players.some(p => p.playerId === row.playerId)).toBe(false);
  });
  it('keeps an unsigned player on the market across rollover and reload, and signs him through the legal path', () => {
    const path = tempPath();
    let s: SaveHandle = rolledOver(path);
    expect(startNextSeason(s, { season: 2026 }).applied).toBe(true);
    let view = freeAgentMarketView(s);
    expect(view.open).toBe(true);
    const row = view.open ? view.players.find(p => p.playerId === 'leftover-vet') : undefined;
    expect(row, 'unsigned player stays listed after rollover').toBeDefined();

    s.sqlite.close();
    s = track(openSaveDb(path));
    view = freeAgentMarketView(s);
    expect(view.open && view.players.some(p => p.playerId === 'leftover-vet')).toBe(true);

    const userTeam = s.db.select().from(saveMeta).get()!.userTeamId!;
    const before = s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, userTeam)).all().length;
    const body = { mechanism: 'MINIMUM', years: 1, firstYearSalary: row!.minimumSalary, raisePct: 0 };
    const preview = previewFreeAgentSigning(s, 'leftover-vet', body);
    expect(preview.blockers).toEqual([]);
    expect(preview.submittable).toBe(true);
    const signed = signFreeAgent(s, 'leftover-vet', body);
    expect(signed.applied).toBe(true);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, userTeam)).all().length).toBe(before + 1);
    expect(s.db.select().from(contract).where(and(eq(contract.playerId, 'leftover-vet'), isNull(contract.terminatedDate))).all()).toHaveLength(1);
    const after = freeAgentMarketView(s);
    expect(after.open && after.players.some(p => p.playerId === 'leftover-vet')).toBe(false);
    expect(() => signFreeAgent(s, 'leftover-vet', body)).toThrow(/already/i);
  });
});
