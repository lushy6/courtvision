import { afterEach, expect, it, vi } from 'vitest';
import { capHold, contract, contractYear, deadMoney, freeAgent, game, owner, person, player, rosterSlot, saveMeta, season, transactionLedger } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { cleanup, fixture, insertFinancials, openDraft, testRookieScale } from '../draft/testFixture.js';
import { advanceOffseason } from '../offseason/calendar.js';
import { offseasonView } from '../offseason/service.js';
import { offseasonSettings, writeOffseasonSettings } from '../offseason/store.js';
import { conversionPreview, convertTwoWay } from './twoWayConversion.js';
import { waiveContract, buyoutContract, buyoutPreview } from './waive.js';
import { waivedSigningEvidence } from './waivedEvidence.js';
import { signWaivedPlayer } from './waivedSigning.js';
import { nextSeasonFinancials } from '../offseason/financials.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import Fastify from 'fastify';
import { registerRosterRoutes } from './routes.js';
import { dayFacts, waiverPostseasonStatus } from '../season/activeLists.js';
import { buildLeagueCalendar, minSalary } from '@nba/cba';
import { diffDays } from '@nba/core';

afterEach(cleanup);

it('books a dated waived-player minimum with actual pay, guarantee, veteran cap charge and reimbursement', () => {
  const s = waivedFixture();
  const date = '2027-03-02';
  s.db.update(saveMeta).set({ currentDate: date }).run();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  const result = signWaivedPlayer(s, 'vet');
  const y = s.db.select().from(contractYear).where(eq(contractYear.contractId, result.contractId)).get()!;
  const lf = nextSeasonFinancials(s, 2026)!.lf, cal = buildLeagueCalendar(2026).keyDates;
  const factor = (diffDays(date, cal.regularSeasonEnd) + 1) / (diffDays(cal.regularSeasonStart, cal.regularSeasonEnd) + 1);
  const yos = s.db.select().from(player).where(eq(player.personId, 'vet')).get()!.yos;
  const pay = Math.round(minSalary(yos, lf) * factor), charge = Math.round(minSalary(2, lf) * factor);
  expect(result.salary).toBe(pay);
  expect(y).toMatchObject({ baseSalary: pay, guaranteeAmount: pay, capHit: charge, taxHit: charge, isReimbursedMin: true, leagueReimbursement: pay - charge });
  expect(pay).toBeLessThan(minSalary(yos, lf));
});

it('does not scan waiver history before the contract season has started', () => {
  const s = waivedFixture();
  const select = vi.spyOn(s.db, 'select');
  try {
    expect(waivedSigningEvidence(s, 'vet', 2026, '2026-07-01')).toEqual({});
    expect(select).not.toHaveBeenCalled();
  } finally { select.mockRestore(); }
});

it('keeps a supported March 2 two-way conversion eligible without a waiver receipt', () => {
  const s = waivedFixture();
  s.db.update(saveMeta).set({ currentDate: '2027-03-02' }).run();
  s.db.update(player).set({ yos: 2 }).where(eq(player.personId, 'vet')).run();
  s.db.update(contract).set({ type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT' }).where(eq(contract.id, 'old')).run();
  s.db.delete(contractYear).where(eq(contractYear.id, 'old-2027')).run();
  s.db.update(rosterSlot).set({ slotType: 'TWO_WAY' }).where(eq(rosterSlot.playerId, 'vet')).run();
  s.db.insert(game).values({ id: 'last-game', season: 2026, seasonType: 'REGULAR_SEASON', date: '2027-04-01', homeTeamId: 'T05', awayTeamId: 'T10',
    neutralSite: false, status: 'SCHEDULED', isPlayoffs: false, isCupGame: false, userInvolved: true }).run();
  const preview = conversionPreview(s, 'old');
  expect(preview.quote.ok).toBe(true);
  convertTwoWay(s, 'old', { contractId: 'old', expectedVersion: preview.expectedVersion, idempotencyKey: 'legacy-conversion', mode: 'UNILATERAL' });
  expect(waiverPostseasonStatus(s, dayFacts(s, 2026, '2027-04-20'), 'vet')).toEqual({ eligible: true, codes: [] });
});

it('keeps an unexplained March 2 legacy termination postseason-ineligible after a lawful below-apron signing', () => {
  const s = waivedFixture();
  s.db.update(saveMeta).set({ currentDate: '2027-03-02' }).run();
  waiveContract(s, 'old');
  s.db.delete(transactionLedger).where(eq(transactionLedger.id, 'waive-old')).run();
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  expect(signWaivedPlayer(s, 'vet').applied).toBe(true);
  expect(waiverPostseasonStatus(s, dayFacts(s, 2026, '2027-04-20'), 'vet')).toEqual({ eligible: false, codes: ['WAIVER_HISTORY_UNAVAILABLE'] });
});

it('does not treat an ordinary trade of an unterminated contract as an unexplained waiver', () => {
  const s = waivedFixture();
  s.db.update(contract).set({ teamId: 'T10' }).where(eq(contract.id, 'old')).run();
  s.db.update(contractYear).set({ teamId: 'T10' }).where(eq(contractYear.contractId, 'old')).run();
  s.db.update(rosterSlot).set({ teamId: 'T10' }).where(eq(rosterSlot.playerId, 'vet')).run();
  expect(waiverPostseasonStatus(s, dayFacts(s, 2026, '2027-04-20'), 'vet')).toEqual({ eligible: true, codes: [] });
});

it('allows waive, sign, waive, sign in one regular season without retaining a stale signing', () => {
  const s = waivedFixture();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  const first = signWaivedPlayer(s, 'vet');
  waiveContract(s, first.contractId);
  s.db.update(saveMeta).set({ userTeamId: 'T11' }).run();
  const second = signWaivedPlayer(s, 'vet');
  expect(second.contractId).not.toBe(first.contractId);
  expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'vet')).get()?.teamId).toBe('T11');
  expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'vet')).all().every(f => f.signedContractId === second.contractId)).toBe(true);
  expect(s.db.select().from(contract).where(eq(contract.id, first.contractId)).get()?.terminatedDate).toBe('2027-02-15');
});

