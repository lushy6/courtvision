import Fastify from 'fastify';
import { deriveLeagueFinancials, minSalary, teamSalary } from '@nba/cba';
import {
  ATTRIBUTE_KEYS, contract, contractYear, freeAgent, offerSheet, owner, person, player, playerAttributes, rosterSlot, saveMeta, season, team, teamSeasonSnapshot, type SaveHandle,
} from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { cleanup, fixture, runDraft } from '../draft/testFixture.js';
import { offerSheetReservations } from '../save/offerSheetReservations.js';
import { SaveReader } from '../save/readModel.js';
import { ensureFranchiseOwners } from '../franchise/ownerService.js';
import { advanceOffseason } from './calendar.js';
import { rosterCounts } from './cpuFreeAgency.js';
import { checkSigning, offerContract, teamSigningState, type FaOffer } from './freeAgency.js';
import { averageSalary, nextSeasonFinancials } from './financials.js';
import { rosterFillMinimum, type OfferSheetProposal } from './offerSheets.js';
import { readNamespace } from '../save/namespaceStore.js';
import { offseasonContext } from './options.js';
import { registerOffseasonRoutes } from './routes.js';
import { rolloverReadiness, startNextSeason } from './rollover.js';
import { cpuMinimumFill } from './rosterTrim.js';
import type { MarketModel } from './market.js';
import { lapsePendingOfferSheets } from './offerSheets.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';

afterEach(cleanup);

const USER = 'T05';
const input = { season: 2026 };
const LF = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });

/** Every team at 14 standard contracts (13 veterans + its rookie) on the last offseason day, 2027-10-04. */
function ready() {
  const s = fixture({ financials: 'scale', secondRound: 'published' });
  runDraft(s);
  for (const r of draftRights(s, 2027).rights.filter(r => r.isUser && r.round === 1)) retainDraftRights(s, { playerId: r.playerId });
  resolveCpuRookieRights(s, 2027);
  const divisions = ['ATLANTIC', 'CENTRAL', 'SOUTHEAST', 'NORTHWEST', 'PACIFIC', 'SOUTHWEST'] as const;
  for (const [i, t] of s.db.select().from(team).all().entries()) {
    s.db.update(team).set({ division: divisions[Math.floor(i / 5)]! }).where(eq(team.id, t.id)).run();
    const n = s.db.select().from(contract).where(eq(contract.teamId, t.id)).all().length;
    for (let j = n; j < 14; j++) addPlayer(s, t.id, `vet-${t.id}-${j}`);
  }
  writeOffseasonSettings(s, o => ({ ...o, financials: { 2027: { version: 1, season: 2027, growth: 170_000_000 / 164_961_000 - 1, priorCap: 164_961_000, date: '2027-06-20', lf: LF } } }));
  advanceOffseason(s, draftReadiness, 'day');
  s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  return s;
}

/**
 * This fixture has no 2026 financials, so the save's own market model prices every free agent at
 * his minimum: everyone is WILLING through the real rollover path. Tests of the RELAXED group call
 * the fill directly with this model, under which a public OVR of 80+ asks well above the minimum.
 */
const STAR_MARKET: MarketModel = { shareFor: ovr => (ovr >= 80 ? 0.2 : 0) };
function fillWith(s: SaveHandle, market: MarketModel) {
  return s.sqlite.transaction(() => cpuMinimumFill(s, offseasonContext(s), market)).immediate();
}

