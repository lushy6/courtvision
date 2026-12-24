import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLeagueCalendar, capHoldAmount, deriveLeagueFinancials, minSalary, nextSeasonCap, type LeagueFinancials } from '@nba/cba';
import { deriveSeed, diffDays, Rng } from '@nba/core';
import type { LeagueFile } from '@nba/league-import';
import { agencyLeverage, agencyOf, ensureAgencies } from '../agencies/service.js';
import { agencyRelationEvent, capException, capHold, contract, contractYear, freeAgent, inboxMessage, openSaveDb, player, playerSeasonStats, playoffSeries, rosterSlot, saveMeta, season, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { and, eq } from 'drizzle-orm';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { contractPromises } from '../contracts/contractPromises.js';
import { DEFAULT_LEAGUE } from '../paths.js';
import { loadTactics, saveTactics } from '../save/gamePlan.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advanceOffseason } from './calendar.js';
import { averageSalary, CAP_GROWTH, ensureCapProjection, nextSeasonFinancials, savedCapProjection } from './financials.js';
import { birdClock, createOffer, expireContracts, previewOffer, renounceHold, respondToOffers, validateOffer, withdrawOffer, type FaOffer } from './freeAgency.js';
import { askingSalary, buildMarketModel, marketSalary, playerProfiles, PROVE_IT, proveItMaxYears } from './market.js';
import { decideTeamOption, offseasonContext, optionLedger } from './options.js';
import { cpuTenderChoice, decideQualifyingOffer, expiringContracts, PROVISIONAL_CPU_QO_BAR, qoAmountOffer, qoLedger } from './qualifyingOffers.js';
import { registerOffseasonRoutes } from './routes.js';
import { offseasonReadiness, offseasonView, unavailableDraftReadiness } from './service.js';
import { offseasonSettings, writeOffseasonSettings } from './store.js';
import { OffseasonError, type DraftReadinessProvider, type OffseasonDto } from './types.js';

/** Removes only the save-creation (season-start) 2027 cap projection, modelling a save that has none yet. */
function dropSeasonStartProjection(save: SaveHandle) {
  const st = save.db.select().from(saveMeta).get()!.settings as Record<string, any>;
  const financials = { ...(st.offseason?.financials ?? {}) }; delete financials['2027'];
  save.db.update(saveMeta).set({ settings: { ...st, offseason: { ...st.offseason, financials } } }).run();
}

const hasLeague = existsSync(DEFAULT_LEAGUE);
const league = hasLeague ? (JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile) : (undefined as never);
const draftDone: DraftReadinessProvider = (_s, year) => ({ year, complete: true, unresolvedPickIds: [] });
const UNRELATED = { game: { difficulty: 'HARD' }, franchise: { autosave: true } };

describe.skipIf(!hasLeague)('offseason calendar and free agency (D2 part 1)', { timeout: 120_000 }, () => {
  const saves: SaveHandle[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function fixture(o: { path?: string; date?: string; seed?: number } = {}): SaveHandle {
    const save = createSaveFromLeague(o.path ?? ':memory:', league, { name: 'fa', saveSeed: o.seed ?? 41, userTeamId: 'CHI' });
    saves.push(save);
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, ...UNRELATED }, currentDate: o.date ?? '2027-06-20' }).run();
    save.db.insert(playoffSeries).values({
      id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null, highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1,
      bestOf: 7, format: '2-2-1-1-1', gameIds: [], highWins: 4, lowWins: 2, winnerTeamId: 'OKC',
    }).run();
    save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
    // Calendar replay fixtures carry explicit synthetic evidence for supported CPU tenders.
    supportedCpuTender(save);
    return save;
  }
  const date = (save: SaveHandle) => save.db.select().from(saveMeta).get()!.currentDate;
  it('compares free-agent production across recorded teams and excludes playoff games', () => {
    const save = fixture();
    const { playerId } = save.db.select().from(rosterSlot).where(eq(rosterSlot.teamId, 'CHI')).get()!;
    save.db.insert(freeAgent).values({ id: 'comparison-fa', playerId, season: 2027, type: 'UFA', priorTeamId: 'CHI', birdLevel: 'NONE' }).run();
    save.db.delete(playerSeasonStats).where(eq(playerSeasonStats.playerId, playerId)).run();
    for (const [teamId, seasonType, gp, pts, orb, drb, ast] of [
      ['CHI', 'REGULAR_SEASON', 10, 210, 10, 60, 30],
      ['LAL', 'REGULAR_SEASON', 20, 240, 20, 60, 60],
      ['LAL', 'PLAYOFFS', 4, 120, 0, 40, 40],
    ] as const) {
      save.db.insert(playerSeasonStats).values({ playerId, teamId, season: 2026, seasonType, gp, pts, orb, drb, ast,
        gs: 0, secondsDs: 0, fgm: 0, fga: 0, fg3m: 0, fg3a: 0, ftm: 0, fta: 0, stl: 0, blk: 0, tov: 0, pf: 0, plusMinus: 0 }).run();
    }
    expect(offseasonView(save, draftDone).freeAgency.freeAgents.find(p => p.playerId === playerId)?.stats)
      .toEqual({ ppg: 15, rpg: 5, apg: 3 });
  });
  function advanceTo(save: SaveHandle, target: string, draft: DraftReadinessProvider = draftDone) {
    while (date(save) < target) {
      const r = advanceOffseason(save, draft, 'day');
      if (r.stoppedReason !== 'COMPLETED') return r;
    }
    return null;
  }
  const optionRow = (save: SaveHandle, playerId: string) => save.db.select({ y: contractYear }).from(contractYear).innerJoin(contract, eq(contract.id, contractYear.contractId))
    .where(and(eq(contract.playerId, playerId), eq(contractYear.season, 2027))).get()!.y;
  const statusOf = (fn: () => unknown): number | undefined => {
    try { fn(); } catch (e) { return e instanceof OffseasonError ? e.statusCode : -1; }
    return undefined;
  };
  const tables = (save: SaveHandle) => JSON.stringify([
    save.db.select().from(contract).all(), save.db.select().from(contractYear).all(), save.db.select().from(rosterSlot).all(),
    save.db.select().from(freeAgent).all(), save.db.select().from(capHold).all(), save.db.select().from(inboxMessage).all(), save.db.select().from(saveMeta).all(),
  ]);
  /** Synthetic, explicit execution/YOS inputs for tests that need a supported exact tender. */
  function supportTender(save: SaveHandle, playerId: string) {
    const e = expiringContracts(save, 2026).find(x => x.c.playerId === playerId)!;
    save.db.update(contract).set({ type: 'STANDARD', signedDate: '2026-07-06', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, e.c.id)).run();
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, playerId)).run();
  }
  function supportedCpuTender(save: SaveHandle) {
    // These suites exercise options/free agency, not CPU QO choices. Pin explicit synthetic declines
    // so a missing amount can never silently masquerade as a CPU tender.
    const decisions = Object.fromEntries(expiringContracts(save, 2026)
      .filter(x => x.qoEligible && x.c.teamId !== 'CHI')
      .map(e => [`2027:${e.c.playerId}`, { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id,
        season: 2027, tendered: false, decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Synthetic fixture: CPU declined.' }]));
    writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, ...decisions } }));
  }
  function supportOneCpuTender(save: SaveHandle) {
    const e = expiringContracts(save, 2026).filter(x => x.qoEligible && x.c.teamId !== 'CHI' && x.c.type === 'STANDARD' && x.nextYos <= 1)
      .sort((a, b) => b.y.baseSalary - a.y.baseSalary)[0];
    if (!e) throw new Error('Synthetic CPU QO fixture requires an existing standard, low-service expiring contract.');
    save.db.update(contract).set({ signedDate: '2026-07-06', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, e.c.id)).run();
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, e.c.playerId)).run();
    save.db.update(contractYear).set({ baseSalary: 20_000_000 }).where(eq(contractYear.id, e.y.id)).run();
    ensureCapProjection(save, offseasonContext(save));
    const updated = expiringContracts(save, 2026).find(x => x.c.playerId === e.c.playerId)!;
    const offer = qoAmountOffer(save, updated, 2027).offer;
    if (!offer) throw new Error('Synthetic CPU QO fixture failed to produce supported terms.');
    writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers,
      [`2027:${e.c.playerId}`]: { playerId: e.c.playerId, teamId: e.c.teamId, contractId: e.c.id, season: 2027,
        tendered: true, decidedBy: 'CPU_TEAM', date: '2027-06-29', reason: 'Synthetic fixture: supported CPU tender.', offer } } }));
  }
  /** A Chicago free agent whose ask on July 6 fits the Bird limit: offer exactly that ask. */
  function acceptableBirdOffer(save: SaveHandle) {
    const ctx = offseasonContext(save);
    const lf = savedCapProjection(save, 2027)!.lf;
    const model = buildMarketModel(save, 2026);
    const fas = save.db.select().from(freeAgent).where(and(eq(freeAgent.season, 2027), eq(freeAgent.priorTeamId, 'CHI'))).all();
    const profiles = playerProfiles(save, fas.map((f) => f.playerId), '2027-07-06');
    for (const fa of fas) {
      const p = profiles.get(fa.playerId)!;
      const ask = askingSalary(save.db.select().from(saveMeta).get()!.saveSeed, 2027, p, marketSalary(model, p, lf), 0, lf.minSalaryByYOS[Math.min(10, p.nextYos)]!);
      const offer = { playerId: fa.playerId, mechanism: fa.birdLevel as 'FULL_BIRD', years: 2, firstYearSalary: Math.ceil(ask / 1000) * 1000, raisePct: 0 };
      const draft: FaOffer = { id: 'probe', season: 2027, playerId: fa.playerId, teamId: 'CHI', mechanism: offer.mechanism, salaries: [offer.firstYearSalary, offer.firstYearSalary], raisePct: 0, status: 'PENDING', createdDate: ctx.date, decidedDate: null, explanation: null, contractId: null };
      const v = validateOffer(save, ctx, { lf, source: 'PROJECTED', projection: null }, draft, '2027-07-06');
      if (v.legal) return offer;
    }
    throw new Error('no acceptable Chicago Bird offer in fixture');
  }

  describe('cap projection', () => {
    it('is drawn once from the seeded N(7%, 2.5%) band, persisted and announced', () => {
      const save = fixture();
      dropSeasonStartProjection(save);
      expect(offseasonReadiness(save, draftDone(save, 2027)).blockers.map((b) => b.code)).toContain('NEXT_SEASON_FINANCIALS_MISSING');
      const r = advanceOffseason(save, draftDone, 'day');
      expect(r.events.map((e) => e.kind)).toContain('CAP_PROJECTION');
      const p = savedCapProjection(save, 2027)!;
      const g = Math.min(CAP_GROWTH.max, Math.max(CAP_GROWTH.min, new Rng(deriveSeed(41, 'cap-growth', 2027)).nextNormal(0.07, 0.025)));
      expect(p.growth).toBe(g);
      expect(p.lf).toEqual(JSON.parse(JSON.stringify(deriveLeagueFinancials(2027, nextSeasonCap(164_961_000, g), { isProjection: true }))));
      expect(p.lf.isProjection).toBe(true);
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'cap-projection-2027')).all()).toHaveLength(1);
      expect(offseasonReadiness(save, draftDone(save, 2027)).blockers.map((b) => b.code)).not.toContain('NEXT_SEASON_FINANCIALS_MISSING');
      const view = offseasonView(save, draftDone);
      expect(view.freeAgency.financials).toMatchObject({ source: 'PROJECTED', cap: p.lf.cap, growth: g });
      advanceOffseason(save, draftDone, 'day');
      expect(savedCapProjection(save, 2027)).toEqual(p);
      expect(save.db.select().from(saveMeta).get()!.settings.game).toEqual(UNRELATED.game);
    });

    it('is never redrawn after close and reopen, even with a different seed in a fresh save', () => {
      const dir = mkdtempSync(join(tmpdir(), 'nba-fa-'));
      dirs.push(dir);
      const path = join(dir, 'save.sqlite');
      const a = fixture({ path });
      advanceOffseason(a, draftDone, 'day');
      const p = savedCapProjection(a, 2027)!;
      a.close();
      const b = openSaveDb(path);
      saves.push(b);
      b.db.update(saveMeta).set({ saveSeed: 999 }).run();
      advanceOffseason(b, draftDone, 'day');
      expect(savedCapProjection(b, 2027)).toEqual(p);
    });
  });

  describe('calendar gates and option deadlines', () => {
    it('waits at draft night while the draft is unavailable, without writing the gated day', () => {
      const save = fixture();
      const r = advanceTo(save, '2027-07-01', unavailableDraftReadiness)!;
      expect(r.stoppedReason).toBe('DRAFT_PENDING');
      expect(date(save)).toBe('2027-06-24');
      const snap = tables(save);
      expect(advanceOffseason(save, unavailableDraftReadiness, 'week')).toMatchObject({ daysAdvanced: 0, stoppedReason: 'DRAFT_PENDING' });
      expect(tables(save)).toBe(snap);
      expect(offseasonView(save).calendar).toMatchObject({ canAdvance: false });
    });

    it.skip('decides player and CPU options on the deadline, lapses undecided user options and never assumes rookie outcomes', () => {
      const save = fixture();
      decideTeamOption(save, { contractYearId: optionRow(save, 'jonestr01').id, exercise: true });
      advanceTo(save, '2027-06-29');
      // Deadline day: the user can still decide; the player and CPU front offices have decided.
      expect(optionRow(save, 'powelno01').optionExercised).toBeNull();
      expect(optionRow(save, 'hieldbu01').optionExercised).not.toBeNull();
      expect(optionLedger(save)[optionRow(save, 'hieldbu01').id]).toMatchObject({ decidedBy: 'PLAYER', reason: expect.stringMatching(/Opted (in|out)/) });
      expect(optionLedger(save)[optionRow(save, 'hayesja02').id]).toMatchObject({ decidedBy: 'CPU_TEAM', teamId: 'UTA' });
      advanceTo(save, '2027-06-30');
      expect(optionRow(save, 'powelno01').optionExercised).toBe(false);
      expect(optionLedger(save)[optionRow(save, 'powelno01').id]).toMatchObject({ decidedBy: 'LAPSE', exercised: false });
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `option-${optionRow(save, 'powelno01').id}`)).get()?.subject).toMatch(/lapsed/);
      expect(optionRow(save, 'jonestr01').optionExercised).toBe(true);
      expect(optionLedger(save)[optionRow(save, 'jonestr01').id]?.decidedBy).toBe('USER');
      expect(optionRow(save, 'buzelma01').optionExercised).toBeNull();
      expect(optionRow(save, 'flaggco01').optionExercised).toBeNull();
      const blockers = offseasonReadiness(save, draftDone(save, 2027)).blockers.map((b) => b.code);
      expect(blockers).toContain('OPTION_OUTCOME_NOT_RECORDED');
      expect(blockers).not.toContain('TEAM_OPTION_PENDING');
    });

    it('is deterministic per save seed', () => {
      const run = () => {
        const save = fixture();
        advanceTo(save, '2027-06-30');
        return Object.values(optionLedger(save)).map((e) => [e.contractYearId, e.exercised, e.decidedBy]).sort();
      };
      expect(run()).toEqual(run());
    });
  });

  describe('July 1 expirations', () => {
    it.skip('separates active rival offers from compacted attempts and excludes user offers in the market', () => {
      const save = fixture();
      advanceTo(save, '2027-07-01');
      saveTactics(save, 'CHI', { ...loadTactics(save, 'CHI'), offensiveScheme: 'PACE_AND_SPACE' });
      const base: FaOffer = { id: 'test-rival', season: 2027, playerId: 'powelno01', teamId: 'BOS', mechanism: 'CAP_ROOM',
        salaries: [12_345_678, 13_456_789], raisePct: 0, status: 'PENDING', createdDate: '2027-07-01', decidedDate: null,
        explanation: null, contractId: null };
      writeOffseasonSettings(save, off => ({ ...off, offers: {
        'test-rival': base,
        'test-closed': { ...base, id: 'test-closed', teamId: 'LAL', status: 'REJECTED' },
        'test-user': { ...base, id: 'test-user', teamId: 'CHI' },
      }, cpuAttempts: {
        '2027:LAL:powelno01': { n: 2, lastDate: '2027-07-01', lastSalary: 11_000_000, lastStatus: 'REJECTED' },
        '2026:MIA:powelno01': { n: 1, lastDate: '2026-07-01', lastSalary: 5_000_000, lastStatus: 'VOID' },
        '2027:CHI:powelno01': { n: 1, lastDate: '2027-07-01', lastSalary: 5_000_000, lastStatus: 'VOID' },
      } }));
      const market = offseasonView(save, draftDone).freeAgency;
      expect(market.offensiveScheme).toBe('PACE_AND_SPACE');
      expect(market.freeAgents.find(p => p.playerId === base.playerId)).toMatchObject({
        schemeFit: expect.any(Number),
        rivalOffers: [{ id: base.id, teamId: 'BOS', salaries: base.salaries, kind: 'OFFER' }],
        rivalOfferHistory: [{ teamId: 'LAL', count: 2, lastDate: '2027-07-01', lastSalary: 11_000_000, lastStatus: 'REJECTED' }],
      });
      expect(market.offers.map(o => o.id)).toEqual(['test-user']);
    });

    it.skip('creates free agents, Bird-based cap holds and held QO rights once, keeping contract history', () => {
      const save = fixture();
      supportOneCpuTender(save);
      advanceTo(save, '2027-06-30');
      const contractsBefore = save.db.select().from(contract).all();
      const yearsBefore = save.db.select().from(contractYear).all();
      advanceTo(save, '2027-07-01');
      expect(save.db.select().from(season).get()!.phase).toBe('MORATORIUM');
      expect(save.db.select().from(contract).all()).toEqual(contractsBefore);
      expect(save.db.select().from(contractYear).all()).toEqual(yearsBefore);
      const powell = save.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'powelno01')).get()!;
      const c = contractsBefore.find((x) => x.playerId === 'powelno01')!;
      expect(powell).toMatchObject({ season: 2027, type: 'UFA', priorTeamId: 'CHI', birdLevel: birdClock(c, 2026).level, signedContractId: null });
      const hold = save.db.select().from(capHold).where(eq(capHold.id, powell.capHoldId!)).get()!;
      const lf = savedCapProjection(save, 2027)!.lf;
      const prior = yearsBefore.find((y) => y.contractId === c.id && y.season === 2026)!.baseSalary;
      const yos = (league.players.find((p) => p.id === 'powelno01') as { yos?: number } | undefined)?.yos;
      expect(hold).toMatchObject({ teamId: 'CHI', season: 2027, renounced: false, kind: birdClock(c, 2026).level });
      if (yos !== undefined) expect(hold.amount).toBe(capHoldAmount({ kind: birdClock(c, 2026).level, priorSalary: prior, yos: yos + 1, priorWasMinimum: c.type === 'MINIMUM' }, { lf, avgSalary: averageSalary(save, 2026) }));
      expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'powelno01')).get()).toBeUndefined();
      expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, 'buzelma01')).get()?.teamId).toBe('CHI'); // unrecorded rookie option: still under contract
      const held = offseasonSettings(save).qoHeld?.[2027] ?? [];
      expect(held.length).toBeGreaterThan(0);
      for (const id of held) expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, id)).get()).toBeUndefined();
      expect(offseasonReadiness(save, draftDone(save, 2027)).blockers.map((b) => b.code)).toContain('QUALIFYING_OFFERS_UNAVAILABLE');
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'expirations-2026')).all()).toHaveLength(1);
      // Replays never duplicate: the event id is per season.
      const snap = tables(save);
      expect(expireContracts(save, offseasonContext(save), null)).toEqual([]);
      expect(tables(save)).toBe(snap);
      // Option decisions are closed once the cap year opens.
      expect(statusOf(() => decideTeamOption(save, { contractYearId: optionRow(save, 'buzelma01').id, exercise: true }))).toBe(409);
    });
  });

  describe('offers and signings', () => {
    function inFreeAgency() {
      const save = fixture();
      supportOneCpuTender(save);
      advanceTo(save, '2027-07-01');
      return save;
    }

    it('validates offers with validateSigning, keeps them idempotent and fail-closed for unsupported mechanisms', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const before = tables(save);
      expect(statusOf(() => createOffer(save, { ...offer, mechanism: 'DPE' }))).toBe(400);
      expect(statusOf(() => createOffer(save, { ...offer, years: 9 }))).toBe(400);
      expect(statusOf(() => createOffer(save, { ...offer, playerId: 'nobody01' }))).toBe(404);
      expect(statusOf(() => createOffer(save, { ...offer, playerId: offseasonSettings(save).qoHeld![2027]![0]! }))).toBe(409);
      expect(statusOf(() => createOffer(save, { ...offer, mechanism: 'CAP_ROOM', firstYearSalary: 60_000_000 }))).toBe(422);
      expect(tables(save)).toBe(before);
      const first = createOffer(save, offer);
      expect(first).toMatchObject({ applied: true, offer: { status: 'PENDING', teamId: 'CHI', season: 2027 } });
      expect(createOffer(save, offer)).toMatchObject({ applied: false, offer: { id: first.offer.id } });
      expect(statusOf(() => createOffer(save, { ...offer, firstYearSalary: offer.firstYearSalary + 1000 }))).toBe(409);
      // GET never signs or answers.
      const snap = tables(save);
      offseasonView(save, draftDone);
      expect(tables(save)).toBe(snap);
      expect(withdrawOffer(save, first.offer.id).applied).toBe(true);
      expect(withdrawOffer(save, first.offer.id).applied).toBe(false);
      expect(createOffer(save, offer).applied).toBe(true);
    });

    it('previews offers through the submission checks without writing, with band-only interest (negotiation editor)', async () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const before = tables(save);
      // Moratorium: agreeing terms is allowed (the window violation is not a blocker), exactly as createOffer.
      const ok = previewOffer(save, offer);
      expect(ok).toMatchObject({ season: 2027, submittable: true, blockers: [], terms: { salaries: [offer.firstYearSalary, offer.firstYearSalary] },
        capabilities: { options: ['NONE'], salaryEditable: true } });
      expect(ok.finance!.after - ok.finance!.before).toBe(ok.finance!.delta);
      expect(ok.finance!.committedAfter).toBeGreaterThan(ok.finance!.committedBefore);
      expect(ok.finance!.committedBefore + ok.finance!.holdsBefore).toBe(ok.finance!.before);
      // Band only, never odds or the private ask; deterministic and monotone in salary.
      expect(Object.keys(ok.interest).sort()).toEqual(['answerOn', 'available', 'band', 'comparison', 'reasons', 'timing']);
      if (ok.interest.available) for (const f of ok.interest.comparison.factors) expect(f).not.toMatch(/\d/);
      // Ruling 9: during the moratorium the band is for the first eligible answer date, and says so.
      expect(ok.interest).toMatchObject({ timing: expect.stringMatching(/moratorium ends/) });
      expect(JSON.stringify(previewOffer(save, offer))).toBe(JSON.stringify(ok));
      expect(previewOffer(save, { ...offer, firstYearSalary: Math.round(offer.firstYearSalary * 0.5 / 1000) * 1000 }).interest).toMatchObject({ band: 'NOT_INTERESTED' });
      expect(previewOffer(save, { ...offer, firstYearSalary: Math.round(offer.firstYearSalary * 1.7 / 1000) * 1000 }).interest).toMatchObject({ band: 'VERY_LIKELY' });
      // Every refusal createOffer throws is a preview blocker instead.
      const illegal = previewOffer(save, { ...offer, mechanism: 'CAP_ROOM', firstYearSalary: 60_000_000 });
      expect(illegal.submittable).toBe(false);
      expect(illegal.blockers.length).toBeGreaterThan(0);
      expect(statusOf(() => createOffer(save, { ...offer, mechanism: 'CAP_ROOM', firstYearSalary: 60_000_000 }))).toBe(422);
      expect(previewOffer(save, { ...offer, playerId: 'nobody01' }).blockers.map(b => b.code)).toEqual(['NOT_A_FREE_AGENT']);
      expect(previewOffer(save, { ...offer, playerId: offseasonSettings(save).qoHeld![2027]![0]! }).blockers.map(b => b.code)).toEqual(['QO_PENDING']);
      expect(statusOf(() => previewOffer(save, { ...offer, years: 9 }))).toBe(400);
      expect(previewOffer(save, { ...offer, mechanism: 'TWO_WAY_SLOT', years: 1 }).capabilities).toMatchObject({ salaryEditable: false, maxYears: 1, byMechanism: { FULL_BIRD: { maxYears: 5, maxRaisePct: 0.08 }, NT_MLE: { maxYears: 4, maxRaisePct: 0.05 } } });
      const market = offseasonView(save, draftDone).freeAgency!;
      const candidate = market.freeAgents.find(f => f.playerId === offer.playerId)!;
      expect(candidate.positions.length).toBeGreaterThan(0);
      const minimum = previewOffer(save, { ...offer, mechanism: 'MINIMUM', years: 1, firstYearSalary: candidate.minimumSalary });
      expect(minimum).toMatchObject({ capabilities: { salaryEditable: false }, terms: { salaries: [candidate.minimumSalary] } });
      expect(minimum.blockers.map(b => b.code)).not.toContain('EXCEEDS_EXCEPTION');
      const affordable = market.freeAgents.find(f => f.affordableMechanism !== null)!;
      expect(affordable).toBeDefined();
      expect(previewOffer(save, { playerId: affordable.playerId, mechanism: affordable.affordableMechanism,
        years: affordable.affordableMechanism === 'EARLY_BIRD' ? 2 : 1, firstYearSalary: affordable.marketEstimate, raisePct: 0 }).submittable).toBe(true);
      expect(tables(save)).toBe(before);
      // After submitting, the same terms read as already pending and different terms must withdraw first.
      createOffer(save, offer);
      expect(previewOffer(save, offer).blockers.map(b => b.code)).toEqual(['OFFER_ALREADY_PENDING']);
      expect(previewOffer(save, { ...offer, firstYearSalary: offer.firstYearSalary + 250_000 }).blockers.map(b => b.code)).toContain('OFFER_PENDING');
      // HTTP: POST preview is a pure read.
      const app = Fastify();
      registerOffseasonRoutes(app, save, { draftReadiness: draftDone });
      await app.ready();
      const snap = tables(save);
      const res = await app.inject({ method: 'POST', url: '/api/offseason/offers/preview', payload: offer });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ submittable: false, blockers: [{ code: 'OFFER_ALREADY_PENDING' }] });
      expect((await app.inject({ method: 'POST', url: '/api/offseason/offers/preview', payload: { ...offer, mechanism: 'DPE' } })).statusCode).toBe(400);
      expect(tables(save)).toBe(snap);
      await app.close();
    });

    it('fits an unaffordable offer down to a legal salary without submitting it', async () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const app = Fastify();
      registerOffseasonRoutes(app, save, { draftReadiness: draftDone });
      const before = tables(save);
      try {
        const fit = (payload: typeof offer) => app.inject({ method: 'POST', url: '/api/offseason/offers/fit', payload });
        expect((await fit(offer)).json()).toMatchObject(offer);
        const response = await fit({ ...offer, firstYearSalary: 200_000_000 });
        expect(response.statusCode).toBe(200);
        const fitted = response.json();
        expect(fitted.firstYearSalary).toBeLessThan(200_000_000);
        expect(fitted.firstYearSalary).toBeGreaterThanOrEqual(offer.firstYearSalary);
        expect(previewOffer(save, fitted).submittable).toBe(true);
        expect(previewOffer(save, { ...fitted, firstYearSalary: fitted.firstYearSalary + 1 }).submittable).toBe(false);
        expect(tables(save)).toBe(before);
        createOffer(save, offer);
        expect((await fit(offer)).statusCode).toBe(409);
      } finally { await app.close(); }
    });

    it('signs atomically on a later day: contract, roster, free agent, hold and inbox together', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const { offer: made } = createOffer(save, offer);
      advanceTo(save, '2027-07-05');
      expect(offseasonSettings(save).offers![made.id]!.status).toBe('PENDING');
      advanceTo(save, '2027-07-06');
      const done = offseasonSettings(save).offers![made.id]!;
      expect(done).toMatchObject({ status: 'ACCEPTED', decidedDate: '2027-07-06' });
      const k = save.db.select().from(contract).where(eq(contract.id, done.contractId!)).get()!;
      expect(k).toMatchObject({ playerId: offer.playerId, teamId: 'CHI', startSeason: 2027, mechanism: offer.mechanism, signedDate: '2027-07-06' });
      expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().map((y) => [y.season, y.baseSalary])).toEqual([[2027, offer.firstYearSalary], [2028, offer.firstYearSalary]]);
      expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, offer.playerId)).get()).toMatchObject({ teamId: 'CHI', since: '2027-07-06' });
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, offer.playerId)).get()!.signedContractId).toBe(k.id);
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `offer-reply-${made.id}`)).get()?.subject).toMatch(/accepted/);
      const view = offseasonView(save, draftDone).freeAgency;
      expect(view.freeAgents.find((f) => f.playerId === offer.playerId)?.signedTeamId).toBe('CHI');
      const snap = tables(save);
      advanceTo(save, '2027-07-07');
      expect(save.db.select().from(contract).where(eq(contract.playerId, offer.playerId)).all()).toHaveLength(2);
      // Other clubs may sign new players tomorrow; every existing contract (including this
      // user's accepted deal) must remain byte-identical and may never be applied twice.
      const beforeContracts = JSON.parse(snap)[0] as { id: string }[];
      const afterContracts = save.db.select().from(contract).all();
      expect(afterContracts.filter(c => beforeContracts.some(b => b.id === c.id))).toEqual(beforeContracts);
      expect(afterContracts.filter(c => !beforeContracts.some(b => b.id === c.id)).every(c => c.teamId !== 'CHI')).toBe(true);
    });

    it('rejects an offer below the ask with an explanation', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const low = Math.max(1_300_000, Math.round(offer.firstYearSalary * 0.5 / 1000) * 1000);
      const { offer: made } = createOffer(save, { ...offer, firstYearSalary: low });
      advanceTo(save, '2027-07-06');
      const r = offseasonSettings(save).offers![made.id]!;
      expect(r.status).toBe('REJECTED');
      expect(r.explanation).toMatch(/looking for about/);
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, offer.playerId)).get()!.signedContractId).toBeNull();
    });

    it('P11-1: a soured agency adds its premium to the user ask, then signs with a 15% kicker and a final-year player option', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      ensureAgencies(save);
      const aid = agencyOf(save, offer.playerId)!;
      expect(aid).toMatch(/^AGENCY_/); // seed 41 fixture: this Chicago free agent has an agency
      save.db.insert(agencyRelationEvent).values({ id: 'test:soured', agencyId: aid, teamId: 'CHI', season: 2026, date: '2027-06-01',
        kind: 'BROKEN_PROMISE', sourceId: 'test', playerId: offer.playerId, delta: -50 }).run();
      const lev = agencyLeverage(save, offer.playerId, 'CHI');
      expect(lev.retaliating).toBe(true);
      const { offer: atAsk } = createOffer(save, offer);
      advanceTo(save, '2027-07-06');
      const r = offseasonSettings(save).offers![atAsk.id]!;
      expect(r.status).toBe('REJECTED');
      expect(r.explanation).toMatch(/premium after its relationship with you soured/);

      const save2 = inFreeAgency();
      ensureAgencies(save2);
      save2.db.insert(agencyRelationEvent).values({ id: 'test:soured', agencyId: aid, teamId: 'CHI', season: 2026, date: '2027-06-01',
        kind: 'BROKEN_PROMISE', sourceId: 'test', playerId: offer.playerId, delta: -50 }).run();
      const premium = Math.ceil(offer.firstYearSalary * (1 + lev.salaryPremium) / 1000) * 1000 + 1000;
      const { offer: paid } = createOffer(save2, { ...offer, firstYearSalary: premium });
      advanceTo(save2, '2027-07-06');
      const done = offseasonSettings(save2).offers![paid.id]!;
      expect(done.status).toBe('ACCEPTED');
      expect(save2.db.select().from(contract).where(eq(contract.id, done.contractId!)).get()!.tradeKickerPct).toBeCloseTo(0.15);
      expect(save2.db.select().from(contractYear).where(eq(contractYear.contractId, done.contractId!)).all()
        .sort((a, b) => a.season - b.season).map((y) => [y.season, y.optionType, y.optionDeadline])).toEqual([[2027, 'NONE', null], [2028, 'PLAYER', null]]);
    });

    it('1-year prove-it rule (Item 5): late low-ball multi-year deals are refused for user and CPU offers alike; one-year deals sign', () => {
      const save = inFreeAgency();
      const day = '2027-09-01';
      save.db.update(saveMeta).set({ currentDate: day }).run();
      save.db.update(season).set({ phase: 'OFFSEASON_LATE' }).where(eq(season.season, 2026)).run();
      writeOffseasonSettings(save, (o) => ({ ...o, offers: {}, cpuAttempts: {} }));
      const ctx = offseasonContext(save);
      const nsf = nextSeasonFinancials(save, 2027)!;
      const lf = nsf.lf;
      const daysOpen = diffDays(buildLeagueCalendar(2027).keyDates.moratoriumEnd, day);
      expect(daysOpen).toBeGreaterThanOrEqual(PROVE_IT.minDaysOpen);
      const model = buildMarketModel(save, 2026);
      const seed = save.db.select().from(saveMeta).get()!.saveSeed;
      const fas = save.db.select().from(freeAgent).where(eq(freeAgent.season, 2027)).all().filter((f) => !f.signedContractId).sort((a, b) => a.playerId.localeCompare(b.playerId));
      const profiles = playerProfiles(save, fas.map((f) => f.playerId), day);
      const offer = (playerId: string, teamId: string, years: number, tag: string): FaOffer => {
        const min = minSalary(profiles.get(playerId)!.nextYos, lf);
        return { id: `prove-it-${teamId}-${playerId}-${tag}`, season: 2027, playerId, teamId, mechanism: 'MINIMUM', salaries: Array<number>(years).fill(min), raisePct: 0,
          status: 'PENDING', createdDate: '2027-08-31', decidedDate: null, explanation: null, contractId: null };
      };
      // Players whose eased ask is now their minimum although the market valued them well above it: a
      // minimum deal is a low-ball (≤ 65% of the opening demand), so it may only run one season.
      const lowBall = fas.filter((f) => {
        const p = profiles.get(f.playerId);
        if (!p) return false;
        const market = marketSalary(model, p, lf);
        const min = minSalary(p.nextYos, lf);
        return askingSalary(seed, 2027, p, market, daysOpen, min) === min && proveItMaxYears([min, min], market, daysOpen) === 1;
      });
      const pick = (teamId: string, skip: Set<string>) => lowBall.find((f) => !skip.has(f.playerId)
        && validateOffer(save, ctx, nsf, offer(f.playerId, teamId, 2, 'probe'), day).legal && validateOffer(save, ctx, nsf, offer(f.playerId, teamId, 1, 'probe'), day).legal)!;
      const userFa = pick('CHI', new Set());
      expect(userFa).toBeDefined();
      const cpuTeam = ['ATL', 'BOS', 'BKN', 'CHA', 'CLE', 'DAL'].find((t) => pick(t, new Set([userFa.playerId])))!;
      expect(cpuTeam).toBeDefined();
      const cpuFa = pick(cpuTeam, new Set([userFa.playerId]));
      const made = [offer(userFa.playerId, 'CHI', 2, 'a'), offer(userFa.playerId, 'CHI', 1, 'b'), offer(cpuFa.playerId, cpuTeam, 2, 'a'), offer(cpuFa.playerId, cpuTeam, 1, 'b')];
      writeOffseasonSettings(save, (o) => ({ ...o, offers: Object.fromEntries(made.map((x) => [x.id, x])) }));
      save.sqlite.transaction(() => respondToOffers(save, offseasonContext(save), nsf, day)).immediate();
      const offers = offseasonSettings(save).offers!;
      // The user's two-year minimum is refused with the prove-it explanation and kept in full; the CPU's
      // is refused by the same test (pruned into its attempt counter as REJECTED).
      expect(offers[made[0]!.id]).toMatchObject({ status: 'REJECTED' });
      expect(offers[made[0]!.id]!.explanation).toMatch(/1-year prove-it deal/);
      expect(offseasonSettings(save).cpuAttempts![`2027:${cpuTeam}:${cpuFa.playerId}`]).toMatchObject({ n: 1, lastStatus: 'REJECTED' });
      // Both one-year deals sign, for exactly one season.
      for (const [o, teamId] of [[made[1]!, 'CHI'], [made[3]!, cpuTeam]] as const) {
        expect(offers[o.id]).toMatchObject({ status: 'ACCEPTED' });
        const k = save.db.select().from(contract).where(eq(contract.id, offers[o.id]!.contractId!)).get()!;
        expect(k).toMatchObject({ teamId, playerId: o.playerId, startSeason: 2027 });
        expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, k.id)).all().map((y) => y.season)).toEqual([2027]);
      }
    });

    it('revalidates at acceptance: a renounced hold voids a stale Bird offer', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const { offer: made } = createOffer(save, offer);
      expect(renounceHold(save, offer.playerId).applied).toBe(true);
      expect(renounceHold(save, offer.playerId).applied).toBe(false);
      advanceTo(save, '2027-07-06');
      const r = offseasonSettings(save).offers![made.id]!;
      expect(r.status).toBe('VOID');
      expect(r.explanation).toMatch(/No longer legal/);
      expect(save.db.select().from(contract).where(and(eq(contract.playerId, offer.playerId), eq(contract.startSeason, 2027))).all()).toHaveLength(0);
    });

    it('rolls the whole day back when the signing fails', () => {
      const save = inFreeAgency();
      const offer = acceptableBirdOffer(save);
      const { offer: made } = createOffer(save, offer);
      advanceTo(save, '2027-07-05');
      save.sqlite.exec(`CREATE TRIGGER fail_slot BEFORE INSERT ON roster_slot BEGIN SELECT RAISE(ABORT, 'injected roster failure'); END;`);
      const snap = tables(save);
      expect(() => advanceOffseason(save, draftDone, 'day')).toThrow(/injected roster failure/);
      expect(tables(save)).toBe(snap);
      expect(date(save)).toBe('2027-07-05');
      save.sqlite.exec('DROP TRIGGER fail_slot');
      advanceOffseason(save, draftDone, 'day');
      expect(offseasonSettings(save).offers![made.id]!.status).toBe('ACCEPTED');
    });

    it('plan 2: a minutes promise is saved with the accepted contract, never with a failed or refused one', () => {
      const save = inFreeAgency();
      const offer = { ...acceptableBirdOffer(save), promise: { kind: 'ROTATION_MINUTES' as const, minutes: 25 as const } };
      expect(statusOf(() => createOffer(save, { ...offer, promise: { kind: 'ROTATION_MINUTES', minutes: 22 } }))).toBe(400);
      const pv = previewOffer(save, offer);
      expect(pv.promise).toMatchObject({ terms: offer.promise, windowGames: 20, minEligible: 10, summary: expect.stringMatching(/25 minutes/), effect: expect.stringMatching(/asking price/) });
      expect(previewOffer(save, acceptableBirdOffer(save)).promise).toBeNull();
      const { offer: made } = createOffer(save, offer);
      expect(made.promise).toEqual(offer.promise);
      // Retry with the same terms replays; a different promise is a different offer.
      expect(createOffer(save, offer).applied).toBe(false);
      expect(statusOf(() => createOffer(save, { ...offer, promise: { kind: 'ROTATION_MINUTES', minutes: 30 } }))).toBe(409);
      advanceTo(save, '2027-07-05');
      save.sqlite.exec(`CREATE TRIGGER fail_slot BEFORE INSERT ON roster_slot BEGIN SELECT RAISE(ABORT, 'injected roster failure'); END;`);
      expect(() => advanceOffseason(save, draftDone, 'day')).toThrow(/injected roster failure/);
      expect(Object.keys(contractPromises(save))).toHaveLength(0);
      save.sqlite.exec('DROP TRIGGER fail_slot');
      advanceOffseason(save, draftDone, 'day');
      const done = offseasonSettings(save).offers![made.id]!;
      expect(done.status).toBe('ACCEPTED');
      const promises = Object.values(contractPromises(save));
      expect(promises).toHaveLength(1);
      expect(promises[0]).toMatchObject({ contractId: done.contractId, playerId: offer.playerId, teamId: 'CHI', minutes: 25, status: 'ACTIVE', season: 2027,
        windowStart: buildLeagueCalendar(2027).keyDates.regularSeasonStart, windowGames: 20, minEligible: 10 });
      // A refused offer with a promise saves nothing.
      const save2 = inFreeAgency();
      const o2 = acceptableBirdOffer(save2);
      createOffer(save2, { ...o2, firstYearSalary: Math.max(1_300_000, Math.round(o2.firstYearSalary * 0.5 / 1000) * 1000), promise: { kind: 'ROTATION_MINUTES', minutes: 30 } });
      advanceTo(save2, '2027-07-06');
      expect(Object.keys(contractPromises(save2))).toHaveLength(0);
    });

    it('stops before training camp: the next season belongs to rollover', () => {
      const save = inFreeAgency();
      save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
      const r = advanceOffseason(save, draftDone, 'week');
      expect(r.stoppedReason).toBe('ROLLOVER_REQUIRED');
      expect(offseasonView(save, draftDone).calendar.canAdvance).toBe(false);
    });
  });

  /** A free agent (from another team) whose July 6 ask fits `mechanism`; offered exactly that ask. */
  function acceptableOffer(save: SaveHandle, mechanism: 'NT_MLE', cap: (lf: LeagueFinancials) => number) {
    const ctx = offseasonContext(save);
    const lf = savedCapProjection(save, 2027)!.lf;
    const model = buildMarketModel(save, 2026);
    const fas = save.db.select().from(freeAgent).where(eq(freeAgent.season, 2027)).all().filter((f) => f.priorTeamId !== 'CHI');
    const profiles = playerProfiles(save, fas.map((f) => f.playerId), '2027-07-06');
    const seed = save.db.select().from(saveMeta).get()!.saveSeed;
    for (const fa of fas.sort((a, b) => a.playerId.localeCompare(b.playerId))) {
      const p = profiles.get(fa.playerId)!;
      const ask = Math.ceil(askingSalary(seed, 2027, p, marketSalary(model, p, lf), 0, minSalary(p.nextYos, lf)) / 1000) * 1000;
      if (ask > cap(lf)) continue;
      const draft: FaOffer = { id: 'probe', season: 2027, playerId: fa.playerId, teamId: 'CHI', mechanism, salaries: [ask, ask], raisePct: 0, status: 'PENDING', createdDate: ctx.date, decidedDate: null, explanation: null, contractId: null };
      if (validateOffer(save, ctx, { lf, source: 'PROJECTED', projection: null }, draft, '2027-07-06').legal) return { playerId: fa.playerId, mechanism, years: 2, firstYearSalary: ask, raisePct: 0 };
    }
    throw new Error(`no acceptable ${mechanism} offer in fixture`);
  }

  describe('qualifying offers', () => {
    const cpuEligible = (save: SaveHandle) => expiringContracts(save, 2026).find((e) => e.qoEligible && e.c.teamId !== 'CHI')!;

    it.skip('handles team options and qualifying offers when contract-phase automation starts on their deadline', () => {
      const save = fixture();
      const target = offseasonView(save, draftDone).qualifyingOffers[0]!.playerId;
      supportTender(save, target);
      supportedCpuTender(save);
      advanceTo(save, '2027-06-29');
      const phase = offseasonContext(save).phase;
      expect(phase).toBe('PRE_FREE_AGENCY');
      expect(advanceOffseason(save, draftDone, 'phase', {}, phase)).toMatchObject({ to: '2027-07-01', stoppedReason: 'COMPLETED' });
      expect(optionLedger(save)[optionRow(save, 'powelno01').id]).toMatchObject({ decidedBy: 'CPU_TEAM', date: '2027-06-29' });
      expect(qoLedger(save)[`2027:${target}`]).toMatchObject({ decidedBy: 'CPU_TEAM', date: '2027-06-29' });
    });

    it('reminds once, tenders atomically, stops a week on the deadline and announces each lapse', () => {
      const save = fixture();
      const target = offseasonView(save, draftDone).qualifyingOffers[0]!.playerId;
      supportTender(save, target);
      supportedCpuTender(save);
      ensureCapProjection(save, offseasonContext(save));
      const view = offseasonView(save, draftDone);
      expect(view.qualifyingOffers.length).toBeGreaterThanOrEqual(2);
      expect(view.qualifyingOffers.every((q) => q.status === 'PENDING' && q.actionable && q.deadline === '2027-06-29')).toBe(true);
      const [a, b] = view.qualifyingOffers.map((q) => q.playerId) as [string, string];
      expect(view.readiness.blockers.filter((x) => x.code === 'QUALIFYING_OFFER_PENDING').map((x) => x.entityId)).toEqual(expect.arrayContaining([a, b]));

      expect(statusOf(() => decideQualifyingOffer(save, { playerId: a, tender: 'yes' }))).toBe(400);
      expect(statusOf(() => decideQualifyingOffer(save, { playerId: cpuEligible(save).c.playerId, tender: true }))).toBe(403);
      expect(statusOf(() => decideQualifyingOffer(save, { playerId: 'powelno01', tender: true }))).toBe(404); // option still pending: not expiring
      expect(decideQualifyingOffer(save, { playerId: a, tender: true, expectedOffer: view.qualifyingOffers[0]!.offer })).toEqual({ playerId: a, tendered: true, applied: true });
      expect(decideQualifyingOffer(save, { playerId: a, tender: true }).applied).toBe(false);
      expect(statusOf(() => decideQualifyingOffer(save, { playerId: a, tender: false }))).toBe(409);
      expect(qoLedger(save)[`2027:${a}`]).toMatchObject({ tendered: true, decidedBy: 'USER', teamId: 'CHI' });
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `qo-2027-${a}`)).all()).toHaveLength(1);
      expect(save.db.select().from(saveMeta).get()!.settings.game).toEqual(UNRELATED.game);

      // Never silent: the first calendar day posts one reminder for the undecided player.
      advanceOffseason(save, draftDone, 'day');
      advanceOffseason(save, draftDone, 'day');
      const reminder = save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'qo-reminder-2027')).all();
      expect(reminder).toHaveLength(1);
      expect(reminder[0]!.body).toContain(view.qualifyingOffers.find((q) => q.playerId === b)!.name);

      // A week stops on the deadline day while the user still has decisions due.
      advanceOffseason(save, draftDone, 'day'); // 06-23: a full week would run to 06-30
      const week = advanceOffseason(save, draftDone, 'week');
      expect(week).toMatchObject({ stoppedReason: 'USER_DECISIONS_PENDING', to: '2027-06-29', daysAdvanced: 6 });
      expect(Object.values(qoLedger(save)).some((e) => e.decidedBy === 'CPU_TEAM')).toBe(true);
      expect(qoLedger(save)[`2027:${b}`]).toBeUndefined();
      expect(advanceOffseason(save, draftDone, 'milestone')).toMatchObject({
        stoppedReason: 'USER_DECISIONS_PENDING', to: '2027-06-29', daysAdvanced: 0,
      });
      expect(qoLedger(save)[`2027:${b}`]).toBeUndefined();

      // One explicit day lapses it, with an inbox announcement.
      advanceOffseason(save, draftDone, 'day');
      expect(qoLedger(save)[`2027:${b}`]).toMatchObject({ tendered: false, decidedBy: 'LAPSE' });
      expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, 'qo-lapse-2027')).get()?.body).toContain(view.qualifyingOffers.find((q) => q.playerId === b)!.name);
      expect(statusOf(() => decideQualifyingOffer(save, { playerId: b, tender: true }))).toBe(409);
      expect(offseasonReadiness(save, draftDone(save, 2027)).blockers.map((x) => x.code)).not.toContain('QUALIFYING_OFFER_PENDING');

      // July 1: tendered players are held as restricted free agents; the rest are unrestricted.
      advanceTo(save, '2027-07-01');
      const held = offseasonSettings(save).qoHeld![2027]!;
      expect(held).toContain(a);
      expect(held).not.toContain(b);
      expect(held.length).toBe(Object.values(qoLedger(save)).filter((e) => e.tendered).length);
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, a)).get()).toBeUndefined();
      const fb = save.db.select().from(freeAgent).where(eq(freeAgent.playerId, b)).get()!;
      expect(fb).toMatchObject({ type: 'UFA', priorTeamId: 'CHI' });
      const bType = save.db.select().from(contract).where(eq(contract.playerId, b)).get()!.type;
      if (bType === 'TWO_WAY') expect(fb.capHoldId).toBeNull(); // two-way deals carry no cap hold
      const untendered = Object.values(qoLedger(save)).filter((e) => !e.tendered).map((e) => e.playerId);
      for (const id of untendered) expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, id)).get()).toBeDefined();
    });

    it('rolls the tender back when its inbox write fails', () => {
      const save = fixture();
      const a = offseasonView(save, draftDone).qualifyingOffers[0]!.playerId;
      supportTender(save, a);
      ensureCapProjection(save, offseasonContext(save));
      const offer = offseasonView(save, draftDone).qualifyingOffers.find(q => q.playerId === a)!.offer;
      save.db.insert(inboxMessage).values({ id: `qo-2027-${a}`, date: '2027-06-20', category: 'LEAGUE', from: 'x', subject: 'x', body: 'x', actions: [], read: false, resolved: false }).run();
      const snap = tables(save);
      expect(() => decideQualifyingOffer(save, { playerId: a, tender: true, expectedOffer: offer })).toThrow(/UNIQUE/);
      expect(tables(save)).toBe(snap);
      expect(qoLedger(save)[`2027:${a}`]).toBeUndefined();
    });

    it('uses a bounded, seeded provisional CPU coefficient', () => {
      const { min, max } = PROVISIONAL_CPU_QO_BAR;
      for (const pid of ['a01', 'b02', 'c03', 'd04', 'e05']) {
        expect(cpuTenderChoice(41, 2027, 'UTA', pid, 10_000 * (min - 0.01), 10_000).tender).toBe(false);
        expect(cpuTenderChoice(41, 2027, 'UTA', pid, 10_000 * (max + 0.01), 10_000).tender).toBe(true);
        expect(cpuTenderChoice(41, 2027, 'UTA', pid, 15_000, 10_000)).toEqual(cpuTenderChoice(41, 2027, 'UTA', pid, 15_000, 10_000));
      }
    });
  });

  describe('free agency edge cases', () => {
    it('refuses offers before the cap year opens', () => {
      const save = fixture();
      expect(statusOf(() => createOffer(save, { playerId: 'powelno01', mechanism: 'MINIMUM', years: 1, firstYearSalary: 3_000_000, raisePct: 0 }))).toBe(409);
    });

    it('reopens a pending offer and signs it exactly once across repeated requests and reloads', () => {
      const dir = mkdtempSync(join(tmpdir(), 'nba-fa-'));
      dirs.push(dir);
      const path = join(dir, 'save.sqlite');
      const a = fixture({ path });
      advanceTo(a, '2027-07-01');
      const offer = acceptableBirdOffer(a);
      expect(previewOffer(a, offer).submittable).toBe(true);
      const { offer: made } = createOffer(a, offer);
      a.close();
      const b = openSaveDb(path);
      saves.push(b);
      expect(offseasonSettings(b).offers![made.id]!.status).toBe('PENDING');
      const pending = tables(b);
      expect(createOffer(b, offer)).toMatchObject({ applied: false, offer: { id: made.id } });
      expect(tables(b)).toBe(pending);
      advanceTo(b, '2027-07-06');
      const accepted = offseasonSettings(b).offers![made.id]!;
      expect(accepted).toMatchObject({ status: 'ACCEPTED', contractId: expect.any(String) });
      const signed = b.db.select().from(contract).where(and(eq(contract.playerId, offer.playerId), eq(contract.startSeason, 2027))).all();
      expect(signed.map(c => c.id)).toEqual([accepted.contractId]);
      b.close();
      const c = openSaveDb(path); saves.push(c);
      const closed = tables(c);
      expect(previewOffer(c, offer)).toMatchObject({ submittable: false, blockers: [{ code: 'ALREADY_SIGNED' }] });
      expect(statusOf(() => createOffer(c, offer))).toBe(409);
      expect(respondToOffers(c, offseasonContext(c), nextSeasonFinancials(c, 2027)!, '2027-07-06')).toEqual([]);
      expect(tables(c)).toBe(closed);
      expect(Object.values(offseasonSettings(c).offers ?? {}).filter(o => o.playerId === offer.playerId)).toEqual([accepted]);
    });

    it.skip('records exception usage and a hard cap on signing, and voids a stale offer once the exception is depleted', () => {
      const ok = fixture();
      advanceTo(ok, '2027-07-01');
      const lf = savedCapProjection(ok, 2027)!.lf;
      const offer = acceptableOffer(ok, 'NT_MLE', (x) => x.ntMLE);
      const { offer: made } = createOffer(ok, offer);
      advanceTo(ok, '2027-07-06');
      expect(offseasonSettings(ok).offers![made.id]!.status).toBe('ACCEPTED');
      expect(ok.db.select().from(capException).where(eq(capException.id, 'exc-2027-CHI-NT_MLE')).get())
        .toMatchObject({ originalAmount: lf.ntMLE, remainingAmount: lf.ntMLE - offer.firstYearSalary, hardCapOnUse: 'APRON1' });
      expect(ok.db.select().from(teamSeasonSnapshot).where(and(eq(teamSeasonSnapshot.teamId, 'CHI'), eq(teamSeasonSnapshot.season, 2027))).get()?.hardCapLevel).toBe('APRON1');

      const stale = fixture();
      advanceTo(stale, '2027-07-01');
      const { offer: pending } = createOffer(stale, offer);
      stale.db.insert(capException).values({ id: 'exc-2027-CHI-NT_MLE', teamId: 'CHI', type: 'NT_MLE', season: 2027, originalAmount: lf.ntMLE, remainingAmount: 0, createdDate: '2027-07-02', maxYears: 4, raisePct: 0.05, hardCapOnUse: 'APRON1', usedBy: ['elsewhere'] }).run();
      advanceTo(stale, '2027-07-06');
      const r = offseasonSettings(stale).offers![pending.id]!;
      expect(r.status).toBe('VOID');
      expect(r.explanation).toMatch(/No longer legal/);
      expect(stale.db.select().from(freeAgent).where(eq(freeAgent.playerId, offer.playerId)).get()!.signedContractId).toBeNull();
    });
  });

  describe('routes', () => {
    it('advances, offers, withdraws and renounces over HTTP; GET stays a pure read', async () => {
      const save = fixture({ date: '2027-06-30' });
      const app = Fastify();
      registerOffseasonRoutes(app, save, { draftReadiness: draftDone });
      await app.ready();
      const adv = await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
      expect(adv.statusCode).toBe(200);
      expect((adv.json().offseason as OffseasonDto).phase).toBe('MORATORIUM');
      expect((await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'year' } })).statusCode).toBe(400);
      const snap = tables(save);
      const dto = (await app.inject({ method: 'GET', url: '/api/offseason' })).json() as OffseasonDto;
      expect(tables(save)).toBe(snap);
      expect(dto.freeAgency.open).toBe(true);
      expect(dto.freeAgency.team?.teamId).toBe('CHI');
      const offer = acceptableBirdOffer(save);
      const made = await app.inject({ method: 'POST', url: '/api/offseason/offers', payload: offer });
      expect(made.statusCode).toBe(200);
      const id = made.json().result.offerId as string;
      expect((await app.inject({ method: 'POST', url: '/api/offseason/offers', payload: { ...offer, raisePct: 0.5 } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: `/api/offseason/offers/${id}/withdraw` })).json().result).toBe(true);
      expect((await app.inject({ method: 'POST', url: `/api/offseason/holds/${offer.playerId}/renounce` })).json().result).toBe(true);
      expect((await app.inject({ method: 'POST', url: '/api/offseason/holds/nobody/renounce' })).statusCode).toBe(404);
      await app.close();
    });
  });
});