it('reconciles a waived signing into its new rights when the July 1 expiration day completes', () => {
  const s = waivedFixture();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  const signed = signWaivedPlayer(s, 'vet');
  const upcoming = s.db.select().from(freeAgent).where(eq(freeAgent.id, 'fa-2027-vet')).get()!;
  expect(upcoming.signedContractId).toBe(signed.contractId);
  openDraft(s);
  insertFinancials(s, 2027, testRookieScale());
  s.db.update(saveMeta).set({ currentDate: '2027-06-30' }).run();
  const result = advanceOffseason(s, (_save, year) => ({ year, complete: true, unresolvedPickIds: [] }), 'day');
  expect(result.stoppedReason).toBe('COMPLETED');
  expect(s.db.select().from(saveMeta).get()!.currentDate).toBe('2027-07-01');
  const expired = s.db.select().from(freeAgent).where(eq(freeAgent.id, upcoming.id)).get()!;
  expect(expired).toMatchObject({ signedContractId: null, priorTeamId: 'T10', birdLevel: 'NON_BIRD', capHoldId: 'hold-2027-vet' });
  expect(s.db.select().from(capHold).where(eq(capHold.id, expired.capHoldId!)).get()).toMatchObject({ teamId: 'T10', renounced: false });
  expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'vet')).get()).toBeUndefined();
});

it('a tendered QO on an expiring waived signing drops the closed listing so restricted rights can sign later', () => {
  const s = waivedFixture();
  s.db.update(player).set({ yos: 1 }).where(eq(player.personId, 'vet')).run();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  const signed = signWaivedPlayer(s, 'vet');
  writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, '2027:vet': { playerId: 'vet', teamId: 'T10',
    contractId: signed.contractId, season: 2027, tendered: true, decidedBy: 'USER', date: '2027-06-29', reason: 'fixture' } } as never }));
  openDraft(s);
  insertFinancials(s, 2027, testRookieScale());
  s.db.update(saveMeta).set({ currentDate: '2027-06-30' }).run();
  expect(advanceOffseason(s, (_save, year) => ({ year, complete: true, unresolvedPickIds: [] }), 'day').stoppedReason).toBe('COMPLETED');
  expect(s.db.select().from(freeAgent).where(eq(freeAgent.id, 'fa-2027-vet')).get()).toBeUndefined();
  expect(offseasonSettings(s).qoHeld?.[2027]).toContain('vet');
});

