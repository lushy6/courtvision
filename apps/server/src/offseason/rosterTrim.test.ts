import Fastify from 'fastify';
import { deriveLeagueFinancials } from '@nba/cba';
import {
  ATTRIBUTE_KEYS, capHold, contract, contractYear, deadMoney, freeAgent, inboxMessage, person, player, playerAttributes, rosterSlot, saveMeta, season, team, transactionLedger,
  type SaveHandle,
} from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { draftRights, resolveCpuRookieRights, retainDraftRights } from '../draft/rookies.js';
import { draftReadiness } from '../draft/service.js';
import { cleanup, fixture, runDraft } from '../draft/testFixture.js';
import { SaveReader } from '../save/readModel.js';
import { advanceOffseason } from './calendar.js';
import type { FaOffer } from './freeAgency.js';
import { registerOffseasonRoutes } from './routes.js';
import { rolloverReadiness, startNextSeason } from './rollover.js';
import { rankTrimCandidates } from './rosterTrim.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';

afterEach(cleanup);

const USER = 'T05';
const input = { season: 2026 };

/** The rollover fixture: every team at 14 standard contracts (13 three-million veterans + its rookie), on 2027-10-04. */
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

interface Terms {
  type?: 'STANDARD' | 'MINIMUM' | 'ROOKIE_SCALE' | 'TWO_WAY';
  /** Next-season (2027) guarantee; later years are fully guaranteed. */
  guarantee?: number;
  salary?: number;
  /** Seasons from 2027 on. */
  years?: number;
  /** Uniform current/potential attribute value, or none (unrated). */
  rating?: { current: number; potential: number };
  startSeason?: number;
}