function person_(s: SaveHandle, id: string, rating?: { current: number; potential: number }) {
  s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  if (rating) for (const attrKey of ATTRIBUTE_KEYS) {
    s.db.insert(playerAttributes).values({ playerId: id, attrKey, current: rating.current, potential: rating.potential, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
  }
}

function addPlayer(s: SaveHandle, teamId: string, id: string, salary = 3_000_000) {
  person_(s, id);
  s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2026-07-06', startSeason: 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  for (const year of [2026, 2027]) {
    s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId, season: year, baseSalary: salary, capHit: salary, taxHit: salary,
      guaranteeType: 'FULL', guaranteeAmount: salary, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  }
  s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
}

/** An unsigned 2027 free agent. */
function addFa(s: SaveHandle, id: string, rating: number | null, type: 'UFA' | 'RFA' = 'UFA') {
  person_(s, id, rating === null ? undefined : { current: rating, potential: rating });
  s.db.insert(freeAgent).values({ id: `fa-2027-${id}`, playerId: id, season: 2027, type, priorTeamId: 'T29', birdLevel: 'NONE' }).run();
}

/** Drop `n` veterans from a team before the rollover day (as if traded away earlier). */
function shorten(s: SaveHandle, teamId: string, n: number) {
  for (let j = 1; j <= n; j++) {
    s.db.update(contract).set({ terminatedDate: '2027-09-01' }).where(eq(contract.id, `c-vet-${teamId}-${j}`)).run();
    s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, `vet-${teamId}-${j}`)).run();
  }
}

function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

const std = (s: SaveHandle, teamId: string) => rosterCounts(s, 2027).get(teamId)?.standard ?? 0;
const fills = (r: ReturnType<typeof rolloverReadiness>) => (r.rolloverActions?.fills ?? []).map(f => [f.teamId, f.playerId, f.basis]);