it('advances through July 1 with serial expired hardship deals and reopens the stale free-agent listing', () => {
  const s = waivedFixture();
  const old = s.db.select().from(contract).where(eq(contract.id, 'old')).get()!;
  const year = s.db.select().from(contractYear).where(eq(contractYear.id, 'old-2026')).get()!;
  waiveContract(s, 'old');
  for (const [id, teamId, signedDate, termEnd] of [
    ['hardship-first', 'T10', '2027-03-01', '2027-03-10'],
    ['hardship-last', 'T11', '2027-03-11', '2027-03-20'],
  ] as const) {
    s.db.insert(contract).values({ ...old, id, teamId, signedDate, termEnd, type: 'HARDSHIP_TEN_DAY', mechanism: 'MINIMUM' }).run();
    s.db.insert(contractYear).values({ ...year, id: `${id}-2026`, contractId: id, teamId }).run();
  }
  const listing = 'fa-2027-vet';
  s.db.update(freeAgent).set({ signedContractId: 'hardship-first' }).where(eq(freeAgent.id, listing)).run();
  openDraft(s);
  insertFinancials(s, 2027, testRookieScale());
  s.db.update(saveMeta).set({ currentDate: '2027-06-30' }).run();
  const draftDone = (_save: typeof s, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
  expect(offseasonView(s, draftDone).calendar).toMatchObject({ canAdvance: true, blockerCode: null });
  expect(s.db.select().from(freeAgent).where(eq(freeAgent.id, listing)).get()?.signedContractId).toBe('hardship-first');
  expect(advanceOffseason(s, draftDone, 'day')).toMatchObject({ to: '2027-07-01', daysAdvanced: 1 });
  expect(s.db.select().from(freeAgent).where(eq(freeAgent.id, listing)).get())
    .toMatchObject({ priorTeamId: old.teamId, signedContractId: null, birdLevel: 'NONE', capHoldId: null });
  expect(s.db.select().from(contract).where(eq(contract.id, 'hardship-first')).get())
    .toMatchObject({ termEnd: '2027-03-10', terminatedDate: null });
  expect(offseasonSettings(s).events?.['2026:EXPIRE:vet']).toBeUndefined();
});

it('post-March-1 buyout remains postseason-ineligible and full guarantee is a valid agreement', () => {
  const s = waivedFixture();
  s.db.update(saveMeta).set({ currentDate: '2027-03-02' }).run();
  expect(buyoutContract(s, 'old', { amount: 40_000_000 }).totalDeadMoney).toBe(40_000_000);
  expect(waiverPostseasonStatus(s, dayFacts(s, 2026, '2027-03-02'), 'vet').eligible).toBe(false);
});

it('buyout quotes and commits reduced guarantees with original salary evidence', () => {
  const s = waivedFixture();
  for (const amount of [0, -1, 40_000_001, 0.5]) expect(() => buyoutPreview(s, 'old', { amount })).toThrow();
  const quote = buyoutPreview(s, 'old', { amount: 10_000_000 });
  expect(quote.deadMoney.map(d => d.amount)).toEqual([5_000_000, 5_000_000]);
  expect(quote.capSavings).toBe(30_000_000);
  s.sqlite.exec("CREATE TRIGGER fail_buy BEFORE INSERT ON inbox_message BEGIN SELECT RAISE(ABORT, 'buy injection'); END");
  const before = s.sqlite.serialize();
  expect(() => buyoutContract(s, 'old', { amount: 10_000_000 })).toThrow('buy injection');
  expect(s.sqlite.serialize()).toEqual(before);
  s.sqlite.exec('DROP TRIGGER fail_buy');
  expect(buyoutContract(s, 'old', { amount: 10_000_000 }).totalDeadMoney).toBe(10_000_000);
  expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, 'waive-old')).get()?.type).toBe('BUYOUT');
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({ waivedThisSeasonSalary: 20_000_000 });
});

