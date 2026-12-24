import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hardCapLine, minSalary, teamSalary } from '@nba/cba';
import { addDays, deriveSeed, Rng, type IsoDate } from '@nba/core';
import { capHold, contract, contractYear, freeAgent, openSaveDb, owner, player, playoffSeries, rosterSlot, saveMeta, season, team, teamSeasonSnapshot, trade, tradeAsset, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as freeAgencyService from './freeAgency.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import {
  cpuBudget, cpuBudgetTiers, CPU_BUDGET_TIERS, cpuOffers, inMinimumPivot, inRejectionCooldown, MAX_ATTEMPTS, ownerBudgets, PROVISIONAL_CPU_BUDGET,
  REJECTION_COOLDOWN_DAYS, RETRY_DAYS, rosterCounts, type BudgetTier,
} from './cpuFreeAgency.js';
import { strengthSeason, teamStrengths } from '../transactions/acceptance.js';
import { SaveReader } from '../save/readModel.js';
import { averageSalary, nextSeasonFinancials } from './financials.js';
import { checkSigning, createOffer, offerContract, renounceTeamHold, respondToOffers, teamSigningState, validateOffer, type FaOffer } from './freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, playerProfiles } from './market.js';
import { offseasonContext } from './options.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';
import { expiringContracts } from './qualifyingOffers.js';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { rolloverReadiness } from './rollover.js';
import { prepareRollover } from './rosterTrim.js';

// Require the real dataset: a skipped acceptance test proves no roster invariant.
const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8'));
const draftDone = (_s: SaveHandle, year: number) => ({ year, complete: true, unresolvedPickIds: [] });
const saves: SaveHandle[] = [];
const dirs: string[] = [];
const date = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture(path = ':memory:', seed = 41) {
  const s = createSaveFromLeague(path, league, { name: 'cpu-fa', saveSeed: seed, userTeamId: 'CHI' });
  saves.push(s);
  const meta = s.db.select().from(saveMeta).get()!;
  s.db.update(saveMeta).set({ currentDate: '2027-06-20', settings: { ...meta.settings, cpuTestUnrelated: { keep: true } } }).run();
  s.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC' }).run();
  s.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  // These CPU roster tests are not QO simulations; record explicit synthetic CPU declines rather
  // than inventing terms or starter history to move the calendar.
  const declines = Object.fromEntries(expiringContracts(s, 2026).filter(e => e.qoEligible && e.c.teamId !== 'CHI')
    .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
      season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: CPU declined.' }]));
  writeOffseasonSettings(s, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...declines } }));
  return s;
}
function to(s: SaveHandle, target: string) {
  while (date(s) < target) expect(advanceOffseason(s, draftDone, 'day').stoppedReason).toBe('COMPLETED');
}
function snapshot(s: SaveHandle) {
  return JSON.stringify([
    ...['contract', 'contract_year', 'roster_slot', 'free_agent', 'cap_hold', 'cap_exception', 'team_season_snapshot', 'inbox_message', 'season', 'team'].map(t => s.sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()),
    s.db.select().from(saveMeta).all(),
  ]);
}
function reopen(path: string) { const s = openSaveDb(path); saves.push(s); return s; }
function scratch() { const d = mkdtempSync(join(tmpdir(), 'nba-cpu-fa-')); dirs.push(d); return d; }
function late(s: SaveHandle) {
  to(s, '2027-07-01');
  s.db.update(saveMeta).set({ currentDate: '2027-09-01' }).run();
  s.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
  writeOffseasonSettings(s, o => ({ ...o, offers: {}, cpuAttempts: {} }));
}
function willing(s: SaveHandle, twoWay = false): FaOffer {
  const lf = nextSeasonFinancials(s, 2027)!.lf;
  const model = buildMarketModel(s, 2026);
  const fas = s.db.select().from(freeAgent).where(eq(freeAgent.season, 2027)).all().filter(f => !f.signedContractId);
  const profiles = playerProfiles(s, fas.map(f => f.playerId), date(s));
  const p = [...profiles.values()].find(p => (!twoWay || p.nextYos <= 2) && askingSalary(41, 2027, p, marketSalary(model, p, lf), 60, minSalary(p.nextYos, lf)) === minSalary(p.nextYos, lf))!;
  expect(p).toBeDefined();
  return { id: 'cpu-test-offer', season: 2027, playerId: p.playerId, teamId: 'ATL', mechanism: twoWay ? 'TWO_WAY_SLOT' : 'MINIMUM', salaries: [twoWay ? lf.twoWaySalary : minSalary(p.nextYos, lf)], raisePct: 0, status: 'PENDING', createdDate: '2027-08-31', decidedDate: null, explanation: null, contractId: null };
}
function pending(s: SaveHandle, o: FaOffer) { writeOffseasonSettings(s, off => ({ ...off, offers: { ...off.offers, [o.id]: o } })); }
function answer(s: SaveHandle) { return s.sqlite.transaction(() => respondToOffers(s, offseasonContext(s), nextSeasonFinancials(s, 2027)!, date(s))).immediate(); }
function fundCpuOwners(s: SaveHandle) {
  // These negotiation/replay fixtures promise complete rosters. Historical imported commitments
  // can exceed generated owner policy, so provide explicit funding instead of assuming permission.
  for (const t of s.db.select().from(team).all().filter(t => t.id !== 'CHI')) {
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, t.id)).run();
  }
}

