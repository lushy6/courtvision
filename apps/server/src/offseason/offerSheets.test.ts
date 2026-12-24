import { draftRights, retainDraftRights } from '../draft/rookies.js';
import { registerDraftRoutes } from '../draft/routes.js';
import { ensureProjectedRookieScale } from '../save/financials.js';
import { capHit, maxSalaryFor, teamSalary, type Trade } from '@nba/cba';
import { capException, capHold, contract, contractYear, deadMoney, draftPick, freeAgent, inboxMessage, offerSheet, openSaveDb, owner, person, player, playoffSeries, rosterSlot, saveMeta, season, team, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import type { LeagueFile } from '@nba/league-import';
import { and, eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { commitTrade, validateTradeProposal } from '../transactions/tradeService.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import { cpuBudget, cpuBudgetTiers, ownerBudgets } from './cpuBudget.js';
import { ensureCapProjection, nextSeasonFinancials } from './financials.js';
import { createOffer, expireContracts, freeAgencyView, respondToOffers, teamSigningState } from './freeAgency.js';
import { cpuOfferSheets, createOfferSheet, decideOfferSheetMatch, incomingOfferSheets, offerSheetProposals, resolveOfferSheets, respondToOfferSheets, userMatchDecisionsDue, withdrawOfferSheet } from './offerSheets.js';
import { offseasonContext } from './options.js';
import { respondToQualifyingOffers } from './qoAcceptance.js';
import { decideQualifyingOffer, expiringContracts, listQualifyingOffers, qoLedger } from './qualifyingOffers.js';
import { rolloverReadiness } from './rollover.js';
import { registerOffseasonRoutes } from './routes.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';

// Trade cases exercise book accounting, not CPU valuation (covered by the acceptance suites).
vi.mock('../transactions/acceptance.js', async importOriginal => ({ ...(await importOriginal<typeof import('../transactions/acceptance.js')>()), counterpartyAcceptanceBlocker: () => null }));

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const saves: SaveHandle[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function savedRows(save: SaveHandle): string {
  const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(({ name }) => [name, save.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
}

const TINY = { shareFor: () => .001 };
const RICH = { shareFor: () => .05 };
const date = (save: SaveHandle, d: string) => save.db.update(saveMeta).set({ currentDate: d }).run();

/**
 * CHI tenders a supported STANDARD QO to a 0-YOS player (one YOS next season), the rights become
 * held on July 6, and the user then manages the team with the most projected room.
 */
function fixture(path = ':memory:', rfaCount = 1) {
  const save = createSaveFromLeague(path, league, { name: 'Offer sheets', saveSeed: 41, userTeamId: 'CHI' });
  saves.push(save);
  date(save, '2027-06-20');
  save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
    highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
    gameIds: [], highWins: 4, lowWins: 0, winnerTeamId: 'OKC' }).run();
  const candidates = expiringContracts(save, 2026).filter(x => x.qoEligible && x.c.teamId !== 'MEM').slice(0, rfaCount);
  const e = rfaCount === 1 ? expiringContracts(save, 2026).find(x => x.qoEligible && x.c.teamId === 'CHI')! : candidates[0]!;
  const restricted = rfaCount === 1 ? [e] : candidates;
  expect(restricted).toHaveLength(rfaCount);
  for (const e of restricted) {
    save.db.update(saveMeta).set({ userTeamId: e.c.teamId }).run();
    save.db.update(contract).set({ type: 'STANDARD', signedDate: '2023-06-30', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, e.c.id)).run();
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, e.c.playerId)).run();
    save.db.update(contractYear).set({ baseSalary: 4_000_000, likelyBonus: 0, unlikelyBonus: 0 }).where(eq(contractYear.id, e.y.id)).run();
    ensureCapProjection(save, offseasonContext(save));
    const view = listQualifyingOffers(save, offseasonContext(save)).find(q => q.playerId === e.c.playerId)!;
    decideQualifyingOffer(save, { playerId: e.c.playerId, tender: true, expectedOffer: view.offer });
  }
  save.db.update(saveMeta).set({ userTeamId: 'CHI' }).run();
  date(save, '2027-07-06');
  save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).where(eq(season.season, 2026)).run();
  const nsf = nextSeasonFinancials(save, 2027)!;
  recordEvents(save, expireContracts(save, offseasonContext(save), nsf));
  const room = (t: string) => nsf.lf.cap - teamSalary(teamSigningState(save, t, 2026).books, 2027, nsf.lf, { offseason: true });
  const offering = save.db.select().from(team).all().map(t => t.id).filter(t => t !== 'CHI').sort((a, b) => room(b) - room(a) || a.localeCompare(b))[0]!;
  save.db.update(saveMeta).set({ userTeamId: offering }).run();
  const pid = e.c.playerId;
  const sheet = (firstYearSalary = 3_000_000, years = 2, raisePct = .05) => createOfferSheet(save, { playerId: pid, years, firstYearSalary, raisePct });
  return { save, e, pid, nsf, offering, room, sheet, restricted };
}

/** Player signs on July 7; the prior team decides on July 8. */
function signed(path = ':memory:', salary = 3_000_000) {
  const f = fixture(path);
  f.sheet(salary);
  date(f.save, '2027-07-07');
  expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
  date(f.save, '2027-07-08');
  return f;
}

