import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import {
  capHold, freeAgent, season, contract, contractYear, draftPick, inboxMessage, openSaveDb, person, player, playerPhysical, rosterSlot, saveMeta, transactionLedger,
  type SaveHandle,
} from '@nba/schema';
import { asc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveFinancials } from './financials.js';
import { draftRights, resolveCpuRookieRights, retainDraftRights, SECOND_ROUND_REASON, signRookieScale, stashDraftRights } from './rookies.js';
import { teamSigningState } from '../offseason/freeAgency.js';
import { registerDraftRoutes } from './routes.js';
import { unsignedTradeRights } from './tradeRights.js';
import { draftBlockers, draftReadiness } from './service.js';
import {
  changes, cleanup, expectAction, financialsRowFor, fixture, insertFinancials, insertFinancialsRow, lastTempDir, runDraft, teamId, tempPath, testRookieScale, track, USER,
  type FixtureOptions,
} from './testFixture.js';

afterEach(cleanup);

/** Fixture with both rounds drafted. The user (T05) holds picks 3 (conveyed from T02) and 6. */
function drafted(opts: FixtureOptions = {}) {
  const save = fixture({ financials: 'scale', secondRound: 'published', ...opts });
  runDraft(save);
  return save;
}
const userRight = (save: SaveHandle) => draftRights(save, 2027).rights.find((r) => r.isUser && r.round === 1)!;
const userRights = (save: SaveHandle) => draftRights(save, 2027).rights.filter((r) => r.isUser && r.round === 1);
const retainUser = (save: SaveHandle) => { for (const r of userRights(save)) if (r.status === 'UNSIGNED') retainDraftRights(save, { playerId: r.playerId }); };
function books(save: SaveHandle) {
  return [save.db.select().from(contract).orderBy(asc(contract.id)).all(), save.db.select().from(contractYear).orderBy(asc(contractYear.id)).all(),
    save.db.select().from(rosterSlot).orderBy(asc(rosterSlot.id)).all(), save.db.select().from(transactionLedger).orderBy(asc(transactionLedger.id)).all(),
    save.db.select().from(inboxMessage).orderBy(asc(inboxMessage.id)).all(), save.db.select().from(saveMeta).get()];
}
const settings = (save: SaveHandle) => save.db.select().from(saveMeta).get()!.settings as Record<string, any>;