export function waivedFixture(salary = 20_000_000) {
  const s = fixture({ open: false });
  ensureFranchiseOwners(s);
  s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000 }).run();
  insertFinancials(s, 2026, []);
  s.db.update(saveMeta).set({ currentDate: '2027-02-15' }).run();
  s.db.update(season).set({ phase: 'REGULAR_SEASON_POST_DEADLINE' }).run();
  s.db.insert(person).values({ id: 'vet', firstName: 'Test', lastName: 'Veteran', nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: 'vet', positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: 'old', playerId: 'vet', teamId: 'T05', type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  for (const year of [2026, 2027]) s.db.insert(contractYear).values({ id: `old-${year}`, contractId: 'old', teamId: 'T05', season: year, baseSalary: salary, capHit: salary, taxHit: salary, guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  s.db.insert(rosterSlot).values({ id: 'slot-vet', playerId: 'vet', teamId: 'T05', slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
  return s;
}

it('persists the original salary and contract-year reference at waiver and scopes it to the signing season/date', () => {
  const s = waivedFixture();
  waiveContract(s, 'old');
  const row = s.db.select().from(transactionLedger).where(eq(transactionLedger.id, 'waive-old')).get()!;
  expect(row.notes).toContain('old-2026');
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({ waivedThisSeasonSalary: 20_000_000 });
  expect(waivedSigningEvidence(s, 'vet', 2027, '2027-11-15')).toEqual({});
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-14')).toEqual({});
  s.db.update(contractYear).set({ baseSalary: 1 }).where(eq(contractYear.id, 'old-2026')).run();
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({ waivedThisSeasonSalary: 20_000_000 });
});

it('distinguishes missing or corrupt legacy waiver evidence from a player never waived', () => {
  const s = waivedFixture();
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({});
  waiveContract(s, 'old');
  s.db.update(transactionLedger).set({ notes: 'legacy waiver' }).run();
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({ waivedThisSeasonSalary: null });
  s.db.delete(transactionLedger).run();
  expect(waivedSigningEvidence(s, 'vet', 2026, '2027-02-15')).toEqual({ waivedThisSeasonSalary: null });
});

it.each([-1, 0, 1])('enforces the NT-MLE boundary (%i dollars) above the first apron atomically', delta => {
  const s = waivedFixture();
  const lf = nextSeasonFinancials(s, 2026)!.lf;
  s.db.update(contractYear).set({ baseSalary: lf.ntMLE + delta, guaranteeAmount: lf.ntMLE + delta }).run();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  s.db.insert(deadMoney).values({ id: 'payroll', teamId: 'T10', playerId: 'vet', season: 2026, amount: lf.apron1 + 1, source: 'WAIVE', isStretched: false, setOffApplied: 0 }).run();
  const before = s.sqlite.serialize();
  if (delta > 0) {
    expect(() => signWaivedPlayer(s, 'vet')).toThrowError(expect.objectContaining({ code: 'APRON1_BUYOUT_RESTRICTION' }));
    expect(s.sqlite.serialize()).toEqual(before);
  } else {
    const r = signWaivedPlayer(s, 'vet');
    expect(r.applied).toBe(true);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'vet')).get()?.teamId).toBe('T10');
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'vet')).all().every(f => f.signedContractId === r.contractId)).toBe(true);
  }
});

it('allows a high-salary waived player below the apron and rolls every write back on failure', () => {
  const s = waivedFixture();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  s.sqlite.exec("CREATE TRIGGER fail_sign BEFORE INSERT ON transaction_ledger WHEN NEW.type = 'SIGN' BEGIN SELECT RAISE(ABORT, 'sign injection'); END");
  const before = s.sqlite.serialize();
  expect(() => signWaivedPlayer(s, 'vet')).toThrow('sign injection');
  expect(s.sqlite.serialize()).toEqual(before);
  s.sqlite.exec('DROP TRIGGER fail_sign');
  expect(signWaivedPlayer(s, 'vet').applied).toBe(true);
  expect(() => signWaivedPlayer(s, 'vet')).toThrowError(expect.objectContaining({ code: 'ALREADY_SIGNED' }));
});

it('blocks unknown evidence and second-apron teams, but permits unknown evidence below the apron', () => {
  const s = waivedFixture();
  const lf = nextSeasonFinancials(s, 2026)!.lf;
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  s.db.insert(deadMoney).values({ id: 'payroll', teamId: 'T10', playerId: 'vet', season: 2026, amount: lf.apron2, source: 'WAIVE', isStretched: false, setOffApplied: 0 }).run();
  expect(() => signWaivedPlayer(s, 'vet')).toThrowError(expect.objectContaining({ code: 'APRON1_BUYOUT_RESTRICTION' }));
  s.db.update(transactionLedger).set({ notes: 'legacy' }).run();
  expect(() => signWaivedPlayer(s, 'vet')).toThrowError(expect.objectContaining({ code: 'WAIVED_SALARY_EVIDENCE_MISSING' }));
  s.db.delete(deadMoney).where(eq(deadMoney.id, 'payroll')).run();
  expect(signWaivedPlayer(s, 'vet').applied).toBe(true);
});

it('exposes the regular-season signing command and rejects a client team override', async () => {
  const s = waivedFixture();
  waiveContract(s, 'old');
  s.db.update(saveMeta).set({ userTeamId: 'T10' }).run();
  const app = Fastify();
  registerRosterRoutes(app, s);
  try {
    const bad = await app.inject({ method: 'POST', url: '/api/free-agents/vet/sign-waived', payload: { teamId: 'T05' } });
    expect(bad.statusCode).toBe(400);
    const good = await app.inject({ method: 'POST', url: '/api/free-agents/vet/sign-waived', payload: {} });
    expect(good.statusCode).toBe(200);
    expect(good.json()).toMatchObject({ applied: true, teamId: 'T10' });
  } finally { await app.close(); }
});