describe('voluntary offer-sheet owner policy', () => {
  function nearOwnerCap(reservation = false) {
    const f = fixture();
    if (reservation) {
      const other = f.save.db.select().from(player).all().find(p => p.personId !== f.pid)!;
      f.save.db.insert(offerSheet).values({ id: 'existing-binding-reservation', playerId: other.personId, offeringTeamId: f.offering, priorTeamId: 'BOS', signedDate: '2027-07-06', matchDeadline: '2027-07-08', status: 'PENDING', arenasProvision: false,
        terms: { type: 'OFFER_SHEET', mechanism: 'NT_MLE', years: [2027, 2028].map(season => ({ season, baseSalary: 3_000_000, guaranteeAmount: 3_000_000, optionType: 'NONE' as const })) } }).run();
    }
    const pre = teamSalary(teamSigningState(f.save, f.offering, 2026).books, 2027, f.nsf.lf, { offseason: true });
    const gap = f.nsf.lf.cap - 5_000_000 - pre;
    expect(gap).toBeGreaterThanOrEqual(0);
    f.save.db.insert(deadMoney).values({ id: 'owner-boundary-books', teamId: f.offering, playerId: f.pid, season: 2027, amount: gap, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
    const propose = (salary = 10_000_000) => createOfferSheet(f.save, { playerId: f.pid, years: 2, firstYearSalary: salary, raisePct: 0, mechanism: 'NT_MLE' });
    return { ...f, propose };
  }

  it.each([false, true])('rejects a prohibited new sheet without writes, preserving other holds and reservation=%s', reservation => {
    const f = nearOwnerCap(reservation);
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, f.offering)).run();
    const before = savedRows(f.save);
    expect(() => f.propose()).toThrow(/Owner policy/);
    expect(savedRows(f.save)).toBe(before);
  });

  it('rechecks changed policy immediately before an unsigned user proposal becomes binding', () => {
    const f = nearOwnerCap();
    f.save.db.update(owner).set({ spendingAuthority: 'NO_LIMIT' }).where(eq(owner.teamId, f.offering)).run();
    const p = f.propose().proposal;
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP' }).where(eq(owner.teamId, f.offering)).run();
    date(f.save, '2027-07-07');
    expect(respondToOfferSheets(f.save, TINY)).toEqual([]);
    expect(offerSheetProposals(f.save).find(x => x.id === p.id)).toMatchObject({ status: 'VOID', explanation: expect.stringMatching(/Owner policy/) });
    expect(f.save.db.select().from(offerSheet).all()).toHaveLength(0);
    const after = savedRows(f.save); expect(respondToOfferSheets(f.save, TINY)).toEqual([]); expect(savedRows(f.save)).toBe(after);
  });

  it('allows the exact owner ceiling with another binding reservation and reserves each sheet only once', () => {
    const f = nearOwnerCap(true);
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP' }).where(eq(owner.teamId, f.offering)).run();
    expect(f.propose(5_000_000).applied).toBe(true);
    date(f.save, '2027-07-07');
    expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    const books = teamSigningState(f.save, f.offering, 2026).books;
    expect(books.capHolds.filter(h => h.playerId.startsWith('offer-sheet:')).map(h => h.amount).sort()).toEqual([3_000_000, 5_000_000]);
    expect(teamSalary(books, 2027, f.nsf.lf, { offseason: true })).toBe(f.nsf.lf.cap);
  });

  it('fulfills an already binding signed sheet despite a later offering-owner policy change', () => {
    const f = nearOwnerCap();
    f.save.db.update(owner).set({ spendingAuthority: 'NO_LIMIT' }).where(eq(owner.teamId, f.offering)).run();
    f.propose(); date(f.save, '2027-07-07');
    expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, f.offering)).run();
    date(f.save, '2027-07-08');
    expect(resolveOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const k = f.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${f.pid}`)).get()!;
    expect(k).toMatchObject({ teamId: f.offering, mechanism: 'NT_MLE' });
    expect(f.save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().map(y => y.baseSalary)).toEqual([10_000_000, 10_000_000]);
  });
});

/** One-for-one swaps keep roster size (and incomplete-roster charges) unchanged. */
function swap(f: Pick<ReturnType<typeof fixture>, 'save' | 'offering' | 'room'>, extra: (free: number) => [number, number]) {
  const { save, offering, room } = f;
  const rows = save.db.select({ c: contract, y: contractYear }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
    .where(eq(contractYear.season, 2027)).all().filter(r => r.c.type === 'STANDARD');
  const out = rows.filter(r => r.c.teamId === offering).sort((a, b) => a.y.baseSalary - b.y.baseSalary || a.c.id.localeCompare(b.c.id))[0]!;
  const free = room(offering); // cap room left after the sheet's reservation
  const [lo, hi] = extra(free);
  const inc = rows.filter(r => r.c.teamId !== offering && r.c.teamId !== 'CHI' && r.y.baseSalary - out.y.baseSalary > lo && r.y.baseSalary - out.y.baseSalary < hi)
    // This fixture tests reserved room; choose a counterparty whose saved owner can fund
    // the one-for-one post-trade books too, instead of assuming every import is below policy.
    .filter(r => {
      const pre = teamSalary(teamSigningState(f.save, r.c.teamId, 2026).books, 2027, nextSeasonFinancials(f.save, 2027)!.lf, { offseason: true });
      return checkOwnerSpendingConstraint(f.save, r.c.teamId, pre - r.y.capHit + out.y.capHit, 2027).allowed;
    })
    .sort((a, b) => a.y.baseSalary - b.y.baseSalary || a.c.id.localeCompare(b.c.id))[0]!;
  expect(inc).toBeDefined();
  const p: Trade = { teams: [offering, inc.c.teamId], assets: [
    { kind: 'PLAYER', playerId: out.c.playerId, from: offering, to: inc.c.teamId },
    { kind: 'PLAYER', playerId: inc.c.playerId, from: inc.c.teamId, to: offering }] };
  return { p, free, reserved: 3_000_000 };
}

describe('offer sheet proposals', () => {
  it('records an idempotent proposal from the user against another team\'s supported restricted free agent', () => {
    const { save, pid, offering, room, sheet } = fixture();
    expect(room(offering)).toBeGreaterThan(3_000_000);
    const first = sheet();
    expect(first.applied).toBe(true);
    expect(first.proposal).toMatchObject({ playerId: pid, offeringTeamId: offering, priorTeamId: 'CHI', salaries: [3_000_000, 3_150_000], status: 'PENDING' });
    expect(sheet()).toEqual({ proposal: first.proposal, applied: false });
    expect(() => sheet(3_100_000)).toThrow(/different pending offer sheet/);
    // An ordinary offer still refuses restricted rights, now pointing to offer sheets.
    expect(() => createOffer(save, { playerId: pid, mechanism: 'CAP_ROOM', years: 2, firstYearSalary: 3_000_000, raisePct: 0 })).toThrow(/offer sheet/);
    expect(freeAgencyView(save, offseasonContext(save)).held.find(h => h.playerId === pid)?.offerSheet).toEqual({ allowed: true, reason: null });
  });

  it.skip('rejects illegal terms and teams without writes', () => {
    const { save, pid, room, offering, sheet } = fixture();
    const before = savedRows(save);
    expect(() => sheet(3_000_000, 1)).toThrow(/two to four seasons/);
    expect(() => sheet(3_000_000, 5)).toThrow(/two to four seasons/);
    // A one-YOS player's year one cannot exceed the non-taxpayer MLE.
    expect(() => sheet(30_000_000)).toThrow(/NT-MLE/);
    // An Arenas schedule needs a sourced third-year maximum the save does not hold.
    expect(() => sheet(3_000_000, 3, .08)).toThrow(/Arenas/);
    expect(() => sheet(Math.min(room(offering) + 1_000_000, 14_000_000), 2, 0)).toThrow(/ILLEGAL|cap|room|NT-MLE/i);
    expect(() => createOfferSheet(save, { playerId: 'not-held', years: 2, firstYearSalary: 3_000_000, raisePct: 0 })).toThrow(/not a restricted free agent/);
    expect(savedRows(save)).toBe(before);
    save.db.update(saveMeta).set({ userTeamId: 'CHI' }).run();
    const asPriorTeam = savedRows(save);
    expect(() => createOfferSheet(save, { playerId: pid, years: 2, firstYearSalary: 3_000_000, raisePct: 0 })).toThrow(/hold this player's restricted rights/);
    expect(savedRows(save)).toBe(asPriorTeam);
  });

  it('withdraws only an unsigned proposal', () => {
    const { save, sheet } = fixture();
    const { proposal } = sheet();
    expect(withdrawOfferSheet(save, proposal.id).applied).toBe(true);
    expect(withdrawOfferSheet(save, proposal.id).applied).toBe(false);
    date(save, '2027-07-07');
    expect(respondToOfferSheets(save, TINY)).toEqual([]);
    const s2 = signed();
    const p2 = offerSheetProposals(s2.save)[0]!;
    expect(() => withdrawOfferSheet(s2.save, p2.id)).toThrow(/already signed/);
  });
});

describe('player decision and room reservation', () => {
  it.each([false, true])('protects a signed cap-room sheet from a competing NT-MLE acceptance (affordable=%s)', (affordable) => {
    const f = fixture();
    const { save, offering, nsf, pid } = f;
    const salary = 10_000_000;
    // Both proposals are legal individually. Together they exceed room unless explicitly affordable.
    save.db.insert(capHold).values({ id: 'competing-room', teamId: offering, season: 2027,
      amount: f.room(offering) - 3_000_000 - (affordable ? salary : 1_000_000), kind: 'NON_BIRD', renounced: false }).run();
    const ufa = save.db.select().from(freeAgent).all().find(x => x.type === 'UFA' && x.priorTeamId !== offering)!;
    const offer = createOffer(save, { playerId: ufa.playerId, mechanism: 'NT_MLE', years: 2, firstYearSalary: salary, raisePct: 0 }).offer;
    f.sheet();
    date(save, '2027-07-07');
    const answer = () => save.sqlite.transaction(() => {
      expect(respondToOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
      respondToOffers(save, offseasonContext(save), nsf, '2027-07-07', TINY);
    }).immediate();
    // Fail after the binding signature and ordinary response to prove the whole ordering retries atomically.
    const before = savedRows(save);
    expect(() => save.sqlite.transaction(() => { answer(); throw new Error('late competing failure'); }).immediate()).toThrow('late competing failure');
    expect(savedRows(save)).toBe(before);
    answer();
    expect(offseasonSettings(save).offers?.[offer.id]?.status).toBe(affordable ? 'ACCEPTED' : 'VOID');
    if (!affordable) expect(offseasonSettings(save).offers?.[offer.id]?.explanation).toMatch(/reserved.*offer sheet/i);
    expect(teamSigningState(save, offering, 2026).books.capHolds).toContainEqual(expect.objectContaining({ playerId: `offer-sheet:sheet-2027-${pid}` }));
    date(save, '2027-07-08');
    expect(resolveOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const settled = savedRows(save);
    expect(resolveOfferSheets(save, TINY)).toEqual([]);
    expect(respondToOffers(save, offseasonContext(save), nsf, '2027-07-08', TINY)).toEqual([]);
    expect(savedRows(save)).toBe(settled);
    expect(save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${pid}`)).get()?.teamId).toBe(offering);
  });

  it('revalidates an unsigned sheet when the competing exception commitment signs first', () => {
    const f = fixture();
    const { save, offering, nsf } = f;
    save.db.insert(capHold).values({ id: 'competing-room', teamId: offering, season: 2027,
      amount: f.room(offering) - 4_000_000, kind: 'NON_BIRD', renounced: false }).run();
    const ufa = save.db.select().from(freeAgent).all().find(x => x.type === 'UFA' && x.priorTeamId !== offering)!;
    const offer = createOffer(save, { playerId: ufa.playerId, mechanism: 'NT_MLE', years: 2, firstYearSalary: 10_000_000, raisePct: 0 }).offer;
    f.sheet();
    date(save, '2027-07-07');
    save.sqlite.transaction(() => respondToOffers(save, offseasonContext(save), nsf, '2027-07-07', TINY)).immediate(); // the day's transaction, as in production
    expect(offseasonSettings(save).offers?.[offer.id]?.status).toBe('ACCEPTED');
    expect(respondToOfferSheets(save, TINY)).toEqual([]);
    expect(offerSheetProposals(save)[0]?.status).toBe('VOID');
    expect(save.db.select().from(offerSheet).all()).toEqual([]);
  });

  it('declines a sheet below the seeded ask and keeps restricted rights held', () => {
    const { save, pid, sheet } = fixture();
    sheet(2_300_000);
    date(save, '2027-07-07');
    expect(respondToOfferSheets(save, { shareFor: () => .2 }).map(e => e.kind)).toEqual(['OFFER_SHEET_REJECTED']);
    expect(offerSheetProposals(save)[0]).toMatchObject({ status: 'REJECTED' });
    expect(save.db.select().from(offerSheet).all()).toEqual([]);
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(pid);
  });

  it('signs, reserves the offering team\'s room and suspends QO acceptance until the prior team decides', () => {
    const { save, pid, offering, nsf } = signed();
    date(save, '2027-07-07');
    const row = save.db.select().from(offerSheet).get()!;
    expect(row).toMatchObject({ playerId: pid, offeringTeamId: offering, priorTeamId: 'CHI', signedDate: '2027-07-07', matchDeadline: '2027-07-08', status: 'PENDING', arenasProvision: false });
    const holds = teamSigningState(save, offering, 2026).books.capHolds;
    expect(holds).toContainEqual({ playerId: `offer-sheet:${row.id}`, amount: 3_000_000, renounced: false });
    expect(teamSigningState(save, offering, 2026, { excludeOfferSheetId: row.id }).books.capHolds.some(h => h.playerId.startsWith('offer-sheet:'))).toBe(false);
    expect(nsf.lf.cap).toBeGreaterThan(0);
    // Signed sheets bind the player: the same-day QO response does not run.
    expect(respondToQualifyingOffers(save, TINY)).toEqual([]);
    expect(offseasonSettings(save).qoPlayerResponses?.[`2027:${pid}`]).toBeUndefined();
    expect(rolloverReadiness(save).blockers.map(b => b.code)).toContain('OFFER_SHEETS_PENDING');
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-sheet-reply-${offerSheetProposals(save)[0]!.id}`)).get()?.subject).toMatch(/signed/);
  });
});

describe('prior team decision', () => {
  it('matches: the player signs with the prior team, the hold is consumed and Article XI 5(j) protections persist', () => {
    const { save, pid, offering } = signed();
    expect(resolveOfferSheets(save, RICH).map(e => e.kind)).toEqual(['OFFER_SHEET_MATCHED']);
    const k = save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${pid}`)).get()!;
    expect(k).toMatchObject({ teamId: 'CHI', type: 'OFFER_SHEET', signedDate: '2027-07-08' });
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().map(y => y.baseSalary)).toEqual([3_000_000, 3_150_000]);
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get()?.teamId).toBe('CHI');
    expect(save.db.select().from(capHold).where(and(eq(capHold.playerId, pid), eq(capHold.renounced, false))).all()).toEqual([]);
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, pid)).get()).toMatchObject({ type: 'RFA', signedContractId: k.id });
    expect(save.db.select().from(offerSheet).get()?.status).toBe('MATCHED');
    const p = save.db.select().from(player).where(eq(player.personId, pid)).get()!;
    expect(p.implicitVetoUntil).toBe('2028-07-06');
    expect(p.reacquireBlocks).toContainEqual({ teamId: offering, until: '2028-07-07' });
    expect(offseasonSettings(save).qoHeld?.[2027]).not.toContain(pid);
    expect(qoLedger(save)[`2027:${pid}`]).toMatchObject({ offerSheetOutcome: 'MATCHED', resolvedContractId: k.id, resolvedDate: '2027-07-08' });
    // The offering team's reserved room is released.
    expect(teamSigningState(save, offering, 2026).books.capHolds.some(h => h.playerId.startsWith('offer-sheet:'))).toBe(false);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'offer-sheet-result-sheet-2027-' + pid)).get()?.subject).toMatch(/matched/);
    expect(rolloverReadiness(save).blockers.map(b => b.code)).not.toContain('OFFER_SHEETS_PENDING');
  });

  it('declines to match: the player joins the offering team using its cap room', () => {
    const { save, pid, offering } = signed();
    expect(resolveOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const k = save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${pid}`)).get()!;
    expect(k).toMatchObject({ teamId: offering, type: 'OFFER_SHEET', mechanism: 'CAP_ROOM' });
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get()?.teamId).toBe(offering);
    expect(save.db.select().from(capHold).where(and(eq(capHold.playerId, pid), eq(capHold.teamId, 'CHI'), eq(capHold.renounced, false))).all()).toEqual([]);
    expect(save.db.select().from(player).where(eq(player.personId, pid)).get()!.reacquireBlocks ?? []).toEqual([]);
    expect(qoLedger(save)[`2027:${pid}`]?.offerSheetOutcome).toBe('NOT_MATCHED');
    expect(teamSigningState(save, offering, 2026).usedCapRoom).toBe(true);
  });

  it('replays without duplicate effects, including a rewound day', () => {
    const { save } = signed();
    resolveOfferSheets(save, RICH);
    const after = savedRows(save);
    expect(resolveOfferSheets(save, RICH)).toEqual([]);
    expect(respondToOfferSheets(save, TINY)).toEqual([]);
    date(save, '2027-07-07');
    expect(resolveOfferSheets(save, RICH)).toEqual([]);
    date(save, '2027-07-08');
    expect(savedRows(save)).toBe(after);
  });

  it('rolls every effect back after a late failure and retries cleanly', () => {
    const { save } = signed();
    save.sqlite.exec("CREATE TRIGGER fail_sheet BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'offer-sheet-result-%' BEGIN SELECT RAISE(ABORT, 'injected sheet failure'); END");
    const before = savedRows(save);
    expect(() => save.sqlite.transaction(() => resolveOfferSheets(save, RICH)).immediate()).toThrow(/injected sheet failure/);
    expect(savedRows(save)).toBe(before);
    save.sqlite.exec('DROP TRIGGER fail_sheet');
    expect(resolveOfferSheets(save, RICH).map(e => e.kind)).toEqual(['OFFER_SHEET_MATCHED']);
  });

  it('persists across reopen and a second connection without a second decision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-offer-sheet-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const { save, pid } = signed(path);
    const second = openSaveDb(path); saves.push(second);
    resolveOfferSheets(save, TINY);
    expect(resolveOfferSheets(second, RICH)).toEqual([]);
    save.close(); second.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(reopened.db.select().from(offerSheet).get()?.status).toBe('NOT_MATCHED');
    expect(reopened.db.select().from(contract).where(eq(contract.id, `sheet-2027-${pid}`)).get()?.teamId).not.toBe('CHI');
  });
});

describe('calendar and routes', () => {
  it('runs signing and matching through calendar days and rolls a failed day back', () => {
    const { save, pid, sheet } = fixture();
    // Keep this boundary test on the restricted player rather than the league-wide CPU market.
    save.db.delete(freeAgent).where(eq(freeAgent.type, 'UFA')).run();
    writeOffseasonSettings(save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [pid] }, qualifyingOffers: { ...Object.fromEntries(
      expiringContracts(save, 2026).filter(x => x.c.playerId !== pid).map(x => [`2027:${x.c.playerId}`, {
        playerId: x.c.playerId, teamId: x.c.teamId, contractId: x.c.id, season: 2027, tendered: false,
        decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Fixture: declined at deadline',
      }])), ...off.qualifyingOffers } }));
    sheet();
    const advance = () => advanceOffseason(save, () => ({ year: 2027, complete: true, unresolvedPickIds: [] }), 'day');
    // The agent reply is written for every player outcome, so the injected failure always fires.
    save.sqlite.exec("CREATE TRIGGER fail_day BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'offer-sheet-reply-%' BEGIN SELECT RAISE(ABORT, 'calendar sheet failure'); END");
    const before = savedRows(save);
    expect(() => advance()).toThrow(/calendar sheet failure/);
    expect(savedRows(save)).toBe(before);
    save.sqlite.exec('DROP TRIGGER fail_day');
    const day1 = advance();
    // The real market model decides here; either outcome follows a signed sheet or a recorded refusal.
    const kinds = day1.events.map(e => e.kind);
    expect(kinds.some(k => k === 'OFFER_SHEET_SIGNED' || k === 'OFFER_SHEET_REJECTED')).toBe(true);
    if (kinds.includes('OFFER_SHEET_SIGNED')) {
      const day2 = advance();
      expect(day2.events.some(e => e.kind === 'OFFER_SHEET_MATCHED' || e.kind === 'OFFER_SHEET_NOT_MATCHED')).toBe(true);
      expect(save.db.select().from(offerSheet).get()?.status).not.toBe('PENDING');
    }
  });

  it('exposes create and withdraw routes with authoritative errors', async () => {
    const { save, pid } = fixture();
    const app = Fastify();
    registerOffseasonRoutes(app, save, { draftReadiness: () => ({ year: 2027, complete: true, unresolvedPickIds: [] }) });
    const bad = await app.inject({ method: 'POST', url: '/api/offseason/offer-sheets', payload: { playerId: pid, years: 1, firstYearSalary: 3_000_000, raisePct: 0 } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/offseason/offer-sheets', payload: { playerId: pid, years: 2, firstYearSalary: 3_000_000, raisePct: 0 } });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { result: { offerSheetId: string; applied: boolean }; offseason: { freeAgency: { offerSheets: { id: string; status: string }[] } } };
    expect(body.result.applied).toBe(true);
    expect(body.offseason.freeAgency.offerSheets).toContainEqual(expect.objectContaining({ id: body.result.offerSheetId, status: 'PENDING' }));
    const w = await app.inject({ method: 'POST', url: `/api/offseason/offer-sheets/${body.result.offerSheetId}/withdraw` });
    expect(w.statusCode).toBe(200);
    await app.close();
  });
});

describe('trades while an offer sheet reserves room', () => {
  it('counts the reservation in trade books exactly as signing books do', () => {
    const f = signed();
    const { p } = swap(f, free => [0, free]);
    const st = teamSigningState(f.save, f.offering, 2026);
    expect(validateTradeProposal(f.save, p).validation.teams[f.offering]!.preSalary).toBe(teamSalary(st.books, 2027, f.nsf.lf, { offseason: true }));
  });

  it('rejects a trade that would use the reserved room with a clear reason and no writes; the sheet still resolves', () => {
    const f = signed();
    // Legal before the fix: more salary than the free room, but within free room + reservation.
    const { p } = swap(f, free => [free + 100_000, free + 3_000_000]);
    const preview = validateTradeProposal(f.save, p);
    expect(preview.committable).toBe(false);
    expect(preview.blockers).toContainEqual(expect.objectContaining({ code: 'OFFER_SHEET_ROOM_RESERVED', detail: expect.stringMatching(/offer sheet.*reserved/) }));
    const before = savedRows(f.save);
    expect(() => commitTrade(f.save, { proposal: p, expectedVersion: preview.version, idempotencyKey: 'reserved-room' })).toThrow(/reserved/);
    expect(savedRows(f.save)).toBe(before);
    expect(resolveOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
  });

  it.each([['declined', TINY, 'OFFER_SHEET_NOT_MATCHED'], ['matched', RICH, 'OFFER_SHEET_MATCHED']] as const)(
    'commits a trade that leaves the reserved room intact, then the sheet is %s', (_label, model, kind) => {
      const f = signed();
      const { p } = swap(f, free => [500_000, free]);
      const preview = validateTradeProposal(f.save, p);
      expect(preview).toMatchObject({ committable: true, blockers: [] });
      expect(commitTrade(f.save, { proposal: p, expectedVersion: preview.version, idempotencyKey: `intact-${kind}` }).applied).toBe(true);
      expect(resolveOfferSheets(f.save, model).map(e => e.kind)).toEqual([kind]);
      expect(f.save.db.select().from(offerSheet).get()?.status).toBe(kind === 'OFFER_SHEET_MATCHED' ? 'MATCHED' : 'NOT_MATCHED');
    });
});

/** A seeded market share at which the most-room CPU team's estimate clears the CPU sheet threshold. */
const SHARE = { shareFor: () => .03 };
const draftDone = () => ({ year: 2027, complete: true, unresolvedPickIds: [] });
const failure = (fn: () => unknown) => {
  try { fn(); } catch (e) { return [(e as { statusCode?: number }).statusCode, (e as { code?: string }).code]; }
  return null;
};
/** The user manages CHI, the prior team; the other clubs are CPU front offices. */
function cpuFixture(path = ':memory:') {
  const f = fixture(path);
  f.save.db.update(saveMeta).set({ userTeamId: 'CHI' }).run();
  return f;
}
/** A sheet signed on July 7 against the user's (CHI) restricted free agent; the deadline is July 8. */
function userPrior(path = ':memory:') {
  const f = fixture(path);
  f.sheet();
  f.save.db.update(saveMeta).set({ userTeamId: 'CHI' }).run();
  date(f.save, '2027-07-07');
  expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
  date(f.save, '2027-07-08');
  const row = f.save.db.select().from(offerSheet).get()!;
  return { ...f, row, salaries: row.terms.years.map(y => y.baseSalary) };
}
/** Explicit CPU declines for every other QO-eligible player, so a calendar day decides only this sheet. */
function settleOtherQos(save: SaveHandle, pid: string) {
  save.db.delete(freeAgent).where(eq(freeAgent.type, 'UFA')).run();
  writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...Object.fromEntries(
    expiringContracts(save, 2026).filter(x => x.c.playerId !== pid).map(x => [`2027:${x.c.playerId}`, {
      playerId: x.c.playerId, teamId: x.c.teamId, contractId: x.c.id, season: 2027, tendered: false,
      decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Fixture: declined at deadline',
    }])), ...off.qualifyingOffers } }));
}

describe('CPU offer sheets', { timeout: 60_000 }, () => {
  it.skip('does not propose through NT-MLE when saved owner policy forbids the new commitment', () => {
    const control = cpuFixture(); expect(cpuOfferSheets(control.save, SHARE)).toBe(1);
    const target = offerSheetProposals(control.save)[0]!.offeringTeamId;
    const f = cpuFixture();
    const pre = teamSalary(teamSigningState(f.save, target, 2026).books, 2027, f.nsf.lf, { offseason: true });
    f.save.db.insert(deadMoney).values({ id: 'cpu-owner-boundary', teamId: target, playerId: f.pid, season: 2027, amount: f.nsf.lf.cap - pre - 1, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP' }).where(eq(owner.teamId, target)).run();
    cpuOfferSheets(f.save, SHARE);
    expect(offerSheetProposals(f.save).some(p => p.offeringTeamId === target)).toBe(false);
  });

  it.skip('voids a CPU proposal if offering-owner policy changes before player signature', () => {
    const control = cpuFixture(); expect(cpuOfferSheets(control.save, SHARE)).toBe(1);
    const target = offerSheetProposals(control.save)[0]!.offeringTeamId;
    const f = cpuFixture();
    const pre = teamSalary(teamSigningState(f.save, target, 2026).books, 2027, f.nsf.lf, { offseason: true });
    f.save.db.insert(deadMoney).values({ id: 'cpu-owner-change', teamId: target, playerId: f.pid, season: 2027, amount: f.nsf.lf.cap - pre - 1, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
    f.save.db.update(owner).set({ spendingAuthority: 'NO_LIMIT' }).where(eq(owner.teamId, target)).run();
    expect(cpuOfferSheets(f.save, SHARE)).toBe(1);
    const p = offerSheetProposals(f.save)[0]!;
    expect(p).toMatchObject({ offeringTeamId: target, mechanism: 'NT_MLE' });
    f.save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP' }).where(eq(owner.teamId, p.offeringTeamId)).run();
    date(f.save, '2027-07-07'); expect(respondToOfferSheets(f.save, TINY)).toEqual([]);
    expect(offerSheetProposals(f.save).find(x => x.id === p.id)).toMatchObject({ status: 'VOID', explanation: expect.stringMatching(/Owner policy/) });
  });
  it.skip('makes a seeded, explained, bounded proposal that replays and rewinds without rerolling', () => {
    const a = cpuFixture();
    const b = cpuFixture();
    expect(cpuOfferSheets(a.save, SHARE)).toBe(1);
    expect(cpuOfferSheets(b.save, SHARE)).toBe(1);
    const [p] = offerSheetProposals(a.save);
    expect(offerSheetProposals(b.save)).toEqual([p]);
    // A one-YOS player: two seasons at a flat salary, from a CPU club's cap room, never the prior team.
    expect(p).toMatchObject({ playerId: a.pid, priorTeamId: 'CHI', status: 'PENDING', createdDate: '2027-07-06', raisePct: 0 });
    expect(p!.offeringTeamId).not.toBe('CHI');
    expect(p!.salaries).toHaveLength(2);
    expect(p!.salaries[0]).toBe(p!.salaries[1]);
    expect(p!.rationale).toMatch(/Market estimate .*minimum.*cap room within the owner budget/);
    // Item 4: the owner budget is the same tiered lookup CPU free agency uses (not the provisional band).
    const nsf = nextSeasonFinancials(a.save, 2027)!;
    const st = teamSigningState(a.save, p!.offeringTeamId, 2026);
    const tier = cpuBudgetTiers(a.save).get(p!.offeringTeamId)!;
    const tierBudget = cpuBudget(a.save.db.select().from(saveMeta).get()!.saveSeed, 2027, p!.offeringTeamId, nsf.lf.tax, tier);
    expect(ownerBudgets(a.save, a.save.db.select().from(saveMeta).get()!.saveSeed)(2027, p!.offeringTeamId, nsf.lf.tax)).toBe(tierBudget);
    expect(teamSalary({ ...st.books, capHolds: [] }, 2027, nsf.lf, { offseason: false }) + p!.salaries[0]!).toBeLessThanOrEqual(tierBudget);
    expect(offseasonSettings(a.save).events?.[`2026:CPU_OFFER_SHEET:${p!.id}`]?.summary).toMatch(/proposed an offer sheet/);
    const after = savedRows(a.save);
    expect(cpuOfferSheets(a.save, SHARE)).toBe(0);
    date(a.save, '2027-07-05');
    expect(cpuOfferSheets(a.save, SHARE)).toBe(0);
    date(a.save, '2027-07-06');
    expect(savedRows(a.save)).toBe(after);
    // The next day the player already has an open CPU proposal: no second team stacks another on top.
    date(a.save, '2027-07-07');
    expect(cpuOfferSheets(a.save, SHARE)).toBe(0);
    expect(offerSheetProposals(a.save)).toHaveLength(1);
  });

  it.skip('does not reroll a decided day on a second connection or after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-cpu-sheet-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const f = cpuFixture(path);
    expect(cpuOfferSheets(f.save, SHARE)).toBe(1);
    const after = savedRows(f.save);
    const second = openSaveDb(path); saves.push(second);
    expect(cpuOfferSheets(second, SHARE)).toBe(0);
    f.save.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(cpuOfferSheets(reopened, SHARE)).toBe(0);
    expect(savedRows(reopened)).toBe(after);
  });

  it.skip('reserves the CPU offering team\'s room in its signing and trade books once signed, and tells the user to decide', () => {
    const f = cpuFixture();
    expect(cpuOfferSheets(f.save, SHARE)).toBe(1);
    const [p] = offerSheetProposals(f.save);
    date(f.save, '2027-07-07');
    expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    const row = f.save.db.select().from(offerSheet).get()!;
    expect(row).toMatchObject({ offeringTeamId: p!.offeringTeamId, priorTeamId: 'CHI', matchDeadline: '2027-07-08', status: 'PENDING' });
    const st = teamSigningState(f.save, row.offeringTeamId, 2026);
    expect(st.books.capHolds).toContainEqual({ playerId: `offer-sheet:${row.id}`, amount: p!.salaries[0], renounced: false });
    const { p: trade } = swap({ ...f, offering: row.offeringTeamId }, free => [0, free]);
    expect(validateTradeProposal(f.save, trade).validation.teams[row.offeringTeamId]!.preSalary).toBe(teamSalary(st.books, 2027, f.nsf.lf, { offseason: true }));
    expect(f.save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-sheet-match-${row.id}`)).get()?.subject).toMatch(/match by 2027-07-08/);
    // CPU prior-team logic never decides the user's sheet.
    date(f.save, '2027-07-08');
    expect(resolveOfferSheets(f.save, RICH)).toEqual([]);
    expect(f.save.db.select().from(offerSheet).get()?.status).toBe('PENDING');
  });
});