function addPlayer(s: SaveHandle, teamId: string, id: string, t: Terms = {}) {
  const salary = t.salary ?? 3_000_000;
  const type = t.type ?? 'STANDARD';
  s.db.insert(person).values({ id, firstName: 'Known', lastName: id, nationality: [], kind: 'PLAYER' }).run();
  s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
  s.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type, mechanism: type === 'MINIMUM' ? 'MINIMUM' : type === 'TWO_WAY' ? 'TWO_WAY_SLOT' : 'CAP_ROOM',
    signedDate: '2026-07-06', startSeason: t.startSeason ?? 2026,
    tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
  const seasons = [...(t.startSeason === 2027 ? [] : [2026]), ...Array.from({ length: t.years ?? 1 }, (_, i) => 2027 + i)];
  for (const year of seasons) {
    const g = year === 2027 ? (t.guarantee ?? salary) : salary;
    s.db.insert(contractYear).values({ id: `c-${id}-${year}`, contractId: `c-${id}`, teamId, season: year, baseSalary: salary, capHit: salary, taxHit: salary,
      guaranteeType: g === salary ? 'FULL' : g === 0 ? 'NONE' : 'PARTIAL', guaranteeAmount: g, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
  }
  s.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: type === 'TWO_WAY' ? 'TWO_WAY' : 'STANDARD', since: '2026-07-06', twoWayActiveGames: 0, isInactive: false }).run();
  if (t.rating) {
    for (const attrKey of ATTRIBUTE_KEYS) {
      s.db.insert(playerAttributes).values({ playerId: id, attrKey, current: t.rating.current, potential: t.rating.potential, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
    }
  }
}

function snapshot(s: SaveHandle) {
  const tables = s.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(t => [t.name, s.sqlite.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

const standardCount = (s: SaveHandle, teamId: string) => rankTrimCandidates(s, teamId, 2027).standard;
const cutIds = (r: ReturnType<typeof rolloverReadiness>, teamId?: string) => (r.rolloverActions?.cuts ?? []).filter(c => !teamId || c.teamId === teamId).map(c => c.playerId);

/** T10 at 18: two tier-1 deals, one expiring minimum (tier 2) and one strong multi-year deal. */
function tieredTeam(s: SaveHandle) {
  addPlayer(s, 'T10', 'ng-good', { guarantee: 0, rating: { current: 70, potential: 70 } });
  addPlayer(s, 'T10', 'pg-bad', { guarantee: 1_000_000, rating: { current: 40, potential: 40 } });
  addPlayer(s, 'T10', 'min-exp', { type: 'MINIMUM', salary: 1_200_000, rating: { current: 30, potential: 30 } });
  addPlayer(s, 'T10', 'star', { years: 3, salary: 20_000_000, rating: { current: 90, potential: 90 } });
}

function pendingOffer(s: SaveHandle, teamId: string, playerId: string, mechanism: FaOffer['mechanism'] = 'MINIMUM') {
  const o: FaOffer = { id: `offer-2027-${teamId}-${playerId}-1`, season: 2027, playerId, teamId, mechanism, salaries: [1_200_000], raisePct: 0, status: 'PENDING',
    createdDate: '2027-10-04', decidedDate: null, explanation: null, contractId: null };
  writeOffseasonSettings(s, off => ({ ...off, offers: { ...off.offers, [o.id]: o } }));
  return o;
}

describe('pre-rollover CPU roster trim (user ruling 2026-11-07)', { timeout: 60_000 }, () => {
  it('cuts tier 1 by lowest OVR, then expiring minimums, and keeps everyone else', () => {
    const s = ready(); tieredTeam(s);
    expect(standardCount(s, 'T10')).toBe(18);
    const r = rolloverReadiness(s);
    expect(r.canStartNextSeason).toBe(true);
    // pg-bad (tier 1, OVR lower) before ng-good (tier 1), then the expiring minimum (tier 2).
    expect(cutIds(r, 'T10')).toEqual(['pg-bad', 'ng-good', 'min-exp']);
    expect(r.rolloverActions!.cuts.filter(c => c.teamId === 'T10').map(c => c.tier)).toEqual([1, 1, 2]);
    expect(cutIds(r)).toEqual(cutIds(r, 'T10'));
  });

  it('tier 3 cuts the lowest OVR plus potential and breaks ties by the smaller dead-cap penalty', () => {
    const s = ready();
    // Every T11 veteran is unrated (OVR 0) with $3M guaranteed; the new deal has the same score but only $1M left.
    addPlayer(s, 'T11', 'cheap-dead', { salary: 1_000_000 });
    addPlayer(s, 'T11', 'young-upside', { rating: { current: 50, potential: 80 } });
    const ranked = rankTrimCandidates(s, 'T11', 2027).ranked;
    expect(ranked.every(c => c.tier === 3)).toBe(true);
    expect(ranked[0]!.playerId).toBe('cheap-dead');
    expect(ranked.at(-1)!.playerId).toBe('young-upside');
    expect(cutIds(rolloverReadiness(s), 'T11')).toEqual(['cheap-dead']);
  });

  it('never cuts this draft\'s first-round rookie, even when it rates lowest', () => {
    const s = ready();
    const rookie = s.db.select().from(contract).where(and(eq(contract.teamId, 'T12'), eq(contract.type, 'ROOKIE_SCALE'))).get()!;
    s.db.delete(playerAttributes).where(eq(playerAttributes.playerId, rookie.playerId)).run();
    for (let i = 0; i < 2; i++) addPlayer(s, 'T12', `good-${i}`, { rating: { current: 80, potential: 85 } });
    const { ranked, protectedCount, standard } = rankTrimCandidates(s, 'T12', 2027);
    expect(standard).toBe(16); expect(protectedCount).toBe(1);
    expect(ranked.map(c => c.contractId)).not.toContain(rookie.id);
    const cut = cutIds(rolloverReadiness(s), 'T12');
    expect(cut).toHaveLength(1); expect(cut).not.toContain(rookie.playerId);
  });

  it('books guaranteed money as dead cap, ends the contract, frees the slot and makes a free agent', () => {
    const s = ready();
    // $2M left in total, under every veteran's $3M, so it is the tier-3 dead-cap tiebreak's first cut.
    addPlayer(s, 'T10', 'long-deal', { years: 2, salary: 1_000_000 });
    addPlayer(s, 'T10', 'keeper', { rating: { current: 75, potential: 75 } });
    const reader = new SaveReader(s); const lf = deriveLeagueFinancials(2027, 170_000_000, { isProjection: true });
    const payrollBefore = reader.teamSalaryFor('T10', 2027, lf);
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'long-deal')).all().map(d => [d.teamId, d.season, d.amount, d.source]))
      .toEqual([['T10', 2027, 1_000_000, 'WAIVE'], ['T10', 2028, 1_000_000, 'WAIVE']]);
    expect(s.db.select().from(contract).where(eq(contract.id, 'c-long-deal')).get()!.terminatedDate).toBe('2027-10-04');
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'long-deal')).get()).toBeUndefined();
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'long-deal')).get()).toMatchObject({ season: 2027, type: 'UFA', priorTeamId: 'T10', birdLevel: 'NONE', signedContractId: null });
    expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.id, 'waive-c-long-deal')).get()).toMatchObject({ type: 'WAIVE', teamId: 'T10', salaryDelta: 0 });
    expect(offseasonSettings(s).events?.['2026:WAIVE:long-deal']?.kind).toBe('WAIVE');
    expect(offseasonSettings(s).events?.['2026:ROSTER_TRIM:T10']?.summary).toMatch(/16 to 15/);
    // The cut deal's salary leaves the books and its guarantee returns as dead money (no double count).
    expect(reader.teamSalaryFor('T10', 2027, lf)).toBe(payrollBefore);
    // History stays: the 2026 year remains on the books, every year from the termination's cap year on is gone.
    expect(reader.teamContracts('T10').find(c => c.id === 'c-long-deal')!.years.map(y => y.season)).toEqual([2026]);
    expect(s.sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('a non-guaranteed cut books no dead money, and a reopened free-agent row renounces the old hold', () => {
    const s = ready();
    addPlayer(s, 'T10', 'nongtd', { guarantee: 0 });
    addPlayer(s, 'T10', 'keeper', { rating: { current: 75, potential: 75 } });
    // nongtd signed this summer after being a free agent with another team's hold.
    s.db.insert(capHold).values({ id: 'hold-2027-nongtd', teamId: 'T20', playerId: 'nongtd', kind: 'NON_BIRD', amount: 4_000_000, season: 2027, renounced: false }).run();
    s.db.insert(freeAgent).values({ id: 'fa-2027-nongtd', playerId: 'nongtd', season: 2027, type: 'UFA', priorTeamId: 'T20', birdLevel: 'NON_BIRD', capHoldId: 'hold-2027-nongtd', signedContractId: 'c-nongtd' }).run();
    startNextSeason(s, input);
    expect(s.db.select().from(deadMoney).where(eq(deadMoney.playerId, 'nongtd')).all()).toEqual([]);
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.id, 'fa-2027-nongtd')).get()).toMatchObject({ signedContractId: null, priorTeamId: 'T10', capHoldId: null });
    expect(s.db.select().from(capHold).where(eq(capHold.id, 'hold-2027-nongtd')).get()).toMatchObject({ renounced: true, renounceDate: '2027-10-04' });
  });

  it('is deterministic across identical saves and replays without writes', () => {
    const a = ready(); const b = ready();
    for (const s of [a, b]) { tieredTeam(s); addPlayer(s, 'T11', 'cheap-dead', { salary: 1_000_000 }); }
    expect(rolloverReadiness(a).rolloverActions).toEqual(rolloverReadiness(b).rolloverActions);
    startNextSeason(a, input); startNextSeason(b, input);
    const rows = (s: SaveHandle) => JSON.stringify([s.db.select().from(deadMoney).all(), s.db.select().from(transactionLedger).all(), s.db.select().from(freeAgent).all()]);
    expect(rows(a)).toBe(rows(b));
    const after = snapshot(a);
    expect(startNextSeason(a, input).applied).toBe(false);
    const future = rolloverReadiness(a);
    expect(future.rolloverActions).toBeNull();
    expect(future.canStartNextSeason).toBe(false);
    expect(future.blockers).toContainEqual(expect.objectContaining({ code: 'DRAFT_HOLD_EVIDENCE_UNAVAILABLE', entityId: USER }));
    expect(snapshot(a)).toBe(after);
  });

  it.each(['dead_money', 'inbox_message'])('rolls the trim back with the rollover on an injected %s failure', table => {
    const s = ready(); tieredTeam(s);
    const before = snapshot(s);
    s.sqlite.exec(`CREATE TRIGGER fail_trim BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'trim injection'); END`);
    expect(() => startNextSeason(s, input)).toThrow('trim injection');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_trim');
    expect(startNextSeason(s, input).applied).toBe(true);
    expect(standardCount(s, 'T10')).toBe(15);
  });

  it('a blocker elsewhere rolls back the trim too (no partial transition)', () => {
    const s = ready(); tieredTeam(s);
    writeOffseasonSettings(s, o => ({ ...o, qoHeld: { 2027: ['pending-right'] } }));
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(r.canStartNextSeason).toBe(false);
    expect(cutIds(r, 'T10')).toHaveLength(3);
    expect(() => startNextSeason(s, input)).toThrow(/QUALIFYING_OFFERS_UNAVAILABLE/);
    expect(snapshot(s)).toBe(before);
  });

  it('never trims the user team; its blocker says what the user can do', () => {
    const s = ready(); tieredTeam(s);
    // The user retained its first-round rights, so it starts at 14 veterans.
    addPlayer(s, USER, 'user-extra-1', { guarantee: 0 });
    addPlayer(s, USER, 'user-extra-2', { guarantee: 0 });
    expect(standardCount(s, USER)).toBe(16);
    const r = rolloverReadiness(s);
    expect(cutIds(r, USER)).toEqual([]);
    expect(cutIds(r, 'T10')).toHaveLength(3);
    const blocker = r.blockers.find(b => b.code === 'ROSTER_NOT_SEASON_READY' && b.entityId === USER)!;
    expect(blocker.detail).toMatch(/your roster is not\. Trade or waive players from your roster to reach 15\./);
    expect(r.blockers.filter(b => b.code === 'ROSTER_NOT_SEASON_READY').map(b => b.entityId)).toEqual([USER]);
    const before = snapshot(s);
    expect(() => startNextSeason(s, input)).toThrow(/ROSTER_NOT_SEASON_READY/);
    expect(snapshot(s)).toBe(before);
  });

  it('fallback: reports a CPU team still over the limit when only protected rookie deals remain', () => {
    const s = ready();
    // Not reachable through CPU signings (see the rookie-rights guard); a direct write stands in for it.
    for (let i = 0; i < 16; i++) addPlayer(s, 'T14', `prot-${i}`, { type: 'ROOKIE_SCALE', startSeason: 2027, years: 2 });
    const r = rolloverReadiness(s);
    // 13 veterans are cut; the real rookie and the 16 written deals are protected.
    expect(cutIds(r, 'T14')).toHaveLength(13);
    expect(r.rolloverActions!.overLimitAfterTrim).toEqual([{ teamId: 'T14', standard: 17 }]);
    expect(r.blockers).toContainEqual(expect.objectContaining({ code: 'ROSTER_NOT_SEASON_READY', entityId: 'T14' }));
  });
});