describe('pre-rollover minimum-roster safety net (user ruling 2026-11-07)', { timeout: 60_000 }, () => {
  it('fills short CPU teams to exactly 14 at the minimum, best willing OVR first, teams taking turns', () => {
    const s = ready();
    shorten(s, 'T10', 2); shorten(s, 'T11', 1);
    addFa(s, 'w60', 60); addFa(s, 'w55', 55); addFa(s, 'w50', 50); addFa(s, 'w45', 45);
    expect([std(s, 'T10'), std(s, 'T11')]).toEqual([12, 13]);
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(snapshot(s)).toBe(before);
    expect(r.canStartNextSeason).toBe(true);
    // T10, T11, T10 in turn, best public OVR first.
    expect(fills(r)).toEqual([['T10', 'w60', 'WILLING'], ['T11', 'w55', 'WILLING'], ['T10', 'w50', 'WILLING']]);
    expect(r.rolloverActions!.shortAfterFill).toEqual([]);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect([std(s, 'T10'), std(s, 'T11')]).toEqual([14, 14]);
    for (const [teamId, pid] of [['T10', 'w60'], ['T11', 'w55'], ['T10', 'w50']] as const) {
      const c = s.db.select().from(contract).where(eq(contract.playerId, pid)).get()!;
      expect(c).toMatchObject({ teamId, type: 'MINIMUM', mechanism: 'MINIMUM' });
      const years = s.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all();
      expect(years.map(y => [y.season, y.baseSalary])).toEqual([[2027, minSalary(6, LF)]]);
      expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get()).toMatchObject({ teamId, slotType: 'STANDARD' });
      expect(offseasonSettings(s).events?.[`2026:ROLLOVER_FILL:${pid}`]?.kind).toBe('ROLLOVER_MIN_FILL');
      expect(offseasonSettings(s).offers?.[`rollover-fill-2027-${teamId}-${pid}`]).toMatchObject({ status: 'ACCEPTED', mechanism: 'MINIMUM', contractId: c.id });
    }
    expect(offseasonSettings(s).events?.['2026:ROLLOVER_FILL_TEAM:T10']?.summary).toMatch(/from 12 to 14/);
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'w45')).get()!.signedContractId).toBeNull();
  });

  it('a team already at 14 signs nobody', () => {
    const s = ready();
    addFa(s, 'w60', 60);
    const r = rolloverReadiness(s);
    expect(r.rolloverActions!.fills).toEqual([]);
    expect(r.canStartNextSeason).toBe(true);
  });

  it('after the willing players, unsigned UFAs relax their ask on the final day; held-out RFAs do not', () => {
    const s = ready();
    shorten(s, 'T10', 3);
    addFa(s, 'w50', 50); addFa(s, 'r90', 90); addFa(s, 'r85', 85); addFa(s, 'rfa88', 88, 'RFA');
    const r = fillWith(s, STAR_MARKET);
    expect(r.fills.map(f => [f.teamId, f.basis])).toEqual([['T10', 'WILLING'], ['T10', 'RELAXED'], ['T10', 'RELAXED']]);
    expect(r.fills[0]!.playerId).toBe('w50');
    expect(r.fills.slice(1).map(f => f.playerId).sort()).toEqual(['r85', 'r90']);
    // Ranked by public OVR (the scouting view, not the true attributes), as the trim is.
    const pub = new SaveReader(s).publicRatings(['r85', 'r90']);
    expect(r.fills.slice(1).map(f => f.ovr)).toEqual(['r85', 'r90'].map(id => pub.get(id)?.overall ?? 0).sort((a, b) => b - a));
    expect(r.shortAfterFill).toEqual([]);
    expect(std(s, 'T10')).toBe(14);
    expect(offseasonSettings(s).events?.['2026:ROLLOVER_FILL:r90']?.summary).toMatch(/relaxed his ask on the final offseason day/);
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'rfa88')).get()!.signedContractId).toBeNull();
  });

  it.each(['BELOW_FIRST_APRON', 'BELOW_CAP'] as const)('under a hard cap, reserves the cheapest minimum for every open spot and takes the cheap players first (A3 soak fix), respecting owner %s', authority => {
    // The seed-7 NYK case: hard-capped, two spots open, and room for two cheap minimums but not for a
    // better-rated veteran minimum plus a cheap one. Before the fix the veteran signed first and the
    // last spot failed HARD_CAP_EXCEEDED.
    const s = ready();
    ensureFranchiseOwners(s);
    // Exercise both policies against the same tight books: cap room must be reserved for the
    // remaining spots, while owner approval independently decides whether any fill may bind.
    s.db.update(owner).set({ spendingAuthority: authority, budgetTolerance: 1_000_000_000 }).where(eq(owner.teamId, 'T10')).run();
    shorten(s, 'T10', 2);
    addFa(s, 'vet60', 60); addFa(s, 'kid50', 50); addFa(s, 'kid45', 45);
    s.db.update(player).set({ yos: 0 }).where(eq(player.personId, 'kid50')).run();
    s.db.update(player).set({ yos: 0 }).where(eq(player.personId, 'kid45')).run();
    s.db.insert(teamSeasonSnapshot).values({ id: 'hard-cap-t10', teamId: 'T10', season: 2027, hardCapLevel: 'APRON1', isRepeater: false, usedRoomThisSeason: false, apron2Above: false })
      .onConflictDoUpdate({ target: [teamSeasonSnapshot.teamId, teamSeasonSnapshot.season], set: { hardCapLevel: 'APRON1' } }).run();
    const cheap = minSalary(1, LF);
    expect(minSalary(6, LF)).toBeGreaterThan(cheap);
    // Room under Apron 1 (on the validator's own basis) for exactly two cheap minimums plus $10K.
    const nsf = nextSeasonFinancials(s, 2027)!;
    const salary = () => {
      const o: FaOffer = { id: 'probe', season: 2027, playerId: 'kid50', teamId: 'T10', mechanism: 'MINIMUM', salaries: [cheap], raisePct: 0, status: 'PENDING', createdDate: '2027-10-04', decidedDate: null, explanation: null, contractId: null };
      return checkSigning(offerContract(s, o), { playerId: 'kid50', yos: 1, birdRights: 'NONE' }, teamSigningState(s, 'T10', 2026), nsf, averageSalary(s, 2026), '2027-10-04').postSalary - cheap;
    };
    const delta = nsf.lf.apron1 - 2 * cheap - 10_000 - salary();
    const y = s.db.select().from(contractYear).where(eq(contractYear.id, 'c-vet-T10-5-2027')).get()!;
    s.db.update(contractYear).set({ capHit: y.capHit + delta, taxHit: y.taxHit + delta, baseSalary: y.baseSalary + delta }).where(eq(contractYear.id, y.id)).run();
    expect(nsf.lf.apron1 - salary()).toBe(2 * cheap + 10_000);
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(snapshot(s)).toBe(before);
    // Ruling 2026-11-14 (a): the forced floor fill is exempt from the owner limit, so BELOW_CAP fills the same way;
    // the hard-cap reservation still applies.
    expect(fills(r).filter(f => f[0] === 'T10').map(f => f[1]).sort()).toEqual(['kid45', 'kid50']);
    expect(r.rolloverActions!.shortAfterFill).toEqual([]);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(std(s, 'T10')).toBe(14);
  });

  it('PHI soak fix: a 9-man hard-capped roster fills to 14 when the books (without incomplete-roster charges) fit five minimums, and leaves a receipt', () => {
    const s = ready();
    shorten(s, 'T10', 5);
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) { addFa(s, id, 50); s.db.update(player).set({ yos: 0 }).where(eq(player.personId, id)).run(); }
    s.db.insert(teamSeasonSnapshot).values({ id: 'hard-cap-t10', teamId: 'T10', season: 2027, hardCapLevel: 'APRON1', isRepeater: false, usedRoomThisSeason: false, apron2Above: false })
      .onConflictDoUpdate({ target: [teamSeasonSnapshot.teamId, teamSeasonSnapshot.season], set: { hardCapLevel: 'APRON1' } }).run();
    const cheap = minSalary(1, LF);
    const booked = () => teamSalary({ ...teamSigningState(s, 'T10', 2026).books, capHolds: [] }, 2027, LF, { offseason: false });
    // Exactly five cheap minimums plus $10K of room on the books; the validator's own postSalary would add
    // incomplete-roster charges for spots these same signings fill, which the old reserve double-counted.
    const delta = LF.apron1 - 5 * cheap - 10_000 - booked();
    const y = s.db.select().from(contractYear).where(eq(contractYear.id, 'c-vet-T10-6-2027')).get()!;
    s.db.update(contractYear).set({ capHit: y.capHit + delta, taxHit: y.taxHit + delta, baseSalary: y.baseSalary + delta }).where(eq(contractYear.id, y.id)).run();
    expect(LF.apron1 - booked()).toBe(5 * cheap + 10_000);
    const r = fillWith(s, { shareFor: () => 0 });
    expect(r.fills.filter(f => f.teamId === 'T10')).toHaveLength(5);
    expect(r.shortAfterFill.find(x => x.teamId === 'T10')).toBeUndefined();
    const receipt = readNamespace(s, 'rolloverFill') as { seasons: Record<string, { teams: { teamId: string; before: number; filled: number; hardCap: string; refusals: unknown[] }[] }> };
    expect(receipt.seasons['2027']!.teams.find(t => t.teamId === 'T10')).toMatchObject({ before: 9, filled: 5, hardCap: 'APRON1' });
  });

  it('PHI soak fix: hard-cap roster reserves use the attainable 1-YOS minimum, not the 0-YOS one', () => {
    expect(rosterFillMinimum(LF)).toBe(minSalary(1, LF));
    expect(rosterFillMinimum(LF)).toBeGreaterThan(minSalary(0, LF));
  });

  it('ruling 2026-11-14 (b): an exhausted pool is topped up with generated replacement-level free agents', () => {
    const s = ready();
    shorten(s, 'T10', 3);
    addFa(s, 'w50', 50);
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(snapshot(s)).toBe(before);
    expect(fills(r)).toEqual([['T10', 'w50', 'WILLING'], ['T10', 'repl-2027-001', 'REPLACEMENT'], ['T10', 'repl-2027-002', 'REPLACEMENT']]);
    expect(r.rolloverActions!.shortAfterFill).toEqual([]);
    for (const f of r.rolloverActions!.fills.filter(x => x.basis === 'REPLACEMENT')) expect(f.ovr).toBeGreaterThanOrEqual(64), expect(f.ovr).toBeLessThanOrEqual(67);
    expect(r.canStartNextSeason).toBe(true);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(std(s, 'T10')).toBe(14);
    const gen = s.db.select().from(player).where(eq(player.personId, 'repl-2027-001')).get()!;
    expect(gen).toMatchObject({ yos: expect.any(Number), injuryStatus: 'HEALTHY' });
    expect(JSON.stringify(gen.dataQuality)).toMatch(/GAME_CONVENTION:REPLACEMENT_FREE_AGENT_V1/);
  });

  it('ruling 2026-11-14 (c): never fills the user team, and a roster under 14 is a GAME_CONVENTION warning, not a block', () => {
    const s = ready();
    shorten(s, USER, 1);
    addFa(s, 'w60', 60);
    const r = rolloverReadiness(s);
    expect(r.rolloverActions!.fills).toEqual([]);
    expect(r.blockers.filter(b => b.entityId === USER)).toEqual([]);
    const w = r.warnings!.find(b => b.code === 'ROSTER_UNDERMANNED_ROLLOVER_WARNING' && b.entityId === USER)!;
    expect(w.detail).toMatch(/^GAME_CONVENTION:ROSTER_UNDERMANNED_ROLLOVER_V1: .*your roster is not\. Sign free agents to reach 14/);
    expect(r.canStartNextSeason).toBe(true);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(std(s, USER)).toBe(13);
  });

  it('is deterministic, replays as a no-op and rolls back with the rollover', () => {
    const build = () => { const s = ready(); shorten(s, 'T10', 2); shorten(s, 'T12', 1); for (const [id, r] of [['d', 40], ['a', 52], ['b', 52], ['c', 47]] as const) addFa(s, id, r); return s; };
    const a = build(), b = build();
    expect(rolloverReadiness(a).rolloverActions).toEqual(rolloverReadiness(b).rolloverActions);
    // Equal OVRs break by player id.
    expect(fills(rolloverReadiness(a))).toEqual([['T10', 'a', 'WILLING'], ['T12', 'b', 'WILLING'], ['T10', 'c', 'WILLING']]);
    const before = snapshot(a);
    a.sqlite.exec(`CREATE TRIGGER fail_fill BEFORE INSERT ON roster_slot BEGIN SELECT RAISE(ABORT, 'fill injection'); END`);
    expect(() => startNextSeason(a, input)).toThrow('fill injection');
    expect(snapshot(a)).toBe(before);
    a.sqlite.exec('DROP TRIGGER fail_fill');
    startNextSeason(a, input); startNextSeason(b, input);
    const rows = (s: SaveHandle) => JSON.stringify([s.db.select().from(contract).all(), s.db.select().from(contractYear).all(), s.db.select().from(freeAgent).all()]);
    expect(rows(a)).toBe(rows(b));
    const after = snapshot(a);
    expect(startNextSeason(a, input).applied).toBe(false);
    expect(snapshot(a)).toBe(after);
  });

  it('readiness over HTTP previews the same fills the POST applies, writing nothing', async () => {
    const s = ready();
    shorten(s, 'T10', 1);
    addFa(s, 'w60', 60);
    const app = Fastify(); registerOffseasonRoutes(app, s);
    try {
      const before = snapshot(s);
      const got = (await app.inject({ method: 'GET', url: '/api/offseason/rollover' })).json();
      expect(got.canStartNextSeason).toBe(true);
      expect(got.rolloverActions.fills.map((f: { playerId: string }) => f.playerId)).toEqual(['w60']);
      expect(snapshot(s)).toBe(before);
      const posted = await app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: input });
      expect(posted.statusCode).toBe(200);
      expect(s.db.select().from(contract).where(eq(contract.playerId, 'w60')).get()!.teamId).toBe('T10');
    } finally { await app.close(); }
  });
});