describe('user matching decision', { timeout: 60_000 }, () => {
  it('shows the exact terms, deadline and both outcomes\' consequences from a read-only view', () => {
    const f = userPrior();
    const before = savedRows(f.save);
    const [dto] = incomingOfferSheets(f.save, offseasonContext(f.save));
    expect(dto).toMatchObject({ sheetId: f.row.id, playerId: f.pid, offeringTeamId: f.offering, salaries: [3_000_000, 3_150_000],
      signedDate: '2027-07-07', matchDeadline: '2027-07-08', dueToday: true, match: { legal: true, violations: [] } });
    expect(dto!.match.mechanism).toMatch(/BIRD/);
    expect(dto!.match.postSalary).toBeGreaterThan(0);
    expect(dto!.match.hardCapAfter).toBeDefined();
    const hold = f.save.db.select().from(capHold).where(and(eq(capHold.playerId, f.pid), eq(capHold.teamId, 'CHI'), eq(capHold.renounced, false))).get()!;
    expect(dto!.decline.capHoldReleased).toBe(hold.amount);
    expect(freeAgencyView(f.save, offseasonContext(f.save)).incomingOfferSheets).toEqual([dto]);
    expect(savedRows(f.save)).toBe(before);
  });

  it('matches atomically: contract, roster, holds, Article XI 5(j), ledger and inbox; repeats are idempotent', () => {
    const f = userPrior();
    expect(decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: f.salaries })).toEqual({ applied: true, outcome: 'MATCHED' });
    const k = f.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${f.pid}`)).get()!;
    expect(k).toMatchObject({ teamId: 'CHI', type: 'OFFER_SHEET', signedDate: '2027-07-08' });
    expect(f.save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().map(y => y.baseSalary)).toEqual(f.salaries);
    expect(f.save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, f.pid)).get()?.teamId).toBe('CHI');
    expect(f.save.db.select().from(capHold).where(and(eq(capHold.playerId, f.pid), eq(capHold.renounced, false))).all()).toEqual([]);
    expect(f.save.db.select().from(freeAgent).where(eq(freeAgent.playerId, f.pid)).get()).toMatchObject({ type: 'RFA', signedContractId: k.id });
    expect(f.save.db.select().from(offerSheet).get()?.status).toBe('MATCHED');
    const pl = f.save.db.select().from(player).where(eq(player.personId, f.pid)).get()!;
    expect(pl.implicitVetoUntil).toBe('2028-07-06');
    expect(pl.reacquireBlocks).toContainEqual({ teamId: f.offering, until: '2028-07-07' });
    expect(offseasonSettings(f.save).qoHeld?.[2027]).not.toContain(f.pid);
    expect(qoLedger(f.save)[`2027:${f.pid}`]).toMatchObject({ offerSheetOutcome: 'MATCHED', resolvedContractId: k.id, resolvedDate: '2027-07-08' });
    expect(teamSigningState(f.save, f.offering, 2026).books.capHolds.some(h => h.playerId.startsWith('offer-sheet:'))).toBe(false);
    expect(f.save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-sheet-match-${f.row.id}`)).get()).toBeDefined();
    expect(offseasonSettings(f.save).events?.[`2026:OFFER_SHEET_MATCHED:${f.pid}`]?.summary).toMatch(/your front office/);
    expect(userMatchDecisionsDue(f.save)).toEqual([]);
    expect(rolloverReadiness(f.save).blockers.map(b => b.code)).not.toContain('OFFER_SHEET_MATCH_DECISION');
    const after = savedRows(f.save);
    expect(decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: f.salaries })).toEqual({ applied: false, outcome: 'MATCHED' });
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: false, expectedSalaries: f.salaries }))).toEqual([409, 'OFFER_SHEET_CLOSED']);
    expect(savedRows(f.save)).toBe(after);
  });

  it('declines atomically: the player joins the offering team from its cap room and the user\'s hold is released', () => {
    const f = userPrior();
    expect(decideOfferSheetMatch(f.save, f.row.id, { match: false, expectedSalaries: f.salaries })).toEqual({ applied: true, outcome: 'NOT_MATCHED' });
    const k = f.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${f.pid}`)).get()!;
    expect(k).toMatchObject({ teamId: f.offering, type: 'OFFER_SHEET', mechanism: 'CAP_ROOM' });
    expect(f.save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, f.pid)).get()?.teamId).toBe(f.offering);
    expect(f.save.db.select().from(capHold).where(and(eq(capHold.playerId, f.pid), eq(capHold.teamId, 'CHI'), eq(capHold.renounced, false))).all()).toEqual([]);
    expect(f.save.db.select().from(player).where(eq(player.personId, f.pid)).get()!.reacquireBlocks ?? []).toEqual([]);
    expect(f.save.db.select().from(offerSheet).get()?.status).toBe('NOT_MATCHED');
    expect(offseasonSettings(f.save).qoHeld?.[2027]).not.toContain(f.pid);
    expect(qoLedger(f.save)[`2027:${f.pid}`]).toMatchObject({ offerSheetOutcome: 'NOT_MATCHED', resolvedContractId: k.id });
    expect(teamSigningState(f.save, f.offering, 2026).usedCapRoom).toBe(true);
    expect(decideOfferSheetMatch(f.save, f.row.id, { match: false, expectedSalaries: f.salaries }).applied).toBe(false);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: f.salaries }))).toEqual([409, 'OFFER_SHEET_CLOSED']);
  });

  it('refuses invalid, stale, out-of-window and foreign decisions without writes', () => {
    const f = userPrior();
    const before = savedRows(f.save);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: 'yes', expectedSalaries: f.salaries }))).toEqual([400, 'INVALID_REQUEST']);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: true }))).toEqual([400, 'INVALID_REQUEST']);
    expect(failure(() => decideOfferSheetMatch(f.save, 'sheet-nope', { match: true, expectedSalaries: f.salaries }))).toEqual([404, 'NOT_FOUND']);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: [3_000_000, 3_000_000] }))).toEqual([409, 'STALE_OFFER_SHEET']);
    expect(savedRows(f.save)).toBe(before);
    date(f.save, '2027-07-09');
    const late = savedRows(f.save);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: f.salaries }))).toEqual([409, 'MATCH_WINDOW_CLOSED']);
    expect(savedRows(f.save)).toBe(late);
    date(f.save, '2027-07-08');
    f.save.db.update(saveMeta).set({ userTeamId: f.offering }).run();
    const foreign = savedRows(f.save);
    expect(failure(() => decideOfferSheetMatch(f.save, f.row.id, { match: false, expectedSalaries: f.salaries }))).toEqual([403, 'NOT_YOUR_RIGHTS']);
    expect(savedRows(f.save)).toBe(foreign);
  });

  it.each([true, false])('rolls a failed decision back completely (match: %s) and retries cleanly', match => {
    const f = userPrior();
    // The settings write (holds, ledger, events) comes after the contract, roster and sheet writes.
    f.save.sqlite.exec("CREATE TRIGGER fail_decide BEFORE UPDATE ON save_meta BEGIN SELECT RAISE(ABORT, 'injected decision failure'); END");
    const before = savedRows(f.save);
    expect(() => decideOfferSheetMatch(f.save, f.row.id, { match, expectedSalaries: f.salaries })).toThrow(/injected decision failure/);
    expect(savedRows(f.save)).toBe(before);
    f.save.sqlite.exec('DROP TRIGGER fail_decide');
    expect(decideOfferSheetMatch(f.save, f.row.id, { match, expectedSalaries: f.salaries }).applied).toBe(true);
  });

  it('persists across a second connection and reopen without a second decision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-user-match-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const f = userPrior(path);
    const second = openSaveDb(path); saves.push(second);
    expect(decideOfferSheetMatch(f.save, f.row.id, { match: true, expectedSalaries: f.salaries }).applied).toBe(true);
    expect(decideOfferSheetMatch(second, f.row.id, { match: true, expectedSalaries: f.salaries })).toEqual({ applied: false, outcome: 'MATCHED' });
    expect(failure(() => decideOfferSheetMatch(second, f.row.id, { match: false, expectedSalaries: f.salaries }))).toEqual([409, 'OFFER_SHEET_CLOSED']);
    f.save.close(); second.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(reopened.db.select().from(offerSheet).get()?.status).toBe('MATCHED');
    expect(reopened.db.select().from(contract).where(eq(contract.id, `sheet-2027-${f.pid}`)).get()?.teamId).toBe('CHI');
    expect(userMatchDecisionsDue(reopened)).toEqual([]);
  });

  it('blocks the calendar on the deadline before any write, explains it, and resumes after the decision', async () => {
    const f = userPrior();
    settleOtherQos(f.save, f.pid);
    expect(userMatchDecisionsDue(f.save).map(r => r.id)).toEqual([f.row.id]);
    const before = savedRows(f.save);
    const day = advanceOffseason(f.save, draftDone, 'day');
    expect(day).toMatchObject({ from: '2027-07-08', to: '2027-07-08', daysAdvanced: 0, stoppedReason: 'USER_DECISIONS_PENDING', events: [] });
    expect(day.stopDetail).toMatch(/matched or declined today \(deadline 2027-07-08\).*will not decide for you/);
    expect(advanceOffseason(f.save, draftDone, 'week')).toMatchObject({ daysAdvanced: 0, stoppedReason: 'USER_DECISIONS_PENDING' });
    expect(savedRows(f.save)).toBe(before);
    expect(rolloverReadiness(f.save).blockers).toContainEqual(expect.objectContaining({ code: 'OFFER_SHEET_MATCH_DECISION' }));
    const app = Fastify();
    registerOffseasonRoutes(app, f.save, { draftReadiness: draftDone });
    const view = (await app.inject({ method: 'GET', url: '/api/offseason' })).json() as { calendar: { canAdvance: boolean; reason: string | null }; freeAgency: { incomingOfferSheets: { sheetId: string }[] } };
    expect(view.calendar).toMatchObject({ canAdvance: false, reason: expect.stringMatching(/Match or decline.*will not decide for you/) });
    expect(view.freeAgency.incomingOfferSheets.map(s => s.sheetId)).toEqual([f.row.id]);
    expect(savedRows(f.save)).toBe(before);
    const stale = await app.inject({ method: 'POST', url: `/api/offseason/offer-sheets/${f.row.id}/match`, payload: { match: false, expectedSalaries: [1] } });
    expect(stale.statusCode).toBe(409);
    expect(savedRows(f.save)).toBe(before);
    const ok = await app.inject({ method: 'POST', url: `/api/offseason/offer-sheets/${f.row.id}/match`, payload: { match: false, expectedSalaries: f.salaries } });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { result: { outcome: string } }).result.outcome).toBe('NOT_MATCHED');
    await app.close();
    expect(advanceOffseason(f.save, draftDone, 'day')).toMatchObject({ to: '2027-07-09', daysAdvanced: 1, stoppedReason: 'COMPLETED' });
  });
});

/** The over-cap club (other than CHI) with the most room under the First Apron, managed by the user. */
function overCapUser() {
  const f = fixture();
  const salary = (t: string) => teamSalary(teamSigningState(f.save, t, 2026).books, 2027, f.nsf.lf, { offseason: true });
  const t = f.save.db.select().from(team).all().map(x => x.id).filter(x => x !== 'CHI')
    .filter(x => salary(x) > f.nsf.lf.cap && salary(x) < f.nsf.lf.apron1 - 8_000_000)
    .sort((a, b) => salary(a) - salary(b) || a.localeCompare(b))[0]!;
  expect(t).toBeDefined();
  f.save.db.update(saveMeta).set({ userTeamId: t }).run();
  const ntmle = (firstYearSalary = 3_000_000, years = 2, raisePct = .05) =>
    createOfferSheet(f.save, { playerId: f.pid, years, firstYearSalary, raisePct, mechanism: 'NT_MLE' });
  return { ...f, team: t, salary, ntmle };
}

describe('NT-MLE offer sheets (user-approved 2026-11-07)', { timeout: 60_000 }, () => {
  it('lets an over-cap team offer from its NT-MLE but not from cap room, within the exception and the First Apron', () => {
    const f = overCapUser();
    const before = savedRows(f.save);
    expect(failure(() => createOfferSheet(f.save, { playerId: f.pid, years: 2, firstYearSalary: 3_000_000, raisePct: .05 }))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
    expect(failure(() => f.ntmle(f.nsf.lf.ntMLE + 1_000))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
    expect(failure(() => f.ntmle(3_000_000, 2, .06))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
    expect(failure(() => createOfferSheet(f.save, { playerId: f.pid, years: 2, firstYearSalary: 3_000_000, raisePct: 0, mechanism: 'BAE' }))).toEqual([400, 'INVALID_OFFER_SHEET']);
    expect(savedRows(f.save)).toBe(before);
    expect(f.ntmle().proposal).toMatchObject({ mechanism: 'NT_MLE', salaries: [3_000_000, 3_150_000], offeringTeamId: f.team });
    // The sheet would take a team near the First Apron over the hard cap its use triggers.
    const g = overCapUser();
    g.save.db.update(contractYear).set({ baseSalary: g.nsf.lf.apron1 }).where(eq(contractYear.id,
      g.save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().find(y => y.teamId === g.team)!.id)).run();
    expect(failure(() => g.ntmle())).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
  });

  it('reserves the exception, the salary and the First Apron hard cap in signing and trade books, then consumes the NT-MLE exactly once', () => {
    const f = overCapUser();
    f.ntmle();
    date(f.save, '2027-07-07');
    expect(respondToOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    const row = f.save.db.select().from(offerSheet).get()!;
    expect(row.terms.mechanism).toBe('NT_MLE');
    const st = teamSigningState(f.save, f.team, 2026);
    expect(st.books.capHolds).toContainEqual({ playerId: `offer-sheet:${row.id}`, amount: 3_000_000, renounced: false });
    expect(st.exceptionUsed.NT_MLE).toBe(3_000_000);
    expect(st.hardCap).toBe('APRON1');
    // Any other NT-MLE signing now sees only the remainder.
    expect(failure(() => createOffer(f.save, { playerId: f.save.db.select().from(freeAgent).where(eq(freeAgent.type, 'UFA')).get()!.playerId,
      mechanism: 'NT_MLE', years: 2, firstYearSalary: f.nsf.lf.ntMLE - 1_000_000, raisePct: 0 }))?.[1]).toMatch(/ILLEGAL|INVALID|UNAVAILABLE/);
    const { p: trade } = swap({ ...f, offering: f.team, room: () => f.nsf.lf.apron1 - f.salary(f.team) }, free => [0, Math.min(free, 2_000_000)]);
    expect(validateTradeProposal(f.save, trade).validation.teams[f.team]!.preSalary).toBe(teamSalary(st.books, 2027, f.nsf.lf, { offseason: true }));
    const { p: over } = swap({ ...f, offering: f.team, room: () => f.nsf.lf.apron1 - f.salary(f.team) }, free => [free + 100_000, free + 6_000_000]);
    expect(validateTradeProposal(f.save, over).blockers).toContainEqual(expect.objectContaining({ code: 'OFFER_SHEET_ROOM_RESERVED', detail: expect.stringMatching(/First Apron/) }));
    date(f.save, '2027-07-08');
    expect(resolveOfferSheets(f.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const k = f.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${f.pid}`)).get()!;
    expect(k).toMatchObject({ teamId: f.team, mechanism: 'NT_MLE', offerSheetArenasAveraging: false });
    const ex = f.save.db.select().from(capException).where(and(eq(capException.teamId, f.team), eq(capException.type, 'NT_MLE'), eq(capException.season, 2027))).all();
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ originalAmount: f.nsf.lf.ntMLE, remainingAmount: f.nsf.lf.ntMLE - 3_000_000, usedBy: [k.id] });
    expect(f.save.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, f.team), eq(teamSeasonSnapshot.season, 2027))).get()?.hardCapLevel).toBe('APRON1');
    const after = teamSigningState(f.save, f.team, 2026);
    expect(after.exceptionUsed.NT_MLE).toBe(3_000_000);
    expect(after.books.capHolds.some(h => h.playerId.startsWith('offer-sheet:'))).toBe(false);
    const rows = savedRows(f.save);
    expect(resolveOfferSheets(f.save, TINY)).toEqual([]);
    expect(savedRows(f.save)).toBe(rows);
  });
});