describe('rookie-rights guard (fallback, Option a)', { timeout: 60_000 }, () => {
  it('keeps a CPU first-round right unsigned once the team holds 15 protected rookie deals', () => {
    const s = fixture({ financials: 'scale', secondRound: 'published' });
    runDraft(s);
    for (let i = 0; i < 15; i++) addPlayer(s, 'T13', `prot-${i}`, { type: 'ROOKIE_SCALE', startSeason: 2027, years: 2 });
    const res = resolveCpuRookieRights(s, 2027);
    const right = draftRights(s, 2027).rights.find(r => r.teamId === 'T13' && r.round === 1)!;
    expect(right.status).toBe('RETAINED');
    expect(right.reason).toMatch(/already has 15 2027 first-round rookie-scale contracts/);
    expect(res.retained.map(r => r.teamId)).toContain('T13');
    expect(res.signed.some(x => x.teamId === 'T12')).toBe(true);
    // Idempotent: a rerun with unchanged inputs writes nothing.
    const before = snapshot(s); resolveCpuRookieRights(s, 2027); expect(snapshot(s)).toBe(before);
  });
});

describe('pending offers at rollover (user ruling 2026-11-07)', { timeout: 60_000 }, () => {
  it('lapses CPU and user offers, records events and a user inbox note, and no longer blocks', () => {
    const s = ready();
    addPlayer(s, 'T29', 'fa-target', {});
    s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'fa-target')).run();
    s.db.delete(contract).where(eq(contract.id, 'c-fa-target')).run();
    s.db.insert(freeAgent).values({ id: 'fa-2027-fa-target', playerId: 'fa-target', season: 2027, type: 'UFA', priorTeamId: 'T29', birdLevel: 'NONE' }).run();
    const cpu = pendingOffer(s, 'T20', 'fa-target', 'TWO_WAY_SLOT');
    const mine = pendingOffer(s, USER, 'fa-target');
    const before = snapshot(s);
    const r = rolloverReadiness(s);
    expect(r.blockers.map(b => b.code)).not.toContain('OFFERS_PENDING');
    expect(r.canStartNextSeason).toBe(true);
    expect(r.rolloverActions!.lapsedOffers.map(o => [o.offerId, o.user])).toEqual([[cpu.id, false], [mine.id, true]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
    expect(snapshot(s)).toBe(before);
    expect(startNextSeason(s, input).applied).toBe(true);
    const offers = offseasonSettings(s).offers!;
    for (const o of [cpu, mine]) expect(offers[o.id]).toMatchObject({ status: 'LAPSED', decidedDate: '2027-10-04' });
    expect(offseasonSettings(s).events?.[`2026:OFFER_LAPSED:${cpu.id}`]?.kind).toBe('OFFER_LAPSED');
    expect(s.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-lapsed-${mine.id}`)).get()).toBeDefined();
    // Nothing was signed by the lapse.
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'fa-target')).get()!.signedContractId).toBeNull();
  });

  it('CPU teams make no new offers on the last offseason day (they still do the day before)', () => {
    const run = (from: string) => {
      const s = ready();
      // One CPU team one standard contract short, and an available minimum-salary free agent.
      s.db.update(contract).set({ terminatedDate: '2027-09-01' }).where(eq(contract.id, 'c-vet-T20-1')).run();
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'vet-T20-1')).run();
      addPlayer(s, 'T29', 'fa-min', {});
      s.db.delete(rosterSlot).where(eq(rosterSlot.playerId, 'fa-min')).run();
      s.db.delete(contract).where(eq(contract.id, 'c-fa-min')).run();
      s.db.insert(freeAgent).values({ id: 'fa-2027-fa-min', playerId: 'fa-min', season: 2027, type: 'UFA', priorTeamId: 'T29', birdLevel: 'NONE' }).run();
      s.db.update(saveMeta).set({ currentDate: from }).run();
      advanceOffseason(s, draftReadiness, 'day');
      return Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.teamId === 'T20' && o.status === 'PENDING');
    };
    expect(run('2027-10-02')).toHaveLength(1);
    expect(run('2027-10-03')).toHaveLength(0);
  });

  it('readiness and the rollover agree over HTTP: GET writes nothing, POST applies the same transition', async () => {
    const s = ready(); tieredTeam(s);
    const app = Fastify(); registerOffseasonRoutes(app, s);
    try {
      const before = snapshot(s);
      const got = (await app.inject({ method: 'GET', url: '/api/offseason/rollover' })).json();
      expect(got.canStartNextSeason).toBe(true);
      expect(got.rolloverActions.cuts.map((c: { playerId: string }) => c.playerId)).toEqual(['pg-bad', 'ng-good', 'min-exp']);
      expect(snapshot(s)).toBe(before);
      const posted = await app.inject({ method: 'POST', url: '/api/offseason/rollover', payload: input });
      expect(posted.statusCode).toBe(200);
      expect(posted.json().result.applied).toBe(true);
      expect(s.db.select().from(transactionLedger).where(eq(transactionLedger.type, 'WAIVE')).all().map(l => l.playerIds[0]).sort()).toEqual(['min-exp', 'ng-good', 'pg-bad']);
    } finally { await app.close(); }
  });

  it('is a no-op before the last offseason day', () => {
    const s = ready(); tieredTeam(s);
    s.db.update(saveMeta).set({ currentDate: '2027-09-20' }).run();
    const r = rolloverReadiness(s);
    expect(r.rolloverActions).toBeNull();
    expect(r.blockers.map(b => b.code)).toEqual(expect.arrayContaining(['ROLLOVER_DATE_REQUIRED', 'ROSTER_NOT_SEASON_READY']));
  });
});