describe('CPU free agency', { timeout: 300_000 }, () => {
  it.each([41, 7, 42])('reads each team signing state once per draw and refreshes it after rollback (seed %i)', seed => {
    const s = fixture(':memory:', seed); late(s); fundCpuOwners(s);
    const ctx = offseasonContext(s), nsf = nextSeasonFinancials(s, 2027)!;
    const model = buildMarketModel(s, 2026);
    const read = vi.spyOn(freeAgencyService, 'teamSigningState');
    const before = snapshot(s);
    const draw = () => {
      let offers: unknown;
      const rollback = new Error('Rollback the diagnostic draw');
      try {
        s.sqlite.transaction(() => {
          cpuOffers(s, ctx, nsf, date(s), model);
          offers = offseasonSettings(s).offers;
          throw rollback;
        }).immediate();
      } catch (error) { if (error !== rollback) throw error; }
      return offers;
    };
    const start = performance.now();
    const first = draw();
    const ids = read.mock.calls.map(([, id]) => id);
    if (process.env.CPU_FA_BENCHMARK === '1') {
      const timings = [performance.now() - start];
      const reads = read.mock.calls.length;
      for (let i = 1; i < 5; i++) {
        const tick = performance.now();
        expect(draw()).toEqual(first);
        timings.push(performance.now() - tick);
      }
      console.log(JSON.stringify({ benchmark: 'cpu-fa-draw', seed, date: date(s),
        timingsMs: timings, teamStateReadsPerDraw: reads,
        offersHash: createHash('sha256').update(JSON.stringify(first)).digest('hex') }));
    }
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBe(new Set(ids).size);
    expect(snapshot(s)).toBe(before);
    read.mockClear();
    expect(draw()).toEqual(first);
    expect(read.mock.calls.map(([, id]) => id)).toEqual(ids);
    expect(snapshot(s)).toBe(before);
  });
  it('includes the managed team only during explicit free agency automation', () => {
    const s = fixture(); late(s);
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, 'CHI')).run();
    const ctx = offseasonContext(s), nsf = nextSeasonFinancials(s, 2027)!;
    const draw = (includeUser: boolean) => s.sqlite.transaction(() => cpuOffers(s, ctx, nsf, date(s), buildMarketModel(s, 2026), includeUser)).immediate();
    draw(false);
    expect(Object.values(offseasonSettings(s).offers ?? {}).some(o => o.teamId === 'CHI')).toBe(false);
    writeOffseasonSettings(s, off => ({ ...off, offers: {}, cpuAttempts: {} }));
    draw(true);
    expect(Object.values(offseasonSettings(s).offers ?? {}).some(o => o.teamId === 'CHI' && o.status === 'PENDING')).toBe(true);
  });

  it('refreshes owner-only policy changes between CPU draws with identical financial books', () => {
    const s = fixture(); late(s); fundCpuOwners(s);
    const nsf = nextSeasonFinancials(s, 2027)!, day = date(s);
    const draw = () => s.sqlite.transaction(() => cpuOffers(s, offseasonContext(s), nsf, day, buildMarketModel(s, 2026))).immediate();
    draw();
    const offers = Object.values(offseasonSettings(s).offers ?? {});
    const target = offers.find(o => {
      const st = teamSigningState(s, o.teamId, 2026);
      return teamSalary({ ...st.books, capHolds: [] }, 2027, nsf.lf, { offseason: false }) > nsf.lf.cap;
    })!.teamId;
    expect(target).toBeDefined();
    const before = s.db.select().from(contractYear).all();
    const holds = s.db.select().from(capHold).all();
    // Only owner policy changes; actual payroll and cap holds are identical for both draws.
    s.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, target)).run();
    writeOffseasonSettings(s, off => ({ ...off, offers: {} }));
    expect(s.db.select().from(capHold).all()).toEqual(holds);
    draw();
    expect(Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.teamId === target)).toEqual([]);
    expect(s.db.select().from(contractYear).all()).toEqual(before);
  });
  it('ruling 2026-11-14 (a): the mandatory CPU minimum fill is exempt from the owner limit', () => {
    const s = fixture(); late(s);
    s.db.update(saveMeta).set({ currentDate: '2027-10-04' }).run();
    s.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, 'BOS')).run();
    const before = snapshot(s);
    const readiness = rolloverReadiness(s);
    expect(readiness.rolloverActions?.fills.filter(f => f.teamId === 'BOS').length).toBeGreaterThan(0);
    expect(readiness.rolloverActions?.shortAfterFill.find(f => f.teamId === 'BOS')).toBeUndefined();
    expect(readiness.blockers.filter(b => b.entityId === 'BOS' && b.code === 'ROSTER_NOT_SEASON_READY')).toEqual([]);
    expect(snapshot(s)).toBe(before);
  });
  it('plans voluntary CPU offers within saved owner policy and reserves minimum-roster funding', () => {
    const s = fixture(); late(s);
    const day = date(s), nsf = nextSeasonFinancials(s, 2027)!;
    s.sqlite.transaction(() => cpuOffers(s, offseasonContext(s), nsf, day, buildMarketModel(s, 2026))).immediate();
    const counts = rosterCounts(s, 2027);
    const offers = Object.values(offseasonSettings(s).offers ?? {});
    expect(offers.length).toBeGreaterThan(0);
    for (const o of offers) {
      const v = validateOffer(s, offseasonContext(s), nsf, o, day);
      expect(v.violations, o.teamId).not.toContainEqual(expect.objectContaining({ code: 'OWNER_SPENDING_LIMIT_EXCEEDED' }));
      if (o.mechanism !== 'MINIMUM' && o.mechanism !== 'TWO_WAY_SLOT') {
        const mine = offers.filter(p => p.teamId === o.teamId && p.mechanism !== 'TWO_WAY_SLOT');
        const missing = Math.max(0, 14 - (counts.get(o.teamId)?.standard ?? 0) - mine.length);
        const st = teamSigningState(s, o.teamId, 2026);
        const signingPlayers = new Set(mine.map(p => p.playerId));
        const reserve = Array.from({ length: missing }, (_, i) => offerContract(s, {
          ...o, playerId: `budget-probe-${i}`, mechanism: 'MINIMUM', salaries: [minSalary(10, nsf.lf)],
        }));
        const plannedSalary = teamSalary({ ...st.books,
          contracts: [...st.books.contracts, ...mine.map(p => offerContract(s, p)), ...reserve],
          capHolds: st.books.capHolds.filter(h => !signingPlayers.has(h.playerId)),
        }, 2027, nsf.lf, { offseason: true });
        expect(checkOwnerSpendingConstraint(s, o.teamId, plannedSalary, 2027).allowed, o.teamId).toBe(true);
      }
    }
    const target = offers[0]!.teamId;
    s.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, target)).run();
    s.db.insert(capHold).values({ id: 'changed-owner-evidence', teamId: target, season: 2027, kind: 'FULL_BIRD', amount: 1_000_000_000, renounced: false }).run();
    writeOffseasonSettings(s, off => ({ ...off, offers: {} }));
    s.sqlite.transaction(() => cpuOffers(s, offseasonContext(s), nsf, day, buildMarketModel(s, 2026))).immediate();
    expect(Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.teamId === target)).toEqual([]);
  });
  it('completes every CPU standard roster legally and deterministically across reopen and replay', () => {
    const dir = scratch();
    const a = fixture(join(dir, 'a.sqlite'));
    fundCpuOwners(a);
    to(a, '2027-07-05');
    const userBefore = a.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all();
    const heldBefore = offseasonSettings(a).qoHeld;
    const copy = join(dir, 'copy.sqlite');
    a.sqlite.prepare('VACUUM INTO ?').run(copy);
    to(a, '2027-10-04');
    let b = reopen(copy);
    to(b, '2027-08-20'); b.close(); b = reopen(copy); to(b, '2027-10-04');
    expect(snapshot(b)).toBe(snapshot(a));
    const counts = rosterCounts(a, 2027);
    const cpus = a.db.select().from(team).all().filter(t => t.id !== 'CHI');
    expect(cpus).toHaveLength(29);
    for (const t of cpus) {
      expect(counts.get(t.id)?.standard, t.id).toBeGreaterThanOrEqual(14);
      expect(counts.get(t.id)?.standard, t.id).toBeLessThanOrEqual(15); // star pursuit may add one above the fill target
      expect(counts.get(t.id)!.twoWay, t.id).toBeLessThanOrEqual(3);
      const st = teamSigningState(a, t.id, 2026);
      const lf = nextSeasonFinancials(a, 2027)!.lf;
      expect(teamSalary(st.books, 2027, lf, { offseason: true }), t.id).toBeLessThanOrEqual(hardCapLine(st.hardCap, lf));
    }
    expect(a.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all()).toEqual(userBefore);
    expect(offseasonSettings(a).qoHeld).toEqual(heldBefore);
    const accepted = Object.values(offseasonSettings(a).offers!).filter(o => o.status === 'ACCEPTED');
    expect(accepted.some(o => o.mechanism === 'MINIMUM')).toBe(true);
    expect(accepted.some(o => o.mechanism === 'TWO_WAY_SLOT')).toBe(true);
    for (const o of accepted) {
      expect(o.teamId).not.toBe('CHI');
      expect(o.createdDate < o.decidedDate!).toBe(true);
      expect(a.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, o.playerId)).all()).toHaveLength(1);
      expect(a.db.select().from(freeAgent).where(eq(freeAgent.playerId, o.playerId)).get()!.signedContractId).toBe(o.contractId);
      expect(offseasonSettings(a).events![`2026:SIGN:${o.playerId}`]).toBeDefined();
    }
    const before = snapshot(a);
    expect(advanceOffseason(a, draftDone, 'day').stoppedReason).toBe('ROLLOVER_REQUIRED');
    expect(snapshot(a)).toBe(before);
    expect(a.db.select().from(saveMeta).get()!.settings.cpuTestUnrelated).toEqual({ keep: true });
  });

  it('bounds retries using persisted counters and revisits only after the cooldown', () => {
    const s = fixture(); late(s);
    const ctx = offseasonContext(s);
    const nsf = nextSeasonFinancials(s, 2027)!;
    const attempts = Object.fromEntries(s.db.select().from(team).all().flatMap(t => s.db.select().from(freeAgent).all().map(f => [`2027:${t.id}:${f.playerId}`, { n: MAX_ATTEMPTS, lastDate: date(s), lastSalary: 1, lastStatus: 'REJECTED' as const }])));
    writeOffseasonSettings(s, off => ({ ...off, cpuAttempts: attempts }));
    expect(s.sqlite.transaction(() => cpuOffers(s, ctx, nsf, date(s), buildMarketModel(s, 2026))).immediate()).toBe(0);
    const later = addDays(date(s) as IsoDate, RETRY_DAYS);
    expect(s.sqlite.transaction(() => cpuOffers(s, { ...ctx, date: later }, nsf, later, buildMarketModel(s, 2026))).immediate()).toBeGreaterThan(0);
    for (const made of Object.values(offseasonSettings(s).offers!)) expect(made.id).toMatch(/-4$/);
  });

  it('after a rejection a team moves on to its next candidate, and skips that player for the cooldown (user ruling 2026-11-07)', () => {
    const s = fixture(); late(s);
    // Cooldown behavior requires a funded alternative candidate; policy refusal is tested separately.
    fundCpuOwners(s);
    const nsf = nextSeasonFinancials(s, 2027)!;
    const run = (day: string) => {
      writeOffseasonSettings(s, off => ({ ...off, offers: {} }));
      s.sqlite.transaction(() => cpuOffers(s, { ...offseasonContext(s), date: day }, nsf, day, buildMarketModel(s, 2026))).immediate();
      return Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.mechanism !== 'TWO_WAY_SLOT');
    };
    const day = '2027-09-02';
    // Baseline: what each team would offer on this day with no rejection on record.
    const baseline = run(day);
    const target = baseline.find(o => o.teamId !== 'CHI')!;
    expect(target).toBeDefined();
    // The player rejected that team's offer yesterday.
    writeOffseasonSettings(s, off => ({ ...off, cpuAttempts: { [`2027:${target.teamId}:${target.playerId}`]: { n: 1, lastDate: '2027-09-01', lastSalary: target.salaries[0]!, lastStatus: 'REJECTED' } } }));
    const next = run(day).filter(o => o.teamId === target.teamId);
    expect(next.map(o => o.playerId)).not.toContain(target.playerId);
    expect(next.length).toBeGreaterThan(0);
    // Still skipped 13 days after the rejection; a VOID answer starts no cooldown.
    expect(inRejectionCooldown({ lastDate: '2027-09-01', lastStatus: 'REJECTED' }, '2027-09-14')).toBe(true);
    expect(inRejectionCooldown({ lastDate: '2027-09-01', lastStatus: 'REJECTED' }, addDays('2027-09-01' as IsoDate, REJECTION_COOLDOWN_DAYS))).toBe(false);
    expect(inRejectionCooldown({ lastDate: '2027-09-01', lastStatus: 'VOID' }, '2027-09-02')).toBe(false);
    expect(run('2027-09-14').filter(o => o.teamId === target.teamId).map(o => o.playerId)).not.toContain(target.playerId);
  });

  it('from September 15 short CPU teams offer only one-year minimums, best public OVR first, several a day (not on September 14)', () => {
    const s = fixture(); late(s);
    const nsf = nextSeasonFinancials(s, 2027)!;
    const lf = nsf.lf;
    const run = (day: string) => {
      writeOffseasonSettings(s, off => ({ ...off, offers: {}, cpuAttempts: {} }));
      s.sqlite.transaction(() => cpuOffers(s, { ...offseasonContext(s), date: day }, nsf, day, buildMarketModel(s, 2026))).immediate();
      return Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.mechanism !== 'TWO_WAY_SLOT');
    };
    expect(inMinimumPivot('2027-09-14', 2027)).toBe(false);
    expect(inMinimumPivot('2027-09-15', 2027)).toBe(true);
    expect(run('2027-09-14').some(o => o.mechanism !== 'MINIMUM')).toBe(true);
    const pivot = run('2027-09-15');
    expect(pivot.length).toBeGreaterThan(0);
    const yos = new Map(s.db.select().from(player).all().map(p => [p.personId, p.yos + 1]));
    for (const o of pivot) expect([o.mechanism, o.salaries]).toEqual(['MINIMUM', [minSalary(yos.get(o.playerId)!, lf)]]);
    const ovr = new SaveReader(s).publicRatings(pivot.map(o => o.playerId));
    const byTeam = new Map<string, number[]>();
    for (const o of pivot) byTeam.set(o.teamId, [...(byTeam.get(o.teamId) ?? []), ovr.get(o.playerId)?.overall ?? 0]);
    for (const [teamId, list] of byTeam) expect(list, teamId).toEqual([...list].sort((a, b) => b - a));
    expect([...byTeam.values()].some(l => l.length >= 2)).toBe(true);
    // Never past 14 standard contracts.
    const counts = rosterCounts(s, 2027);
    for (const [teamId, list] of byTeam) expect((counts.get(teamId)?.standard ?? 0) + list.length, teamId).toBeLessThanOrEqual(14);
  });

  it('under a hard cap, keeps the cheapest minimum in reserve for every open standard spot, veteran minimums included (A3 soak fix)', () => {
    // Reproduces the seed-42 ORL case (hard-capped at Apron 1 by offseason trades, then two 10+ YOS minimums
    // left it 13 standard players and $644K under the line) without the trade branch: a CPU team with
    // several open spots is hard-capped with room for exactly that many of the cheapest minimums.
    const s = fixture(); late(s);
    const nsf = nextSeasonFinancials(s, 2027)!;
    const lf = nsf.lf;
    const day = '2027-09-15';
    fundCpuOwners(s);
    const counts = rosterCounts(s, 2027);
    // The day's seeded team order (as cpuOffers shuffles it), so few teams act before ours and claim cheap players.
    const order = s.db.select({ id: team.id }).from(team).all().map(t => t.id).filter(id => id !== 'CHI').sort();
    const rng = new Rng(deriveSeed(41, 'cpu-fa-order', 2027, day));
    for (let i = order.length - 1; i > 0; i--) { const j = rng.nextInt(0, i); [order[i], order[j]] = [order[j]!, order[i]!]; }
    // The first team in that order with at least two open spots; teams before it fill at most a spot or two each.
    const teamId = order.find(t => (counts.get(t)?.standard ?? 14) <= 12)!;
    const c = counts.get(teamId)!;
    expect(14 - c.standard, teamId).toBeGreaterThanOrEqual(2);
    const open = 14 - c.standard;
    s.db.update(capHold).set({ renounced: true, renounceDate: '2027-09-01' }).where(eq(capHold.teamId, teamId)).run();
    s.db.insert(teamSeasonSnapshot).values({ id: 'hard-cap-reserve', teamId, season: 2027, hardCapLevel: 'APRON1', isRepeater: false, usedRoomThisSeason: false, apron2Above: false })
      .onConflictDoUpdate({ target: [teamSeasonSnapshot.teamId, teamSeasonSnapshot.season], set: { hardCapLevel: 'APRON1' } }).run();
    const fas = s.db.select().from(freeAgent).where(eq(freeAgent.season, 2027)).all().filter(f => !f.signedContractId);
    const profiles = playerProfiles(s, fas.map(f => f.playerId), day);
    const cheapest = Math.min(...[...profiles.values()].map(p => minSalary(p.nextYos, lf)));
    expect(cheapest).toBeLessThan(minSalary(10, lf));
    // Room for exactly `open` cheapest minimums plus $50K: any pricier minimum strands the last spot.
    // Hard-cap salary on the validator's own basis: a probe minimum signing's post-signing salary, less its salary.
    const probeId = [...profiles.values()].find(p => minSalary(p.nextYos, lf) === cheapest)!.playerId;
    const payroll = () => {
      const o: FaOffer = { id: 'probe', season: 2027, playerId: probeId, teamId, mechanism: 'MINIMUM', salaries: [cheapest], raisePct: 0, status: 'PENDING', createdDate: day, decidedDate: null, explanation: null, contractId: null };
      return checkSigning(offerContract(s, o), { playerId: probeId, yos: profiles.get(probeId)!.nextYos, birdRights: 'NONE' }, teamSigningState(s, teamId, 2026), nsf, averageSalary(s, 2026), day).postSalary - cheapest;
    };
    const y = s.db.select().from(contractYear).where(eq(contractYear.teamId, teamId)).all().find(y => y.season === 2027 && y.capHit > 5_000_000)!;
    const delta = lf.apron1 - open * cheapest - 50_000 - payroll();
    s.db.update(contractYear).set({ capHit: y.capHit + delta, taxHit: y.taxHit + delta, baseSalary: y.baseSalary + delta }).where(eq(contractYear.id, y.id)).run();
    expect(lf.apron1 - payroll()).toBe(open * cheapest + 50_000);
    writeOffseasonSettings(s, off => ({ ...off, offers: {}, cpuAttempts: {} }));
    s.sqlite.transaction(() => cpuOffers(s, { ...offseasonContext(s), date: day }, nsf, day, buildMarketModel(s, 2026))).immediate();
    const mine = Object.values(offseasonSettings(s).offers ?? {}).filter(o => o.teamId === teamId && o.mechanism !== 'TWO_WAY_SLOT');
    expect(mine.length, teamId).toBeGreaterThan(0);
    // Every offer is at the cheapest minimum, and the open spots left can still be filled under the line.
    for (const o of mine) expect(o.salaries, o.playerId).toEqual([cheapest]);
    const committed = mine.reduce((a, o) => a + o.salaries[0]!, 0);
    expect(payroll() + committed + (open - mine.length) * cheapest).toBeLessThanOrEqual(lf.apron1);
  });

  it.skip('renounces stranded CPU holds atomically to make room, without touching restricted rights', () => {
    const s = fixture(); late(s);
    const own = s.db.select().from(freeAgent).where(eq(freeAgent.priorTeamId, 'ATL')).all().find(f => f.capHoldId)!;
    s.db.update(capHold).set({ amount: 1_000_000_000 }).where(eq(capHold.id, own.capHoldId!)).run();
    s.db.insert(teamSeasonSnapshot).values({ id: 'renounce-hard-cap', teamId: 'ATL', season: 2027, hardCapLevel: 'APRON1', isRepeater: false, usedRoomThisSeason: false, apron2Above: false }).run();
    const held = offseasonSettings(s).qoHeld;
    const run = () => s.sqlite.transaction(() => cpuOffers(s, offseasonContext(s), nextSeasonFinancials(s, 2027)!, date(s), buildMarketModel(s, 2026))).immediate();
    const before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_hold BEFORE UPDATE ON cap_hold BEGIN SELECT RAISE(ABORT, 'hold rollback'); END");
    expect(run).toThrow('hold rollback');
    expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_hold'); run();
    expect(s.db.select().from(capHold).where(eq(capHold.id, own.capHoldId!)).get()).toMatchObject({ renounced: true, renounceDate: date(s) });
    expect(offseasonSettings(s).events![`2026:RENOUNCE:${own.playerId}`]).toMatchObject({ kind: 'RENOUNCE' });
    expect(offseasonSettings(s).qoHeld).toEqual(held);
    expect(s.sqlite.transaction(() => renounceTeamHold(s, offseasonContext(s), 'ATL', own.playerId)).immediate()).toEqual({ applied: false });
  });

  it('rolls back a failed CPU signing day, survives reopen, and retries exactly once', () => {
    const path = join(scratch(), 'rollback.sqlite');
    let s = fixture(path); to(s, '2027-07-05');
    const before = snapshot(s);
    s.sqlite.exec("CREATE TRIGGER fail_cpu_slot BEFORE INSERT ON roster_slot BEGIN SELECT RAISE(ABORT, 'CPU rollback'); END");
    expect(() => advanceOffseason(s, draftDone, 'day')).toThrow('CPU rollback');
    expect(snapshot(s)).toBe(before);
    s.close(); s = reopen(path); expect(snapshot(s)).toBe(before);
    s.sqlite.exec('DROP TRIGGER fail_cpu_slot');
    expect(advanceOffseason(s, draftDone, 'day').events.some(e => e.kind === 'SIGN')).toBe(true);
    const signed = s.db.select().from(contract).where(eq(contract.startSeason, 2027)).all();
    expect(answer(s)).toEqual([]);
    expect(s.db.select().from(contract).where(eq(contract.startSeason, 2027)).all()).toEqual(signed);
  });

  it('voids a stale CPU offer after another signing without rolling back the day', () => {
    const s = fixture(); late(s);
    const o = willing(s); pending(s, o);
    s.db.update(freeAgent).set({ signedContractId: s.db.select().from(contract).get()!.id }).where(eq(freeAgent.playerId, o.playerId)).run();
    const before = s.db.select().from(contract).all();
    expect(() => answer(s)).not.toThrow();
    expect(offseasonSettings(s).cpuAttempts![`2027:ATL:${o.playerId}`]!.lastStatus).toBe('VOID');
    expect(s.db.select().from(contract).all()).toEqual(before);
  });

  it('revalidates a CPU offer against a new hard cap and does not spend through it', () => {
    const s = fixture(); late(s);
    const o = willing(s); pending(s, o);
    s.db.insert(capHold).values({ id: 'block-hard-cap', teamId: 'ATL', season: 2027, kind: 'FULL_BIRD', amount: 1_000_000_000, renounced: false }).run();
    s.db.insert(teamSeasonSnapshot).values({ id: 'hard-cap-now', teamId: 'ATL', season: 2027, hardCapLevel: 'APRON1', isRepeater: false, usedRoomThisSeason: false, apron2Above: false }).onConflictDoUpdate({ target: [teamSeasonSnapshot.teamId, teamSeasonSnapshot.season], set: { hardCapLevel: 'APRON1' } }).run();
    const before = s.db.select().from(contract).all(); answer(s);
    expect(offseasonSettings(s).cpuAttempts![`2027:ATL:${o.playerId}`]!.lastStatus).toBe('VOID');
    expect(s.db.select().from(contract).all()).toEqual(before);
  });

  it('applies two-way service limits across the entire term for CPU and user validation', () => {
    const s = fixture(); late(s);
    const o = willing(s, true);
    const nsf = nextSeasonFinancials(s, 2027)!;
    const k = offerContract(s, { ...o, salaries: [nsf.lf.twoWaySalary, nsf.lf.twoWaySalary] });
    const sp = { playerId: o.playerId, yos: 3, birdRights: 'NONE' as const };
    expect(checkSigning(k, sp, teamSigningState(s, 'ATL', 2026), nsf, 10_000_000, date(s)).violations.map(v => v.code)).toContain('TWO_WAY_INELIGIBLE');
    expect(checkSigning({ ...k, years: k.years.slice(0, 1) }, sp, teamSigningState(s, 'ATL', 2026), nsf, 10_000_000, date(s)).legal).toBe(true);
  });

  it('gives user and CPU two-way offers the same salary and legal limits', () => {
    const s = fixture(); late(s);
    // Isolate slot/salary parity from ATL's imported payroll exceeding its generated owner policy.
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, 'ATL')).run();
    const o = willing(s, true);
    const made = createOffer(s, { playerId: o.playerId, mechanism: 'TWO_WAY_SLOT', years: 1, firstYearSalary: 1, raisePct: 0 });
    expect(made.offer.salaries).toEqual(o.salaries);
    expect(validateOffer(s, offseasonContext(s), nextSeasonFinancials(s, 2027)!, { ...made.offer, teamId: 'ATL' }, date(s)).legal).toBe(true);
    // A new offer cannot be answered on its creation date.
    expect(answer(s)).toEqual([]);
    s.db.update(saveMeta).set({ currentDate: '2027-09-02' }).run(); answer(s);
    expect(offseasonSettings(s).offers![made.offer.id]!.status).toBe('ACCEPTED');
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, o.playerId)).get()!.slotType).toBe('TWO_WAY');
    const signed = offseasonSettings(s).offers![made.offer.id]!.contractId!;
    expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, signed)).get()).toMatchObject({ guaranteeType: 'NONE', guaranteeAmount: 0 });
    expect(() => createOffer(s, { playerId: o.playerId, mechanism: 'TWO_WAY_SLOT', years: 2, firstYearSalary: 1, raisePct: 0 })).toThrow('Only one-year');
  });

  it('rejects a fourth recorded same-team two-way season for both CPU and user offers', () => {
    const s = fixture(); late(s);
    const o = willing(s, true);
    const old = s.db.select().from(contract).where(eq(contract.playerId, o.playerId)).get()!;
    const row = s.db.select().from(contractYear).where(eq(contractYear.contractId, old.id)).get()!;
    s.db.update(contract).set({ type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT', teamId: 'ATL' }).where(eq(contract.id, old.id)).run();
    for (const year of [2024, 2025]) s.db.insert(contractYear).values({ ...row, id: `tw-history-${year}`, season: year, teamId: 'ATL' }).run();
    expect(validateOffer(s, offseasonContext(s), nextSeasonFinancials(s, 2027)!, o, date(s)).violations.map(v => v.code)).toContain('TWO_WAY_TEAM_LIMIT');
    s.db.update(saveMeta).set({ userTeamId: 'ATL' }).run();
    expect(() => createOffer(s, { playerId: o.playerId, mechanism: 'TWO_WAY_SLOT', years: 1, firstYearSalary: 1, raisePct: 0 })).toThrow('three');
  });

  it.each([7, 42])('reaches 14 standard players through committed rollover preparation for seed %i', seed => {
    const path = seed === 42 ? join(scratch(), 'rollover-preparation.sqlite') : ':memory:';
    let s = fixture(path, seed);
    fundCpuOwners(s);
    to(s, '2027-10-04');
    const beforeCounts = rosterCounts(s, 2027);
    const userContracts = s.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all();
    const actions = s.sqlite.transaction(() => prepareRollover(s)).immediate()!;
    expect(actions.shortAfterFill).toEqual([]);
    expect(actions.fills.some(f => f.teamId === 'CHI')).toBe(false);
    // An expired CHI deal may belong to a now-unsigned retiree (summary teamId=null).
    const retiredPlayers = new Set(actions.retirements.retirements.map(p => p.playerId));
    expect(s.db.select().from(contract).where(eq(contract.teamId, 'CHI')).all()).toEqual(userContracts.map(c =>
      retiredPlayers.has(c.playerId) && c.terminatedDate === null ? { ...c, terminatedDate: actions.retirements.date } : c));
    if (seed === 42) {
      // Every transition fill is a one-season minimum with an accepted offer receipt (RELAXED basis: rosterFill.test.ts).
      expect(actions.fills.length).toBeGreaterThan(0);
      for (const fill of actions.fills) {
        expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, fill.contractId)).all())
          .toEqual([expect.objectContaining({ season: 2027, teamId: fill.teamId, baseSalary: fill.salary, capHit: fill.salary })]);
        expect(offseasonSettings(s).offers?.[`rollover-fill-2027-${fill.teamId}-${fill.playerId}`])
          .toMatchObject({ status: 'ACCEPTED', contractId: fill.contractId, mechanism: 'MINIMUM' });
      }
    }
    const counts = rosterCounts(s, 2027);
    for (const t of s.db.select().from(team).all().filter(t => t.id !== 'CHI')) {
      const st = teamSigningState(s, t.id, 2026);
      const lf = nextSeasonFinancials(s, 2027)!.lf;
      const diagnostic = { team: t.id, hardCap: st.hardCap, line: hardCapLine(st.hardCap, lf), salary: teamSalary(st.books, 2027, lf, { offseason: true }), holds: st.books.capHolds, pending: Object.values(offseasonSettings(s).offers!).filter(o => o.teamId === t.id && o.status === 'PENDING') };
      expect(counts.get(t.id)?.standard, JSON.stringify(diagnostic)).toBeGreaterThanOrEqual(14);
      expect(counts.get(t.id)?.standard, JSON.stringify(diagnostic)).toBeLessThanOrEqual(15);
      expect(diagnostic.salary, `${t.id} completed roster exceeds its saved hard cap`).toBeLessThanOrEqual(diagnostic.line);
    }
    if (seed === 42) {
      const committed = snapshot(s);
      s.close(); s = reopen(path);
      expect(snapshot(s)).toBe(committed);
      expect(rosterCounts(s, 2027)).toEqual(counts);
    }
  });

  it('keeps owner budgets seeded and bounded', () => {
    const tax = 200_000_000;
    for (let seed = 0; seed < 100; seed++) {
      const budget = cpuBudget(seed, 2027, 'ATL', tax);
      expect(budget).toBe(cpuBudget(seed, 2027, 'ATL', tax));
      expect(budget).toBeGreaterThanOrEqual(tax * PROVISIONAL_CPU_BUDGET.min);
      expect(budget).toBeLessThanOrEqual(tax * PROVISIONAL_CPU_BUDGET.max);
      // Item 4: every tier is seeded and stays inside its own band; tiers share the team's draw, so
      // a contender's owner always budgets more than a balanced one, and a balanced one more than a rebuilder.
      const byTier = (['REBUILD', 'BALANCED', 'CONTEND'] as const).map(tier => {
        const b = cpuBudget(seed, 2027, 'ATL', tax, tier);
        expect(b).toBe(cpuBudget(seed, 2027, 'ATL', tax, tier));
        expect(b).toBeGreaterThanOrEqual(Math.round(tax * CPU_BUDGET_TIERS[tier].min));
        expect(b).toBeLessThanOrEqual(Math.round(tax * CPU_BUDGET_TIERS[tier].max));
        return b;
      });
      expect(byTier[0]!).toBeLessThan(byTier[1]!);
      expect(byTier[1]!).toBeLessThan(byTier[2]!);
    }
    // The tier tables are the work-queue Item 4 GAME convention: rebuilders stay under the tax line,
    // contenders always budget above it.
    expect(CPU_BUDGET_TIERS).toEqual({
      REBUILD: { mean: 0.96, sd: 0.03, min: 0.92, max: 1.02 },
      BALANCED: { mean: 1.02, sd: 0.03, min: 0.98, max: 1.08 },
      CONTEND: { mean: 1.1, sd: 0.04, min: 1.05, max: 1.18 },
    });
  });

  it.skip('classifies owner tiers from the CPU trade strength ranking (thirds) and budgets each team by its tier (Item 4)', () => {
    const s = fixture(); to(s, '2027-07-01');
    const tiers = cpuBudgetTiers(s);
    const strengths = teamStrengths(s, strengthSeason(s));
    expect(tiers.size).toBe(30);
    const count = (t: BudgetTier) => [...tiers.values()].filter(v => v === t).length;
    expect([count('REBUILD'), count('BALANCED'), count('CONTEND')]).toEqual([10, 10, 10]);
    for (const [id, tier] of tiers) {
      const rank = strengths.get(id)!.rank;
      expect(tier, `${id} rank ${rank}`).toBe(rank > 20 ? 'CONTEND' : rank <= 10 ? 'REBUILD' : 'BALANCED');
    }
    // OKC (the fixture's champion) is a contender and may plan past the tax line; the budget lookup
    // used by CPU offers and acceptance applies exactly that tier.
    expect(tiers.get('OKC')).toBe('CONTEND');
    const tax = nextSeasonFinancials(s, 2027)!.lf.tax;
    const budget = ownerBudgets(s, 41);
    for (const [id, tier] of tiers) expect(budget(2027, id, tax)).toBe(cpuBudget(41, 2027, id, tax, tier));
    expect(budget(2027, 'OKC', tax)).toBeGreaterThan(tax);
    for (const [id, tier] of tiers) if (tier === 'REBUILD') expect(budget(2027, id, tax)).toBeLessThanOrEqual(Math.round(tax * 1.02));
  });

  it('rechecks the CPU owner budget at acceptance after payroll changes', () => {
    const s = fixture(); late(s);
    const o = willing(s);
    const fa = s.db.select().from(freeAgent).where(eq(freeAgent.playerId, o.playerId)).get()!;
    o.teamId = fa.priorTeamId!;
    expect(o.teamId).not.toBe('CHI');
    // The seeded CPU negotiation budget is separate from canonical saved spending policy.
    // Permit this synthetic payroll there so the acceptance-time tier budget is the sole blocker.
    s.db.update(owner).set({ spendingAuthority: 'NO_LIMIT', budgetTolerance: 1_000_000_000_000 }).where(eq(owner.teamId, o.teamId)).run();
    o.mechanism = fa.birdLevel as 'NON_BIRD';
    o.salaries = [o.salaries[0]!, o.salaries[0]!];
    const y = s.db.select().from(contractYear).where(eq(contractYear.teamId, o.teamId)).all().find(y => y.season === 2027)!;
    s.db.update(contractYear).set({ capHit: 500_000_000, baseSalary: 500_000_000 }).where(eq(contractYear.id, y.id)).run();
    expect(validateOffer(s, offseasonContext(s), nextSeasonFinancials(s, 2027)!, o, date(s)).legal).toBe(true);
    pending(s, o); answer(s);
    expect(offseasonSettings(s).cpuAttempts![`2027:${o.teamId}:${o.playerId}`]).toMatchObject({ lastStatus: 'VOID' });
    expect(s.db.select().from(freeAgent).where(eq(freeAgent.playerId, o.playerId)).get()!.signedContractId).toBeNull();
  });
});