describe('Arenas offer sheets (secondary-sourced, user-approved 2026-11-07)', { timeout: 60_000 }, () => {
  /** Give the user's (most-room) team room for the average by renouncing its UFA holds. */
  function arenasFixture() {
    const f = fixture();
    const held = new Set(offseasonSettings(f.save).qoHeld?.[2027] ?? []);
    for (const h of f.save.db.select().from(capHold).where(and(eq(capHold.teamId, f.offering), eq(capHold.season, 2027), eq(capHold.renounced, false))).all()) {
      if (h.playerId && !held.has(h.playerId)) f.save.db.update(capHold).set({ renounced: true, renounceDate: '2027-07-06' }).where(eq(capHold.id, h.id)).run();
    }
    const lf = f.nsf.lf;
    const max = maxSalaryFor(0, lf);
    const legal = [lf.ntMLE, Math.round(lf.ntMLE * 1.05), max, max];
    const make = (salaries: number[]) => createOfferSheet(f.save, { playerId: f.pid, years: salaries.length, firstYearSalary: salaries[0]!, raisePct: 0, salaries });
    return { ...f, lf, max, legal, make, average: legal.reduce((a, b) => a + b, 0) / 4 };
  }

  it.skip('accepts an Arenas schedule and rejects a year three above the maximum, a wrong year-two raise, and room below the average', () => {
    const f = arenasFixture();
    const before = savedRows(f.save);
    expect(failure(() => f.make([f.legal[0]!, f.legal[1]!, f.max + 1_000, f.max + 1_000]))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
    expect(failure(() => f.make([f.legal[0]!, Math.round(f.lf.ntMLE * 1.04), f.max, f.max]))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
    expect(savedRows(f.save)).toBe(before);
    expect(f.make(f.legal).proposal).toMatchObject({ salaries: f.legal, mechanism: 'CAP_ROOM' });
    // Without the renounced holds the same team cannot fit the average.
    const g = fixture();
    expect(g.room(g.offering)).toBeLessThan(f.average);
    expect(failure(() => createOfferSheet(g.save, { playerId: g.pid, years: 4, firstYearSalary: f.legal[0]!, raisePct: 0, salaries: f.legal }))).toEqual([422, 'ILLEGAL_OFFER_SHEET']);
  });

  it('books the average for the offering team after a decline, and the actual schedule for a prior team that matches without room', () => {
    const declined = arenasFixture();
    declined.make(declined.legal);
    date(declined.save, '2027-07-07');
    expect(respondToOfferSheets(declined.save, { shareFor: () => .03 }).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    const row = declined.save.db.select().from(offerSheet).get()!;
    expect(row.arenasProvision).toBe(true);
    expect(teamSigningState(declined.save, declined.offering, 2026).books.capHolds).toContainEqual({ playerId: `offer-sheet:${row.id}`, amount: declined.average, renounced: false });
    date(declined.save, '2027-07-08');
    expect(resolveOfferSheets(declined.save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const k = declined.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${declined.pid}`)).get()!;
    expect(k).toMatchObject({ teamId: declined.offering, offerSheetArenasAveraging: true });
    const years = declined.save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().sort((a, b) => a.season - b.season);
    expect(years.map(y => y.baseSalary)).toEqual(declined.legal);
    expect(years.reduce((a, y) => a + y.capHit, 0)).toBe(declined.legal.reduce((a, b) => a + b, 0));
    for (const y of years) expect(Math.abs(y.capHit - declined.average)).toBeLessThanOrEqual(1);
    const booked = teamSigningState(declined.save, declined.offering, 2026).books.contracts.find(c => c.id === k.id)!;
    expect(Math.abs(capHit(booked, 2027) - declined.average)).toBeLessThanOrEqual(1);

    const matched = arenasFixture();
    matched.make(matched.legal);
    matched.save.db.update(saveMeta).set({ userTeamId: 'CHI' }).run();
    date(matched.save, '2027-07-07');
    expect(respondToOfferSheets(matched.save, { shareFor: () => .03 }).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
    date(matched.save, '2027-07-08');
    const [dto] = incomingOfferSheets(matched.save, offseasonContext(matched.save));
    expect(dto!.match).toMatchObject({ legal: true, violations: [] });
    expect(matched.room('CHI')).toBeLessThan(matched.lf.ntMLE);
    const sheetId = matched.save.db.select().from(offerSheet).get()!.id;
    expect(decideOfferSheetMatch(matched.save, sheetId, { match: true, expectedSalaries: matched.legal })).toEqual({ applied: true, outcome: 'MATCHED' });
    const m = matched.save.db.select().from(contract).where(eq(contract.id, `sheet-2027-${matched.pid}`)).get()!;
    expect(m).toMatchObject({ teamId: 'CHI', offerSheetArenasAveraging: false });
    expect(matched.save.db.select().from(contractYear).where(eq(contractYear.contractId, m.id)).all().map(y => y.capHit).sort((a, b) => a - b))
      .toEqual([...matched.legal].sort((a, b) => a - b));
  });
});

it.each([
  [1, 'CAP_ROOM', false, false], [2, 'CAP_ROOM', false, false], [2, 'CAP_ROOM', true, false],
  [1, 'NT_MLE', false, false], [2, 'NT_MLE', false, false], [2, 'NT_MLE', true, false],
  [1, 'CAP_ROOM', false, true], [2, 'CAP_ROOM', false, true],
  [1, 'NT_MLE', false, true], [2, 'NT_MLE', false, true],
] as const)('protects binding sheets from late retained round %s manual rookie signing (%s, two-way=%s, affordable=%s)', async (round, mechanism, twoWay, affordable) => {
  const f = fixture();
  const { save, offering, nsf } = f;
  save.sqlite.transaction(() => ensureProjectedRookieScale(save, 2027)).immediate();
  const rookie = 'review-rookie';
  save.db.insert(person).values({ id: rookie, firstName: 'Review', lastName: 'Rookie', nationality: [], kind: 'PLAYER' }).run();
  save.db.insert(player).values({ personId: rookie, positions: ['SF'], yos: 0, draftYear: 2027, draftRound: round, draftPick: 1, draftTeamId: offering, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  save.db.insert(draftPick).values({ id: 'review-pick', draftYear: 2027, round, originalOwnerId: offering, currentOwnerId: offering, resolvedPickNumber: 1, resolvedPlayerId: rookie, frozenPermanent: false, penaltyMoveToEnd: false, extinguished: false }).run();
  retainDraftRights(save, { playerId: rookie });
  const terms = draftRights(save, 2027).rights.find(r => r.playerId === rookie)!.terms!;
  expect(terms).toBeTruthy();
  // First-round 120% salary is already reserved by the authoritative unsigned-rights hold.
  if(round===1) expect(teamSigningState(save,offering,2026).books.capHolds.find(h=>h.playerId===rookie)?.amount).toBe(terms.salaries[0]);
  if (affordable)
    save.db.insert(capHold).values({ id: 'rookie-own-hold', teamId: offering, season: 2027, playerId: rookie, amount: 1000000, kind: 'NON_BIRD', renounced: false }).run();
  const own = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === offering).sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
  expect(own.baseSalary - 10000000).toBeGreaterThan(4000000);
  save.db.update(contractYear).set({ baseSalary: own.baseSalary - 10000000, capHit: own.baseSalary - 10000000 }).where(eq(contractYear.id, own.id)).run();
  const held = save.db.select().from(capHold).all().find(h => h.teamId === offering && h.season === 2027 && h.playerId && !h.renounced)!;
  expect(held).toBeTruthy();
  const reserve = 9000000 + (affordable ? terms.salaries[0]! : 0);
  const amount = held.amount + f.room(offering) - reserve;
  expect(amount).toBeGreaterThan(0);
  save.db.update(capHold).set({ amount }).where(eq(capHold.id, held.id)).run();
  const priorSalary = teamSalary(teamSigningState(save, 'CHI', 2026).books, 2027, nsf.lf, { offseason: true });
  const other = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === 'CHI').sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
  const adjusted = other.baseSalary + nsf.lf.apron1 - priorSalary;
  expect(adjusted).toBeGreaterThan(0);
  save.db.update(contractYear).set({ baseSalary: adjusted, capHit: adjusted }).where(eq(contractYear.id, other.id)).run();
  save.db.insert(teamSeasonSnapshot).values({ id: 'review-hardcap', teamId: 'CHI', season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
  // NT-MLE cases leave only $1M below the First Apron after the sheet.
  if (mechanism === 'NT_MLE') {
    const salary = teamSalary(teamSigningState(save, offering, 2026).books, 2027, nsf.lf, { offseason: true });
    save.db.update(capHold).set({ amount: amount + nsf.lf.apron1 - reserve - salary }).where(eq(capHold.id, held.id)).run();
  }
  createOfferSheet(save, { playerId: f.pid, years: 2, firstYearSalary: 8000000, raisePct: .05, mechanism });
  date(save, '2027-07-07');
  expect(respondToOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
  const beforeRoom = f.room(offering);
  const app = Fastify();
  registerDraftRoutes(app, save);
  try {
    const before = savedRows(save);
    const payload = { playerId: rookie, scalePct: 120, ...(twoWay ? { mechanism: 'TWO_WAY_SLOT' } : {}) };
    if (affordable || round===1) {
      save.sqlite.exec("CREATE TEMP TRIGGER fail_rookie_ledger BEFORE INSERT ON transaction_ledger BEGIN SELECT RAISE(ABORT, 'late rookie write'); END");
      try {
        expect((await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload })).statusCode).toBe(500);
        expect(savedRows(save)).toBe(before);
      }
      finally {
        save.sqlite.exec('DROP TRIGGER fail_rookie_ledger');
      }
    }
    const response = await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload });
    if (twoWay) {
      expect(response.statusCode).toBe(200);
      expect(f.room(offering)).toBe(beforeRoom);
      expect(save.db.select().from(contract).where(eq(contract.playerId, rookie)).get()?.type).toBe('TWO_WAY');
    }
    else if (affordable || round===1) {
      expect(response.statusCode).toBe(200);
      expect(f.room(offering)).toBe(round===1 ? beforeRoom : beforeRoom - terms.salaries[0]! + 1000000);
      expect(teamSigningState(save,offering,2026).books.capHolds.some(h=>h.playerId===rookie)).toBe(false);
      if(round===1) expect(save.db.select().from(contract).where(eq(contract.playerId,rookie)).get()).toMatchObject({type:'ROOKIE_SCALE',mechanism:'ROOKIE_EXCEPTION'});
      expect(save.db.select().from(capHold).where(eq(capHold.id, 'rookie-own-hold')).get()).toBeUndefined();
      expect(draftRights(save, 2027).rights.find(r => r.playerId === rookie)?.status).toBe('SIGNED');
      const committed = savedRows(save);
      expect((await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload })).statusCode).toBe(409);
      expect(savedRows(save)).toBe(committed);
    }
    else {
      expect(response.statusCode).toBe(409);
      expect(savedRows(save)).toBe(before);
      expect(draftRights(save, 2027).rights.find(r => r.playerId === rookie)?.status).toBe('RETAINED');
      expect((await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: { playerId: rookie } })).statusCode).toBe(409);
      expect(savedRows(save)).toBe(before);
      expect(f.room(offering)).toBe(beforeRoom);
    }
    date(save, '2027-07-08');
    expect(resolveOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
    const settled = savedRows(save);
    expect(resolveOfferSheets(save, TINY)).toEqual([]);
    expect(savedRows(save)).toBe(settled);
  }
  finally {
    await app.close();
  }
});
it('protects pending NT_MLE eligibility from a later CAP_ROOM ordinary acceptance despite dollar room', () => {
  const f = fixture();
  const { save, nsf, offering } = f;
  const priorSalary = teamSalary(teamSigningState(save, 'CHI', 2026).books, 2027, nsf.lf, { offseason: true });
  const other = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === 'CHI').sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
  const adjusted = other.baseSalary + nsf.lf.apron1 - priorSalary;
  expect(adjusted).toBeGreaterThan(0);
  save.db.update(contractYear).set({ baseSalary: adjusted, capHit: adjusted }).where(eq(contractYear.id, other.id)).run();
  save.db.insert(teamSeasonSnapshot).values({ id: 'review-hardcap', teamId: 'CHI', season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
  const own = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === offering).sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
  expect(own.baseSalary).toBeGreaterThan(10000000);
  save.db.update(contractYear).set({ baseSalary: own.baseSalary - 10000000, capHit: own.baseSalary - 10000000 }).where(eq(contractYear.id, own.id)).run();
  const ufa = save.db.select().from(freeAgent).all().find(x => x.type === 'UFA' && x.priorTeamId !== offering)!;
  const ordinary = createOffer(save, { playerId: ufa.playerId, mechanism: 'CAP_ROOM', years: 2, firstYearSalary: 4000000, raisePct: 0 }).offer;
  createOfferSheet(save, { playerId: f.pid, years: 2, firstYearSalary: 8000000, raisePct: .05, mechanism: 'NT_MLE' });
  date(save, '2027-07-07');
  expect(respondToOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED']);
  const signedRows = savedRows(save);
  expect(() => save.sqlite.transaction(() => { respondToOffers(save, offseasonContext(save), nsf, '2027-07-07', TINY); throw new Error('reverse response rollback'); }).immediate()).toThrow('reverse response rollback');
  expect(savedRows(save)).toBe(signedRows);
  respondToOffers(save, offseasonContext(save), nsf, '2027-07-07', TINY);
  expect(offseasonSettings(save).offers?.[ordinary.id]?.status).toBe('VOID');
  expect(teamSigningState(save, offering, 2026).usedCapRoom).toBe(false);
  expect(f.room(offering)).toBeGreaterThan(4000000);
  date(save, '2027-07-08');
  expect(resolveOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED']);
  const settled = savedRows(save);
  expect(resolveOfferSheets(save, TINY)).toEqual([]);
  expect(savedRows(save)).toBe(settled);
});
// All proposals are individually legal; player response order determines which mechanism binds.
it.each(['CAP_ROOM', 'NT_MLE'] as const)('keeps mixed multiple-sheet ordering fulfillable when %s signs first', (first) => {
  const f = fixture(':memory:', 3);
  const { save, nsf } = f;
  const offering = 'MEM';
  save.db.update(saveMeta).set({ userTeamId: offering }).run();
  const own = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === offering).sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
  save.db.update(contractYear).set({ baseSalary: own.baseSalary - 10000000, capHit: own.baseSalary - 10000000 }).where(eq(contractYear.id, own.id)).run();
  for (const prior of new Set(f.restricted.map(r => r.c.teamId))) {
    const salary = teamSalary(teamSigningState(save, prior, 2026).books, 2027, nsf.lf, { offseason: true });
    const y = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId === prior).sort((a, b) => b.baseSalary - a.baseSalary)[0]!;
    const adjusted = y.baseSalary + nsf.lf.apron1 - salary;
    expect(adjusted).toBeGreaterThan(0);
    save.db.update(contractYear).set({ baseSalary: adjusted, capHit: adjusted }).where(eq(contractYear.id, y.id)).run();
    save.db.insert(teamSeasonSnapshot).values({ id: 'mixed-hardcap-' + prior, teamId: prior, season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
  }
  const pids = f.restricted.map(r => r.c.playerId).sort();
  const mechanisms = first === 'CAP_ROOM' ? ['CAP_ROOM', 'NT_MLE', 'CAP_ROOM'] as const : ['NT_MLE', 'NT_MLE', 'CAP_ROOM'] as const;
  pids.forEach((pid, i) => createOfferSheet(save, { playerId: pid, years: 2, firstYearSalary: 3000000, raisePct: 0, mechanism: mechanisms[i]! }));
  date(save, '2027-07-07');
  const before = savedRows(save);
  expect(() => save.sqlite.transaction(() => { respondToOfferSheets(save, TINY); throw new Error('mixed signature rollback'); }).immediate()).toThrow('mixed signature rollback');
  expect(savedRows(save)).toBe(before);
  expect(respondToOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_SIGNED', 'OFFER_SHEET_SIGNED']);
  expect(offerSheetProposals(save).filter(p => p.status === 'SIGNED').every(p => p.mechanism === first)).toBe(true);
  expect(offerSheetProposals(save).filter(p => p.status === 'VOID')).toHaveLength(1);
  const state = teamSigningState(save, offering, 2026);
  expect(state.books.capHolds.filter(h => h.playerId.startsWith('offer-sheet:'))).toHaveLength(2);
  expect(state.exceptionUsed.NT_MLE ?? 0).toBe(first === 'NT_MLE' ? 6000000 : 0);
  expect(f.room(offering)).toBeGreaterThan(0);
  date(save, '2027-07-08');
  const pending = savedRows(save);
  expect(() => save.sqlite.transaction(() => { resolveOfferSheets(save, TINY); throw new Error('mixed fulfillment rollback'); }).immediate()).toThrow('mixed fulfillment rollback');
  expect(savedRows(save)).toBe(pending);
  expect(resolveOfferSheets(save, TINY).map(e => e.kind)).toEqual(['OFFER_SHEET_NOT_MATCHED', 'OFFER_SHEET_NOT_MATCHED']);
  const after = teamSigningState(save, offering, 2026);
  expect(after.exceptionUsed.NT_MLE ?? 0).toBe(first === 'NT_MLE' ? 6000000 : 0);
  expect(after.usedCapRoom).toBe(first === 'CAP_ROOM');
  expect(after.books.capHolds.some(h => h.playerId.startsWith('offer-sheet:'))).toBe(false);
  const settled = savedRows(save);
  expect(resolveOfferSheets(save, TINY)).toEqual([]);
  expect(respondToOfferSheets(save, TINY)).toEqual([]);
  expect(savedRows(save)).toBe(settled);
});