/** Fill a team with `n` standard contracts covering 2027-28. */
function fillRoster(save: SaveHandle, team: string, n: number) {
  for (let i = 0; i < n; i++) {
    const id = `vet-${team}-${i}`;
    save.db.insert(person).values({ id, firstName: 'Vet', lastName: String(i), nationality: [], kind: 'PLAYER', externalId: null, dataQuality: null }).run();
    save.db.insert(player).values({ personId: id, positions: ['SF'], yos: 5, noTradeClause: false, injuryStatus: 'HEALTHY', dataQuality: null }).run();
    save.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId: team, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: '2025-07-06',
      startSeason: 2026, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false,
      signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    for (const s of [2026, 2027]) {
      save.db.insert(contractYear).values({ id: `c-${id}-${s}`, contractId: `c-${id}`, teamId: team, season: s, baseSalary: 3_000_000, capHit: 3_000_000,
        taxHit: 3_000_000, guaranteeType: 'FULL', guaranteeAmount: 3_000_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    }
  }
}

/** Every drafted player's history, rights, contract and roster agree. */
function expectConsistent(save: SaveHandle) {
  for (const r of draftRights(save, 2027).rights) {
    const pl = save.db.select().from(player).where(eq(player.personId, r.playerId)).get()!;
    const pick = save.db.select().from(draftPick).where(eq(draftPick.id, r.pickId)).get()!;
    expect(pick.resolvedPlayerId).toBe(r.playerId);
    expect(pl).toMatchObject({ draftYear: 2027, draftRound: r.round, draftTeamId: r.teamId });
    expect(save.db.select().from(playerPhysical).where(eq(playerPhysical.playerId, r.playerId)).get()).toBeTruthy();
    const contracts = save.db.select().from(contract).where(eq(contract.playerId, r.playerId)).all();
    const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, r.playerId)).get();
    const ledger = save.db.select().from(transactionLedger).all().filter((l) => l.playerIds.includes(r.playerId)).map((l) => l.type).sort();
    if (r.status === 'SIGNED') {
      expect(contracts).toHaveLength(1);
      expect(contracts[0]).toMatchObject({ id: r.contractId, teamId: r.teamId, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION' });
      expect(slot).toMatchObject({ teamId: r.teamId, slotType: 'STANDARD' });
      expect(ledger).toEqual(['DRAFT_PICK', 'SIGN']);
    } else {
      expect(contracts).toHaveLength(0);
      expect(slot).toBeUndefined();
      expect(ledger).toEqual(['DRAFT_PICK']);
    }
  }
  expect(save.sqlite.pragma('foreign_key_check')).toEqual([]);
}

describe('draft rights and rookie-scale contracts (C3)', () => {
  it('gives every made pick held rights; reads never write; round 2 stays unsigned with its reason', () => {
    const save = drafted({ secondRound: 'published' });
    const before = changes(save);
    const { rights } = draftRights(save, 2027);
    expect(rights).toHaveLength(60);
    expect(rights.every((r) => r.status === 'UNSIGNED' && r.contractId === null)).toBe(true);
    const mine = userRight(save);
    expect(mine).toMatchObject({ pickId: 'r1-T02', number: 3, overall: 3, teamId: USER, signBlockedReason: null });
    // Pick 3 of the test scale: $9.5M at 100%, +5%/yr; signed at 120%.
    expect(mine.terms).toEqual({ season: 2027, scalePct: 120, salaries: [11_400_000, 11_970_000, 12_540_000, 13_110_000],
      options: ['NONE', 'NONE', 'ROOKIE_TEAM_OPTION', 'ROOKIE_TEAM_OPTION'], projected: true, gameScale: false,
      scaleSource: { kind: 'LEAGUE_TABLE', anchor: null, algorithm: null, label: null } });
    const second = rights.find((r) => r.round === 2)!;
    expect(second).toMatchObject({
      status: 'UNSIGNED', reason: expect.stringMatching(/second-round/i), signBlockedReason: null,
      terms: expect.objectContaining({ season: 2027, scalePct: 100, options: ['NONE', 'NONE', 'TEAM'] }),
    });
    draftBlockers(save, 2027); draftReadiness(save, 2027);
    expect(changes(save)).toBe(before);
    expect(save.db.select().from(contract).all()).toHaveLength(0);
    // Second-round rights never block readiness; only the 30 unsigned first-rounders do.
    expect(draftBlockers(save, 2027).map((b) => b.code)).toEqual(Array(30).fill('FIRST_ROUND_UNSIGNED'));
    const r2 = rights.find((r) => r.round === 2 && r.isUser)!;
    // User can retain second-round rights:
    const keptR2 = retainDraftRights(save, { playerId: r2.playerId });
    expect(keptR2.status).toBe('RETAINED');
    // And can sign second-round rights (2 or 3 year second-round exception or two-way):
    const signedR2 = signRookieScale(save, { playerId: r2.playerId, years: 3 });
    expect(signedR2.terms.salaries).toHaveLength(3);
    expect(save.db.select().from(contract).where(eq(contract.id, signedR2.contractId)).get()?.mechanism).toBe('SECOND_ROUND_EXCEPTION');
  });

  it('fails closed without financials or a scale, then resolves projection and provider in order', () => {
    const none = drafted({ financials: 'none' });
    expect(userRight(none).signBlockedReason).toMatch(/2027-28 salary cap figures are not in this save/);
    const before = books(none);
    expectAction(() => signRookieScale(none, { playerId: userRight(none).playerId }), 409, 'SIGNING_UNAVAILABLE');
    expect(books(none)).toEqual(before);

    const noScale = drafted({ financials: 'no-scale' });
    expect(userRight(noScale).signBlockedReason).toMatch(/2027-28 rookie scale is not loaded/);
    // An injected provider (lane B's helper once wired) supplies the scale.
    const withProvider = draftRights(noScale, 2027, { scaleProvider: () => testRookieScale() }).rights.find((r) => r.isUser)!;
    expect(withProvider.terms?.salaries[0]).toBe(11_400_000);

    // Lane D's persisted projection is used when the league_financials row is absent, and is marked projected.
    const projected = drafted({ financials: 'none' });
    const s = settings(projected);
    projected.db.update(saveMeta).set({ settings: { ...s, offseason: { version: 1, financials: { 2027: financialsRowFor(2027, testRookieScale()) } } } }).run();
    expect(resolveFinancials(projected, 2027)).toMatchObject({ ok: true, source: 'OFFSEASON_PROJECTION', projected: true });
    // The persisted league_financials row wins over a projection (exercised on 2026, whose season row exists).
    projected.db.update(saveMeta).set({ settings: { ...settings(projected), offseason: { financials: { 2026: financialsRowFor(2026, []) } } } }).run();
    insertFinancialsRow(projected, 2026, [[1, 2, 3, 4]]);
    expect(resolveFinancials(projected, 2026)).toMatchObject({ ok: true, source: 'LEAGUE_FINANCIALS', rookieScale: [[1, 2, 3, 4]] });
    projected.db.update(saveMeta).set({ settings: { ...s, offseason: { version: 1, financials: { 2027: financialsRowFor(2027, testRookieScale()) } } } }).run();
    const signed = signRookieScale(projected, { playerId: userRight(projected).playerId });
    expect(signed.terms.projected).toBe(true);
    expect(projected.db.select().from(transactionLedger).where(eq(transactionLedger.type, 'SIGN')).get()!.notes).toContain('projected financials');
    expect(projected.db.select().from(inboxMessage).where(eq(inboxMessage.id, `rookie-sign-${signed.playerId}`)).get()!.body).toContain('projected');
    // A malformed projection is never used.
    projected.db.update(saveMeta).set({ settings: { ...s, offseason: { financials: { 2027: { cap: 'lots' } } } } }).run();
    expect(resolveFinancials(projected, 2027)).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
  });

  it('signs the user pick atomically: contract, four years, options, roster slot, ledger and inbox', () => {
    const save = drafted();
    const right = userRight(save);
    expectAction(() => signRookieScale(save, { playerId: draftRights(save, 2027).rights[0]!.playerId }), 403, 'NOT_USER_RIGHTS');
    expectAction(() => signRookieScale(save, { playerId: 'nobody' }), 404, 'UNKNOWN_PLAYER');
    expect(() => signRookieScale(save, { playerId: right.playerId, scalePct: 121 })).toThrow(RangeError);
    const signed = signRookieScale(save, { playerId: right.playerId });
    expect(signed).toMatchObject({ playerId: right.playerId, teamId: USER, contractId: 'rookie-2027-r1-T02' });
    expect(save.db.select().from(contract).where(eq(contract.id, signed.contractId)).get()).toMatchObject({
      type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', startSeason: 2027, signedDate: '2027-06-20', terminatedDate: null });
    const years = save.db.select().from(contractYear).where(eq(contractYear.contractId, signed.contractId)).orderBy(asc(contractYear.season)).all();
    expect(years.map((y) => [y.season, y.baseSalary, y.capHit, y.guaranteeType, y.guaranteeAmount, y.optionType, y.optionDeadline])).toEqual([
      [2027, 11_400_000, 11_400_000, 'FULL', 11_400_000, 'NONE', null],
      [2028, 11_970_000, 11_970_000, 'FULL', 11_970_000, 'NONE', null],
      [2029, 12_540_000, 12_540_000, 'NONE', 0, 'ROOKIE_TEAM_OPTION', '2028-10-31'],
      [2030, 13_110_000, 13_110_000, 'NONE', 0, 'ROOKIE_TEAM_OPTION', '2029-10-31'],
    ]);
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, right.playerId)).get()).toMatchObject({ teamId: USER, slotType: 'STANDARD' });
    expect(save.db.select().from(transactionLedger).where(eq(transactionLedger.type, 'SIGN')).all()).toMatchObject([
      { teamId: USER, contractId: signed.contractId, exceptionUsed: 'ROOKIE', salaryDelta: 11_400_000, pickIds: ['r1-T02'] }]);
    expect(userRight(save)).toMatchObject({ status: 'SIGNED', contractId: signed.contractId });
    const after = books(save);
    expectAction(() => signRookieScale(save, { playerId: right.playerId }), 409, 'ALREADY_SIGNED');
    expectAction(() => retainDraftRights(save, { playerId: right.playerId }), 409, 'ALREADY_SIGNED');
    expect(books(save)).toEqual(after);
    expect(settings(save).unrelated).toEqual({ keep: true });
    expectConsistent(save);
  });

  it('backfills the physical row of a player drafted before C3 when he signs', () => {
    const save = drafted();
    const right = userRight(save);
    save.db.delete(playerPhysical).where(eq(playerPhysical.playerId, right.playerId)).run();
    signRookieScale(save, { playerId: right.playerId });
    expect(save.db.select().from(playerPhysical).where(eq(playerPhysical.playerId, right.playerId)).get())
      .toMatchObject({ heightIn: 78, weightLb: 215, dataQuality: { heightIn: 'GENERATED' } });
    expectConsistent(save);
  });

  it('respects the roster maximum: never creates an illegal contract, and the CPU retains with the reason', () => {
    const save = drafted();
    fillRoster(save, USER, 15);
    fillRoster(save, 'T00', 15);
    const right = userRight(save);
    expect(right.terms).toBeNull();
    expect(right.signBlockedReason).toMatch(/16 standard players under contract \(max 15\)/);
    const before = books(save);
    expectAction(() => signRookieScale(save, { playerId: right.playerId }), 409, 'SIGNING_ILLEGAL');
    expect(books(save)).toEqual(before);
    const cpu = resolveCpuRookieRights(save, 2027);
    expect(cpu.signed).toHaveLength(27);
    expect(cpu.retained).toEqual([{ playerId: draftRights(save, 2027).rights[0]!.playerId, teamId: 'T00', reason: expect.stringMatching(/max 15/) }]);
    expect(draftRights(save, 2027).rights[0]).toMatchObject({ status: 'RETAINED', retainedBy: 'CPU' });
    expectConsistent(save);
  });

  it('runs a deterministic, idempotent CPU policy that never acts for the user; readiness needs the user decision', () => {
    const a = drafted(); const b = drafted();
    const ra = resolveCpuRookieRights(a, 2027); const rb = resolveCpuRookieRights(b, 2027);
    expect(ra.signed).toHaveLength(28); expect(ra.retained).toEqual([]);
    expect(ra).toEqual(rb);
    expect(books(a).slice(0, 4)).toEqual(books(b).slice(0, 4));
    expect(ra.signed.every((s) => s.teamId !== USER && s.terms.scalePct === 120)).toBe(true);
    const before = changes(a);
    expect(resolveCpuRookieRights(a, 2027)).toEqual({ year: 2027, signed: [], retained: [] });
    expect(changes(a)).toBe(before);
    expect(draftBlockers(a, 2027).map((b) => [b.code, b.entityId])).toEqual([['FIRST_ROUND_UNSIGNED', 'r1-T02'], ['FIRST_ROUND_UNSIGNED', 'r1-T05']]);
    expect(draftReadiness(a, 2027)).toEqual({ year: 2027, complete: false, unresolvedPickIds: ['r1-T02', 'r1-T05'], pendingRookieContracts: 2 });
    signRookieScale(a, { playerId: userRights(a)[1]!.playerId });
    expect(draftReadiness(a, 2027)).toEqual({ year: 2027, complete: false, unresolvedPickIds: ['r1-T02'], pendingRookieContracts: 1 });
    // Explicitly retained rights complete the draft; signing later clears the retained entry.
    const kept = retainDraftRights(a, { playerId: userRight(a).playerId });
    expect(kept).toMatchObject({ status: 'RETAINED', retainedBy: 'USER' });
    expectAction(() => retainDraftRights(a, { playerId: kept.playerId }), 409, 'ALREADY_RETAINED');
    expect(draftReadiness(a, 2027)).toEqual({ year: 2027, complete: true, unresolvedPickIds: [] });
    expect(settings(a).draft.retained[kept.playerId]).toMatchObject({ by: 'USER', teamId: USER, pickId: 'r1-T02' });
    signRookieScale(a, { playerId: kept.playerId, scalePct: 80 });
    expect(settings(a).draft.retained[kept.playerId]).toBeUndefined();
    expect(userRight(a)).toMatchObject({ status: 'SIGNED' });
    expect(a.db.select().from(contractYear).where(eq(contractYear.contractId, 'rookie-2027-r1-T02')).all()[0]!.baseSalary).toBe(7_600_000);
    expect(draftReadiness(a, 2027).complete).toBe(true);
    expect(settings(a).unrelated).toEqual({ keep: true });
    expectConsistent(a);
  });

  it('retains CPU rights with the exact reason when financials are missing, then signs once they arrive', () => {
    const save = drafted({ financials: 'none' });
    const first = resolveCpuRookieRights(save, 2027);
    expect(first.signed).toEqual([]);
    expect(first.retained).toHaveLength(28);
    expect(first.retained[0]!.reason).toMatch(/2027-28 salary cap figures are not in this save/);
    retainUser(save);
    expect(draftReadiness(save, 2027).complete).toBe(true);
    insertFinancials(save, 2027, testRookieScale());
    const second = resolveCpuRookieRights(save, 2027);
    expect(second.signed).toHaveLength(28);
    // The user's retained rights are the user's decision: the CPU policy never signs them.
    expect(userRight(save)).toMatchObject({ status: 'RETAINED', retainedBy: 'USER' });
    expect(Object.keys(settings(save).draft.retained).sort()).toEqual(userRights(save).map((r) => r.playerId).sort());
    expectConsistent(save);
  });

  it('rolls back a signing and a whole CPU batch when a write fails, and maps a held writer to 503', () => {
    const path = tempPath(); const save = fixture({ path, financials: 'scale', secondRound: 'published' }); runDraft(save);
    save.sqlite.exec("CREATE TRIGGER reject_sign BEFORE INSERT ON transaction_ledger WHEN NEW.type = 'SIGN' BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    const before = books(save);
    expect(() => signRookieScale(save, { playerId: userRight(save).playerId })).toThrow('injected failure');
    expect(books(save)).toEqual(before);
    save.sqlite.exec('DROP TRIGGER reject_sign');
    save.sqlite.exec(`CREATE TRIGGER reject_late BEFORE INSERT ON roster_slot WHEN (SELECT count(*) FROM roster_slot) >= 5
      BEGIN SELECT RAISE(ABORT, 'injected batch failure'); END`);
    expect(() => resolveCpuRookieRights(save, 2027)).toThrow('injected batch failure');
    expect(books(save)).toEqual(before);
    save.sqlite.exec('DROP TRIGGER reject_late');
    const other = track(openSaveDb(path)); other.sqlite.pragma('busy_timeout = 0');
    save.sqlite.exec('BEGIN IMMEDIATE');
    expectAction(() => signRookieScale(other, { playerId: userRight(other).playerId }), 503, 'BUSY');
    expectAction(() => resolveCpuRookieRights(other, 2027), 503, 'BUSY');
    save.sqlite.exec('ROLLBACK');
    expect(books(save)).toEqual(before);
  });

  it('keeps history, rights, contracts and roster consistent across reopen and restore', () => {
    const path = tempPath(); const save = fixture({ path, financials: 'scale', secondRound: 'published' }); runDraft(save);
    const preCpu = draftRights(save, 2027); save.close();
    const backup = join(lastTempDir(), 'backup.sqlite'); copyFileSync(path, backup);
    const live = track(openSaveDb(path));
    expect(draftRights(live, 2027)).toEqual(preCpu);
    resolveCpuRookieRights(live, 2027);
    for (const r of userRights(live)) signRookieScale(live, { playerId: r.playerId });
    const signedRights = draftRights(live, 2027); const signedBooks = books(live).slice(0, 4);
    live.close();
    const reopened = track(openSaveDb(path));
    expect(draftRights(reopened, 2027)).toEqual(signedRights);
    expect(draftReadiness(reopened, 2027).complete).toBe(true);
    expectConsistent(reopened);
    // Restoring the pre-signing backup and replaying gives identical contracts and roster.
    const restored = track(openSaveDb(backup));
    expect(draftRights(restored, 2027)).toEqual(preCpu);
    expect(draftReadiness(restored, 2027).complete).toBe(false);
    expectConsistent(restored);
    resolveCpuRookieRights(restored, 2027);
    for (const r of userRights(restored)) signRookieScale(restored, { playerId: r.playerId });
    expect(books(restored).slice(0, 4)).toEqual(signedBooks);
    expectConsistent(restored);
  });

  it('exposes rights, sign, retain and CPU routes with validation and structured errors', async () => {
    const save = drafted(); const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const view = await app.inject('/api/draft/rights');
      expect(view.statusCode).toBe(200);
      expect(view.json()).toMatchObject({ year: 2027, rights: expect.any(Array), blockers: expect.any(Array) });
      expect(view.json().blockers).toHaveLength(30);
      expect(view.body).not.toContain('"trueRatings"');
      const id = userRight(save).playerId;
      expect((await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: {} })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: { playerId: id, scalePct: 130 } })).statusCode).toBe(400);
      const foreign = await app.inject({ method: 'POST', url: '/api/draft/rights/retain', payload: { playerId: draftRights(save, 2027).rights[0]!.playerId } });
      expect(foreign.statusCode).toBe(403); expect(foreign.json().code).toBe('NOT_USER_RIGHTS');
      const cpu = await app.inject({ method: 'POST', url: '/api/draft/rights/cpu' });
      expect(cpu.json().signed).toHaveLength(28);
      const sign = await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: { playerId: id, scalePct: 100 } });
      expect(sign.statusCode).toBe(200);
      expect(sign.json()).toMatchObject({ signing: { playerId: id, terms: { scalePct: 100, salaries: [9_500_000, 9_975_000, 10_450_000, 10_925_000] } } });
      const again = await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: { playerId: id } });
      expect(again.statusCode).toBe(409); expect(again.json().code).toBe('ALREADY_SIGNED');
      expect((await app.inject('/api/draft/rights')).json().blockers.map((b: { entityId: string }) => b.entityId)).toEqual(['r1-T05']);
    } finally { await app.close(); }
  });

  it('supports Item 9 second-round pick exception, two-way signing, and CPU resolution', async () => {
    const save = drafted({ secondRound: 'published' });
    const rights = draftRights(save, 2027).rights;
    const userR2 = rights.find((r) => r.round === 2 && r.isUser)!;
    expect(userR2).toBeTruthy();

    // Article VII 6(k): the option year makes the full term three or four years.
    const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const sign2Yr = await app.inject({
        method: 'POST', url: '/api/draft/rights/sign',
        payload: { playerId: userR2.playerId, mechanism: 'SECOND_ROUND_EXCEPTION', years: 4 },
      });
      expect(sign2Yr.statusCode, sign2Yr.body).toBe(200);
      const res2Yr = sign2Yr.json();
      expect(res2Yr.signing.terms.salaries).toHaveLength(4);
      expect(res2Yr.signing.terms.options).toEqual(['NONE', 'NONE', 'NONE', 'TEAM']);
      const c2 = save.db.select().from(contract).where(eq(contract.id, res2Yr.signing.contractId)).get()!;
      expect(c2.mechanism).toBe('SECOND_ROUND_EXCEPTION');
      expect(c2.type).toBe('STANDARD');
      const slot = save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, userR2.playerId)).get()!;
      expect(slot.slotType).toBe('STANDARD');

      // 2. CPU resolution of round 2 picks
      const cpuR2 = await app.inject({ method: 'POST', url: '/api/draft/rights/cpu', query: { round: '2' } });
      expect(cpuR2.statusCode).toBe(200);
      const r2Res = cpuR2.json();
      expect(r2Res.signed.length + r2Res.retained.length).toBeGreaterThan(0);
      // All signed second-round picks are standard (SECOND_ROUND_EXCEPTION) or TWO_WAY
      for (const s of r2Res.signed) {
        const c = save.db.select().from(contract).where(eq(contract.id, s.contractId)).get()!;
        expect(['SECOND_ROUND_EXCEPTION', 'TWO_WAY_SLOT']).toContain(c.mechanism);
      }

      // Re-run is idempotent:
      const rerun = await app.inject({ method: 'POST', url: '/api/draft/rights/cpu', query: { round: '2' } });
      expect(rerun.statusCode).toBe(200);
      expect(rerun.json().signed).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('rejects a two-year second-round exception without writing a contract', async () => {
    const save = drafted({ secondRound: 'published' });
    const right = draftRights(save, 2027).rights.find(r => r.round === 2 && r.isUser)!;
    const app = Fastify(); registerDraftRoutes(app, save);
    const before = books(save);
    try {
      const response = await app.inject({ method: 'POST', url: '/api/draft/rights/sign', payload: { playerId: right.playerId, mechanism: 'SECOND_ROUND_EXCEPTION', years: 2 } });
      expect(response.statusCode).toBe(400);
      expect(books(save)).toEqual(before);
    } finally { await app.close(); }
  });
  it('keeps retained second-round rights in later reserve views across reopen', () => {
    const save = drafted();
    const right = draftRights(save, 2027).rights.find(r => r.round === 2 && r.isUser)!;
    retainDraftRights(save, { playerId: right.playerId });
    expect(draftRights(save, 2028).rights).toContainEqual(expect.objectContaining({ playerId: right.playerId, year: 2027, status: 'RETAINED' }));
    const reopened = track(openSaveDb(save.sqlite.serialize()));
    expect(draftRights(reopened, 2028).rights).toContainEqual(expect.objectContaining({ playerId: right.playerId, status: 'RETAINED' }));
    signRookieScale(save, { playerId: right.playerId, years: 3 });
    expect(draftRights(save, 2028).rights.some(r => r.playerId === right.playerId)).toBe(false);
  });
  it('permanently renounces unsigned rights, releases the hold and lists the player as UFA exactly once', async () => {
    const save = drafted(), right = userRight(save);
    save.db.insert(capHold).values({ id: 'rights-hold', playerId: right.playerId, teamId: USER, pickId: right.pickId, kind: 'FIRST_ROUND_PICK', season: 2027, amount: 1e6, renounced: false }).run();
    const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const send = () => app.inject({ method: 'POST', url: '/api/draft/rights/renounce', payload: { playerId: right.playerId } });
      const response = await send(); expect(response.statusCode, response.body).toBe(200);
      expect(response.json().applied).toBe(true);
      expect((await send()).json().applied).toBe(false);
      expect(draftRights(save, 2027).rights.some(r => r.playerId === right.playerId)).toBe(false);
      expect(unsignedTradeRights(save).some(r => r.playerId === right.playerId)).toBe(false);
      expect(save.db.select().from(capHold).where(eq(capHold.id, 'rights-hold')).get()?.renounced).toBe(true);
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, right.playerId)).all()).toEqual([expect.objectContaining({ type: 'UFA', birdLevel: 'NONE', capHoldId: null, season: 2027 })]);
      expect(save.db.select().from(draftPick).where(eq(draftPick.id, right.pickId)).get()?.resolvedPlayerId).toBe(right.playerId);
      const reopened = track(openSaveDb(save.sqlite.serialize()));
      expect(draftRights(reopened, 2027).rights.some(r => r.playerId === right.playerId)).toBe(false);
      expect(() => signRookieScale(reopened, { playerId: right.playerId }, { scaleProvider: testRookieScale })).toThrow();
      expect(save.db.select().from(transactionLedger).all().filter(t => t.type === 'RENOUNCE')).toHaveLength(1);
    } finally { await app.close(); }
  });
  it('signs a retained second-rounder in the current cap year after his draft year', () => {
    const save = drafted(), right = draftRights(save, 2027).rights.find(r => r.round === 2 && r.isUser)!;
    retainDraftRights(save, { playerId: right.playerId });
    insertFinancials(save, 2028, testRookieScale());
    save.db.update(saveMeta).set({ currentDate: '2028-07-06' }).run();
    save.db.insert(season).values({ season: 2027, phase: 'FREE_AGENCY_OPEN' }).run();
    const result = signRookieScale(save, { playerId: right.playerId, years: 3 });
    expect(result.terms.season).toBe(2028);
    expect(save.db.select().from(contract).where(eq(contract.id, result.contractId)).get()?.startSeason).toBe(2028);
  });
  it('rolls renunciation back on a failed ledger write and rejects another team’s rights', async () => {
    const save = drafted(), mine = userRight(save);
    const other = draftRights(save, 2027).rights.find(r => !r.isUser)!;
    const app = Fastify(); registerDraftRoutes(app, save);
    try {
      const foreign = await app.inject({ method: 'POST', url: '/api/draft/rights/renounce', payload: { playerId: other.playerId } });
      expect(foreign.statusCode).toBe(403);
      save.sqlite.exec("CREATE TRIGGER fail_renounce BEFORE INSERT ON transaction_ledger WHEN NEW.type = 'RENOUNCE' BEGIN SELECT RAISE(ABORT, 'renounce write failure'); END");
      const before = save.sqlite.serialize();
      const failed = await app.inject({ method: 'POST', url: '/api/draft/rights/renounce', payload: { playerId: mine.playerId } });
      expect(failed.statusCode).toBe(500);
      expect(save.sqlite.serialize()).toEqual(before);
      expect(unsignedTradeRights(save).some(r => r.playerId === mine.playerId)).toBe(true);
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, mine.playerId)).all()).toEqual([]);
    } finally { await app.close(); }
  });
  it('counts unsigned first-round holds in authoritative signing books, excluding second-round and stashed rights', () => {
    const save = drafted(), firsts = userRights(save);
    const state = teamSigningState(save, USER, 2026);
    for (const right of firsts) expect(state.books.capHolds).toContainEqual(expect.objectContaining({ playerId: right.playerId, amount: Math.round(testRookieScale()[right.number! - 1]![0]! * 1.2) }));
    const second = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 2)!;
    expect(state.books.capHolds.some(h => h.playerId === second.playerId)).toBe(false);
    stashDraftRights(save, { playerId: firsts[0]!.playerId });
    expect(teamSigningState(save, USER, 2026).books.capHolds.find(h => h.playerId === firsts[0]!.playerId)?.amount ?? 0).toBe(0);
    expect(teamSigningState(save, USER, 2026).books.capHolds.some(h => h.playerId === firsts[0]!.playerId)).toBe(false);
  });
  it('does not recreate draft rights after the signed rookie contract is waived', () => {
    const save = drafted(), right = userRight(save);
    const signed = signRookieScale(save, { playerId: right.playerId }, { scaleProvider: testRookieScale });
    save.db.update(contract).set({ terminatedDate: '2027-08-01' }).where(eq(contract.id, signed.contractId)).run();
    save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, right.playerId)).run();
    expect(() => signRookieScale(save, { playerId: right.playerId }, { scaleProvider: testRookieScale })).toThrowError(expect.objectContaining({ code: 'ALREADY_SIGNED' }));
    expect(draftRights(save, 2027).rights.find(r => r.playerId === right.playerId)?.status).toBe('SIGNED');
  });
  it('reports unavailable unsigned-first hold authority instead of offering an unverified second-round signing', () => {
    const save = drafted({ financials: 'no-scale' });
    const rights = draftRights(save, 2027).rights;
    const second = rights.find(r => r.isUser && r.round === 2)!;
    expect(second.terms).toBeNull();
    expect(second.signBlockedReason).toMatch(/scale|hold/i);
  });
  it('signs a second-round reserve player into a two-way slot with no standard-roster or salary delta', () => {
    const save = drafted(), right = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 2)!;
    save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    const standards = save.db.select().from(rosterSlot).all().filter(r => r.slotType === 'STANDARD').length;
    const signed = signRookieScale(save, { playerId: right.playerId, mechanism: 'TWO_WAY_SLOT' });
    expect(save.db.select().from(contract).where(eq(contract.id, signed.contractId)).get()?.type).toBe('TWO_WAY');
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, right.playerId)).get()?.slotType).toBe('TWO_WAY');
    expect(save.db.select().from(rosterSlot).all().filter(r => r.slotType === 'STANDARD')).toHaveLength(standards);
    expect(save.db.select().from(transactionLedger).all().find(t => t.contractId === signed.contractId)?.salaryDelta).toBe(0);
    expect(unsignedTradeRights(save).some(r => r.playerId === right.playerId)).toBe(false);
  });
});