describe('offer sheets at rollover (user ruling 2026-11-07)', { timeout: 60_000 }, () => {
  function proposal(s: SaveHandle, id: string, playerId: string): OfferSheetProposal {
    const p: OfferSheetProposal = { id, season: 2027, playerId, offeringTeamId: 'T20', priorTeamId: 'T21', mechanism: 'CAP_ROOM', salaries: [3_000_000, 3_000_000],
      raisePct: 0, status: 'PENDING', createdDate: '2027-10-03', decidedDate: null, explanation: null, sheetId: null };
    writeOffseasonSettings(s, o => ({ ...o, offerSheetProposals: { ...o.offerSheetProposals, [id]: p } }));
    return p;
  }

  it('an unsigned pending proposal lapses with an event and no longer blocks the rollover', () => {
    const s = ready();
    addFa(s, 'rfa-x', 50, 'RFA');
    proposal(s, 'sheet-proposal-1', 'rfa-x');
    const r = rolloverReadiness(s);
    expect(r.blockers.map(b => b.code)).not.toContain('OFFER_SHEETS_PENDING');
    expect(r.rolloverActions!.lapsedOfferSheets).toEqual([expect.objectContaining({ id: 'sheet-proposal-1', stage: 'PROPOSAL', releasedReservation: 0 })]);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(offseasonSettings(s).offerSheetProposals?.['sheet-proposal-1']).toMatchObject({ status: 'LAPSED', decidedDate: '2027-10-04' });
    expect(offseasonSettings(s).events?.['2026:OFFER_SHEET_LAPSED:sheet-proposal-1']?.kind).toBe('OFFER_SHEET_LAPSED');
  });

  it('a signed sheet awaiting a CPU prior team lapses and releases the offering team\'s reserved room', () => {
    const s = ready();
    addFa(s, 'rfa-y', 50, 'RFA');
    s.db.insert(offerSheet).values({ id: 'sheet-2027-rfa-y', playerId: 'rfa-y', offeringTeamId: 'T20', priorTeamId: 'T21',
      terms: { type: 'OFFER_SHEET', mechanism: 'CAP_ROOM', years: [2027, 2028].map(season => ({ season, baseSalary: 4_000_000, guaranteeAmount: 4_000_000, optionType: 'NONE' })) },
      signedDate: '2027-10-03', matchDeadline: '2027-10-05', arenasProvision: false, status: 'PENDING' }).run();
    const holds = () => teamSigningState(s, 'T20', 2026).books.capHolds.filter(h => h.playerId === 'offer-sheet:sheet-2027-rfa-y');
    expect(holds()).toHaveLength(1);
    // Preview and POST agree: both lapse it; preview writes nothing.
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(snapshot(s)).toBe(before);
    expect(r.rolloverActions!.lapsedOfferSheets).toEqual([expect.objectContaining({ id: 'sheet-2027-rfa-y', stage: 'SIGNED', releasedReservation: 4_000_000, offeringTeamId: 'T20' })]);
    expect(r.blockers.map(b => b.code)).not.toContain('OFFER_SHEETS_PENDING');
    s.sqlite.transaction(() => lapsePendingOfferSheets(s, offseasonContext(s))).immediate();
    expect(s.db.select().from(offerSheet).where(eq(offerSheet.id, 'sheet-2027-rfa-y')).get()!.status).toBe('WITHDRAWN');
    expect(offerSheetReservations(s, 2027)).toEqual([]);
    expect(holds()).toEqual([]);
    expect(offseasonSettings(s).events?.['2026:OFFER_SHEET_LAPSED:sheet-2027-rfa-y']?.summary).toMatch(/reserved \$4\.00M .* is released/);
    // Nothing was signed.
    expect(s.db.select().from(contract).where(eq(contract.playerId, 'rfa-y')).all()).toEqual([]);
  });
});
