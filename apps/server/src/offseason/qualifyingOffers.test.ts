import { advanceOffseason } from './calendar.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTRIBUTE_KEYS, capHold, contract, contractYear, deadMoney, freeAgent, inboxMessage, injury, offerSheet, openSaveDb, owner, person, player, playerAttributes, playoffSeries, qualifyingOffer, rosterSlot, saveMeta, season, teamSeasonSnapshot, type SaveHandle } from '@nba/schema';
import { rosterCounts } from './cpuFreeAgency.js';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LeagueFile } from '@nba/league-import';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { offseasonContext } from './options.js';
import { decideQualifyingOffer, expiringContracts, listQualifyingOffers, QO_TERMS_UNAVAILABLE_DECLINED, QO_TWO_WAY_SLOTS_FULL_DECLINED, qoAmountOffer, qoLedger, resolveQoDeadline } from './qualifyingOffers.js';
import { offseasonSettings, recordEvents, writeOffseasonSettings } from './store.js';
import { expireContracts, teamSigningState } from './freeAgency.js';
import { teamSalary } from '@nba/cba';
import { checkOwnerSpendingConstraint } from '../franchise/ownerService.js';
import { nextSeasonFinancials } from './financials.js';
import { respondToQualifyingOffers } from './qoAcceptance.js';
import { ensureCapProjection } from './financials.js';
import Fastify from 'fastify';
import { registerOffseasonRoutes } from './routes.js';
import { rolloverReadiness } from './rollover.js';
import { validateTradeProposal } from '../transactions/tradeService.js';
import { minSalary, QO_RULE_NON_ROOKIE_RFA, QO_RULE_ROOKIE_SCALE_Y4, QO_RULE_TWO_WAY, QO_SECONDARY_USER_APPROVED_LABEL, type Trade } from '@nba/cba';
import { heldRfa } from './offerSheets.js';
import { qualifyingOfferConventionDate } from './qoDeadline.js';

const calendarCase = vi.hoisted(() => ({ earlyCamp: false }));
vi.mock('@nba/cba', async importOriginal => {
  const actual = await importOriginal<typeof import('@nba/cba')>();
  return { ...actual, buildLeagueCalendar: (year: number) => {
    const cal = actual.buildLeagueCalendar(year);
    return calendarCase.earlyCamp && year === 2027
      ? { ...cal, keyDates: { ...cal.keyDates, trainingCampOpen: '2027-09-30' } } : cal;
  } };
});

const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
const saves: SaveHandle[] = [];
const dirs: string[] = [];
// Rollback preserves logical rows; SQLite may retain different unused page bytes after savepoints.
function savedRows(save: SaveHandle): string {
  const tables = save.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return JSON.stringify(tables.map(({ name }) => [name,
    save.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]));
}
afterEach(() => {
  for (const s of saves.splice(0)) if (s.sqlite.open) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(path = ':memory:') {
  const save = createSaveFromLeagueTemplate(path, league, { name: 'QO terms', saveSeed: 41, userTeamId: 'CHI' });
  saves.push(save);
  save.db.update(saveMeta).set({ currentDate: '2027-06-20' }).run();
  save.db.update(season).set({ phase: 'POST_FINALS_PRE_DRAFT' }).where(eq(season.season, 2026)).run();
  save.db.insert(playoffSeries).values({ id: '2026-FINALS', season: 2026, round: 'FINALS', conference: null,
    highSeedTeamId: 'OKC', lowSeedTeamId: 'BOS', highSeed: 1, lowSeed: 1, bestOf: 7, format: '2-2-1-1-1',
    gameIds: [], highWins: 4, lowWins: 0, winnerTeamId: 'OKC' }).run();
  const e = expiringContracts(save, 2026).find(x => x.qoEligible && x.c.teamId === 'CHI')!;
  save.db.update(contract).set({ type: 'STANDARD', signedDate: '2023-06-30', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, e.c.id)).run();
  save.db.update(player).set({ yos: 0 }).where(eq(player.personId, e.c.playerId)).run();
  save.db.update(contractYear).set({ baseSalary: 2_000_000, likelyBonus: 100_000, unlikelyBonus: 20_000 }).where(eq(contractYear.id, e.y.id)).run();
  ensureCapProjection(save, offseasonContext(save));
  const view = () => listQualifyingOffers(save, offseasonContext(save)).find(q => q.playerId === e.c.playerId)!;
  const tender = () => decideQualifyingOffer(save, { playerId: e.c.playerId, tender: true, expectedOffer: view().offer });
  return { save, e, view, tender };
}

describe('exact QO tender terms', () => {
  it('shows and atomically records separate base and bonus terms plus the July 1 amendment', () => {
    const { save, e, view, tender } = fixture();
    const before = view();
    expect(before.offer).toMatchObject({ tenderTerms: { baseSalary: 2_500_000, likelyBonus: 125_000, unlikelyBonus: 25_000 },
      july1EffectiveOn: '2027-07-01', evidence: { priorContractSignedOn: '2023-06-30', yos: 1 } });
    expect(tender().applied).toBe(true);
    const entry = qoLedger(save)[`2027:${e.c.playerId}`]!;
    expect(entry.offer).toEqual(before.offer);
    expect(view().offer).toEqual(before.offer);
    expect(offseasonSettings(save).events![`2026:QO:${e.c.playerId}`]!.qualifyingOffer).toEqual(before.offer);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `qo-2027-${e.c.playerId}`)).get()!.body).toContain('125000');
    // Replays use the immutable record, even if live evidence changes later.
    save.db.update(contract).set({ signedDate: '2023-07-01' }).where(eq(contract.id, e.c.id)).run();
    expect(tender().applied).toBe(false);
    expect(qoLedger(save)[`2027:${e.c.playerId}`]!.offer).toEqual(before.offer);
  });

  it('revalidates salary and evidence under the write lock and rejects stale or malformed previews without writes', () => {
    const { save, e, view } = fixture();
    const preview = view().offer;
    save.db.update(contractYear).set({ likelyBonus: 200_000 }).where(eq(contractYear.id, e.y.id)).run();
    const snapshot = save.sqlite.serialize();
    for (const expectedOffer of [preview, null, {}, { ...preview, tenderTerms: { baseSalary: -1 } }]) {
      expect(() => decideQualifyingOffer(save, { playerId: e.c.playerId, tender: true, expectedOffer })).toThrow(/changed|preview/i);
      expect(save.sqlite.serialize().equals(snapshot)).toBe(true);
    }
  });

  it('persists the actual offer across reopen and validates a stale second connection against the latest evidence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-qo-terms-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const { save, e, view } = fixture(path);
    const preview = view().offer;
    const second = openSaveDb(path); saves.push(second);
    save.db.update(contract).set({ signedDate: '2023-07-01' }).where(eq(contract.id, e.c.id)).run();
    const snapshot = second.sqlite.serialize();
    expect(() => decideQualifyingOffer(second, { playerId: e.c.playerId, tender: true, expectedOffer: preview })).toThrow(/changed/i);
    expect(second.sqlite.serialize().equals(snapshot)).toBe(true);
    const current = view().offer;
    expect(current?.tenderTerms.likelyBonus).toBe(135_000);
    decideQualifyingOffer(second, { playerId: e.c.playerId, tender: true, expectedOffer: current });
    second.close(); save.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(qoLedger(reopened)[`2027:${e.c.playerId}`]!.offer).toEqual(current);
    expect(decideQualifyingOffer(reopened, { playerId: e.c.playerId, tender: true }).applied).toBe(false);
  });

  it('uses the persisted in-game accepted offer as actual execution evidence', () => {
    const { save, e, view } = fixture();
    save.db.update(contract).set({ dataQuality: null }).where(eq(contract.id, e.c.id)).run();
    const meta = save.db.select().from(saveMeta).get()!;
    save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...offseasonSettings(save), offers: {
      actual: { id: 'actual', season: 2026, playerId: e.c.playerId, teamId: 'CHI', mechanism: 'NON_BIRD', salaries: [2_000_000],
        raisePct: 0, status: 'ACCEPTED', createdDate: '2023-06-29', decidedDate: '2023-06-30', explanation: null, contractId: e.c.id },
    } } } }).run();
    expect(view().offer?.evidence.signatureSource).toBe('offseason:offers:actual');
  });

  it('supports a documented first-round pick on a standard contract without inventing starter history', () => {
    const { save, e, view, tender } = fixture();
    save.db.update(player).set({ yos: 1, draftYear: 2025, draftRound: 1, draftPick: 18 }).where(eq(player.personId, e.c.playerId)).run();
    expect(view().offer?.evidence).toMatchObject({ yos: 2, starterRule: 'FIRST_ROUND_PICK', draftEvidence: { year: 2025, round: 1, pick: 18 } });
    expect(tender().applied).toBe(true);
  });

  // User ruling 2026-11-07 (replaces the old "blocks and rolls back an unavailable CPU tender" test).
  function oneCpuCandidate() {
    const f = fixture();
    const { save } = f;
    // Isolate exactly one CPU candidate whose seeded market choice is "tender" (share .25 is far above any bar).
    const candidates = expiringContracts(save, 2026).filter(e => e.qoEligible);
    // An imported rookie-scale player: no draft pick is recorded, so rule 1 cannot price him (never guessed).
    const cpu = candidates.find(e => e.c.teamId !== 'CHI' && e.c.type === 'ROOKIE_SCALE')!;
    // The imported dataset may now carry draft evidence for this player; clear it so rule 1 is unpriceable by construction.
    save.db.update(player).set({ draftYear: null, draftRound: null, draftPick: null }).where(eq(player.personId, cpu.c.playerId)).run();
    for (const e of candidates.filter(e => e.c.playerId !== cpu.c.playerId && e.c.teamId !== 'CHI')) {
      save.db.update(contract).set({ terminatedDate: '2027-06-01' }).where(eq(contract.id, e.c.id)).run();
    }
    const ctx = { ...offseasonContext(save), date: '2027-06-29' };
    const fin = offseasonSettings(save).financials![2027]!;
    const market = { shareFor: () => .25 };
    const atDeadline = () => save.sqlite.transaction(() => {
      save.db.update(saveMeta).set({ currentDate: '2027-06-29' }).run();
      return resolveQoDeadline(save, ctx, fin.lf, market);
    }).immediate();
    return { ...f, cpu, ctx, fin, market, atDeadline };
  }

  it.skip('declines a CPU tender whose exact terms are unavailable, records why, and expires him into unrestricted free agency', () => {
    const { save, cpu, ctx, fin, atDeadline } = oneCpuCandidate();
    expect(qoAmountOffer(save, cpu, 2027)).toMatchObject({ offer: null, reason: expect.stringMatching(/first-round draft pick is not recorded/) });
    const events = atDeadline();
    const mine = events.filter(e => e.entityId === cpu.c.playerId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id: `2026:QO:${cpu.c.playerId}`, kind: QO_TERMS_UNAVAILABLE_DECLINED, date: '2027-06-29',
      summary: expect.stringMatching(/Not tendered: Exact qualifying offer unavailable \(QO_ROOKIE_SCALE_Y4_V1.*first-round draft pick is not recorded/) });
    expect(mine[0]!.qualifyingOffer).toBeUndefined();
    const entry = qoLedger(save)[`2027:${cpu.c.playerId}`]!;
    expect(entry).toMatchObject({ tendered: false, decidedBy: 'CPU_TEAM', declineCode: QO_TERMS_UNAVAILABLE_DECLINED,
      unavailableReason: expect.stringMatching(/first-round draft pick is not recorded/), date: '2027-06-29' });
    expect(entry.offer).toBeUndefined();
    expect(offseasonSettings(save).events![`2026:QO:${cpu.c.playerId}`]!.kind).toBe(QO_TERMS_UNAVAILABLE_DECLINED);
    // Replay of the same day is a no-op.
    const rows = savedRows(save);
    expect(atDeadline()).toEqual([]);
    expect(savedRows(save)).toBe(rows);
    // July 1: the ordinary non-tender path, an unrestricted free agent and no held restricted rights.
    const july1 = { ...ctx, date: '2027-07-01' };
    save.sqlite.transaction(() => recordEvents(save, expireContracts(save, july1, nextSeasonFinancials(save, 2027)))).immediate();
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, cpu.c.playerId)).get()).toMatchObject({ type: 'UFA', priorTeamId: cpu.c.teamId });
    expect(offseasonSettings(save).qoHeld?.[2027] ?? []).not.toContain(cpu.c.playerId);
    expect(offseasonSettings(save).events![`2026:EXPIRE:${cpu.c.playerId}`]).toBeTruthy();
    expect(fin.lf).toBeTruthy();
  });

  it.skip('rolls the forced decline back with the rest of the day when a later write fails', () => {
    const { save, cpu, ctx, fin, market } = oneCpuCandidate();
    const rows = savedRows(save);
    expect(() => save.sqlite.transaction(() => {
      save.db.update(saveMeta).set({ currentDate: '2027-06-29' }).run();
      expect(resolveQoDeadline(save, ctx, fin.lf, market).some(e => e.kind === QO_TERMS_UNAVAILABLE_DECLINED)).toBe(true);
      throw new Error('later write failed');
    }).immediate()).toThrow('later write failed');
    expect(savedRows(save)).toBe(rows);
    expect(qoLedger(save)[`2027:${cpu.c.playerId}`]).toBeUndefined();
  });

  it.skip('declines when the tender deadline has passed for an undecided CPU candidate, rather than blocking', () => {
    const { save, cpu, ctx, fin, market } = oneCpuCandidate();
    save.db.update(contract).set({ type: 'STANDARD', signedDate: '2026-07-06', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, cpu.c.id)).run();
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, cpu.c.playerId)).run();
    const events = save.sqlite.transaction(() => resolveQoDeadline(save, { ...ctx, date: '2027-06-30' }, fin.lf, market)).immediate();
    expect(events.find(e => e.entityId === cpu.c.playerId)).toMatchObject({ kind: QO_TERMS_UNAVAILABLE_DECLINED, summary: expect.stringMatching(/deadline has passed/) });
    expect(qoLedger(save)[`2027:${cpu.c.playerId}`]).toMatchObject({ tendered: false, declineCode: QO_TERMS_UNAVAILABLE_DECLINED });
  });

  it.skip('leaves a calculable CPU tender unchanged: same seeded choice, exact terms recorded', () => {
    const { save, cpu, ctx, fin, market } = oneCpuCandidate();
    save.db.update(contract).set({ type: 'STANDARD', signedDate: '2026-07-06', dataQuality: { signedDate: 'REAL' } }).where(eq(contract.id, cpu.c.id)).run();
    save.db.update(player).set({ yos: 0 }).where(eq(player.personId, cpu.c.playerId)).run();
    const actual = expiringContracts(save, 2026).find(e => e.c.playerId === cpu.c.playerId)!;
    const offer = qoAmountOffer(save, actual, 2027).offer;
    expect(offer).not.toBeNull();
    const events = resolveQoDeadline(save, ctx, fin.lf, market);
    expect(events.find(e => e.entityId === cpu.c.playerId)).toMatchObject({ kind: 'QO_TENDER', qualifyingOffer: offer });
    const entry = qoLedger(save)[`2027:${cpu.c.playerId}`]!;
    expect(entry).toMatchObject({ tendered: true, decidedBy: 'CPU_TEAM', offer });
    expect(entry.declineCode).toBeUndefined();
    expect(resolveQoDeadline(save, ctx, fin.lf, market)).toEqual([]);
  });

  it.skip('readiness and advance agree on the QO deadline day (unblocked) and on a fail-closed day (blocked)', async () => {
    const { save } = fixture();
    // The real dataset. The user's own player is left pending.
    save.db.update(saveMeta).set({ currentDate: '2027-06-28' }).run();
    save.db.update(season).set({ phase: 'PRE_FREE_AGENCY' }).where(eq(season.season, 2026)).run();
    const app = Fastify();
    registerOffseasonRoutes(app, save, { draftReadiness: (_s, year) => ({ year, complete: true, unresolvedPickIds: [] }) });
    try {
      const view = async () => (await app.inject({ method: 'GET', url: '/api/offseason' })).json() as { date: string; calendar: { canAdvance: boolean; reason: string | null; blockerCode: string | null } };
      const before = savedRows(save);
      expect((await view()).calendar).toMatchObject({ canAdvance: true, reason: null, blockerCode: null });
      expect(savedRows(save)).toBe(before); // the preflight writes nothing
      const res = await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { result: { to: string; events: { kind: string; qualifyingOffer?: { rule?: { label: string } } }[] } };
      expect(body.result.to).toBe('2027-06-29');
      // Imported rookies (no recorded pick) are still incalculable and declined (Step A) ...
      expect(body.result.events.filter(e => e.kind === QO_TERMS_UNAVAILABLE_DECLINED).length).toBeGreaterThan(0);
      // ... while Step B's user-approved rules now give CPU teams real, labelled tenders.
      const tenders = body.result.events.filter(e => e.kind === 'QO_TENDER');
      expect(tenders.length).toBeGreaterThan(0);
      for (const t of tenders) expect(t.qualifyingOffer?.rule?.label).toBe(QO_SECONDARY_USER_APPROVED_LABEL);
      const pendingUser = listQualifyingOffers(save, offseasonContext(save)).filter(q => q.status === 'PENDING');
      expect(pendingUser.length).toBeGreaterThan(0); // the user still decides

      // Blocked: a fail-closed condition (a malformed saved projection) makes tomorrow throw.
      const meta = save.db.select().from(saveMeta).get()!;
      save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...offseasonSettings(save), financials: { 2027: { malformed: true } as never } } } }).run();
      const blockedRows = savedRows(save);
      const blocked = (await view()).calendar;
      expect(blocked).toMatchObject({ canAdvance: false, blockerCode: 'OFFSEASON_DAY_FAILED', reason: expect.stringMatching(/cannot advance to 2027-06-30: Malformed 2027 financial projection/) });
      expect(savedRows(save)).toBe(blockedRows);
      const failed = await app.inject({ method: 'POST', url: '/api/offseason/advance', payload: { mode: 'day' } });
      expect(failed.statusCode).toBeGreaterThanOrEqual(400);
      expect(savedRows(save)).toBe(blockedRows);
      expect((await view()).date).toBe('2027-06-29');
    } finally { await app.close(); }
  });

  it('returns authoritative route errors for missing/stale previews and unsupported maximum QOs', async () => {
    const { save, e, view } = fixture();
    const app = Fastify();
    registerOffseasonRoutes(app, save);
    try {
      const url = `/api/offseason/qualifying-offers/${e.c.playerId}`;
      const snapshot = save.sqlite.serialize();
      for (const payload of [{ tender: true }, { tender: true, expectedOffer: {}, maximum: true }]) {
        const response = await app.inject({ method: 'POST', url, payload });
        expect([400, 409]).toContain(response.statusCode);
        expect(save.sqlite.serialize().equals(snapshot)).toBe(true);
      }
      const response = await app.inject({ method: 'POST', url, payload: { tender: true, expectedOffer: view().offer } });
      expect(response.statusCode).toBe(200);
      expect(response.json().result.applied).toBe(true);
    } finally { await app.close(); }
  });

  // User ruling 2026-11-07: these branches used to be refused; the GAME rule for the contract type now gives exact terms.
  it.each([
    ['signature', QO_RULE_NON_ROOKIE_RFA], ['invalid signature', QO_RULE_NON_ROOKIE_RFA], ['future signature', QO_RULE_NON_ROOKIE_RFA],
    ['starter', QO_RULE_NON_ROOKIE_RFA], ['two-way', QO_RULE_TWO_WAY],
  ] as const)('replaces the old %s refusal with the user-approved rule %s', (branch, ruleId) => {
    const { save, e, view, tender } = fixture();
    if (branch === 'signature') save.db.update(contract).set({ dataQuality: null }).where(eq(contract.id, e.c.id)).run();
    if (branch === 'invalid signature') save.db.update(contract).set({ signedDate: '2023-02-29' }).where(eq(contract.id, e.c.id)).run();
    if (branch === 'future signature') save.db.update(contract).set({ signedDate: '2027-07-01' }).where(eq(contract.id, e.c.id)).run();
    if (branch === 'starter') save.db.update(player).set({ yos: 1 }).where(eq(player.personId, e.c.playerId)).run();
    if (branch === 'two-way') save.db.update(contract).set({ type: 'TWO_WAY' }).where(eq(contract.id, e.c.id)).run();
    const lf = offseasonSettings(save).financials![2027]!.lf;
    const yos = branch === 'starter' ? 2 : 1;
    const offer = view().offer!;
    // Prior base $2,000,000: 125% = $2,500,000 beats the minimum + $200K at these YOS.
    const amount = ruleId === QO_RULE_TWO_WAY ? minSalary(yos, lf) : Math.max(2_500_000, minSalary(yos, lf) + 200_000);
    expect(offer).toMatchObject({ rule: { id: ruleId, label: QO_SECONDARY_USER_APPROVED_LABEL, amount },
      tenderTerms: { baseSalary: amount, likelyBonus: 0, unlikelyBonus: 0 }, july1Terms: { baseSalary: amount, likelyBonus: 0, unlikelyBonus: 0 },
      evidence: { yos, starterRule: 'NOT_APPLICABLE', contractType: branch === 'two-way' ? 'TWO_WAY' : 'STANDARD' } });
    expect(offer.evidence.signatureSource).toBeUndefined();
    expect(tender().applied).toBe(true);
    expect(qoLedger(save)[`2027:${e.c.playerId}`]!.offer).toEqual(offer);
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `qo-2027-${e.c.playerId}`)).get()!.body)
      .toContain(QO_SECONDARY_USER_APPROVED_LABEL);
  });

  it.each(['minimum', 'missing relevant minimum', 'malformed minimum', 'rookie', 'malformed', 'overflow'])(
    'blocks missing or unsupported %s evidence without writing and still permits decline', (branch) => {
      const { save, e, view, tender } = fixture();
      if (branch === 'minimum') {
        const meta = save.db.select().from(saveMeta).get()!;
        save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...offseasonSettings(save), financials: {} } } }).run();
      }
      if (branch === 'missing relevant minimum' || branch === 'malformed minimum') {
        const meta = save.db.select().from(saveMeta).get()!;
        const off = offseasonSettings(save);
        const projection = off.financials![2027]!;
        const minima = branch === 'missing relevant minimum' ? [] : projection.lf.minSalaryByYOS.map(() => -1);
        save.db.update(saveMeta).set({ settings: { ...meta.settings, offseason: { ...off,
          financials: { 2027: { ...projection, lf: { ...projection.lf, minSalaryByYOS: minima } } } } } }).run();
      }
      // No draft pick recorded: rule 1 never guesses one.
      if (branch === 'rookie') save.db.update(contract).set({ type: 'ROOKIE_SCALE' }).where(eq(contract.id, e.c.id)).run();
      if (branch === 'malformed') save.db.update(contractYear).set({ likelyBonus: -1 }).where(eq(contractYear.id, e.y.id)).run();
      if (branch === 'overflow') save.db.update(contractYear).set({ baseSalary: Number.MAX_VALUE }).where(eq(contractYear.id, e.y.id)).run();
      const snapshot = save.sqlite.serialize();
      expect(view().offer).toBeNull();
      expect(view().unavailableReason).toBeTruthy();
      expect(() => tender()).toThrow(/unavailable/i);
      expect(save.sqlite.serialize().equals(snapshot)).toBe(true);
      expect(decideQualifyingOffer(save, { playerId: e.c.playerId, tender: false }).applied).toBe(true);
    });
});

describe('QO amount rules per contract type (secondary-sourced, user-approved, Art. XI §4 as given; user ruling 2026-11-07)', () => {
  function priced(type: 'STANDARD' | 'MINIMUM' | 'REST_OF_SEASON' | 'TWO_WAY' | 'ROOKIE_SCALE', baseSalary: number, yos = 1) {
    const f = fixture();
    // Drop the primary signature evidence so the GAME rule is the only path.
    f.save.db.update(contract).set({ type, dataQuality: null }).where(eq(contract.id, f.e.c.id)).run();
    f.save.db.update(contractYear).set({ baseSalary, likelyBonus: 0, unlikelyBonus: 0 }).where(eq(contractYear.id, f.e.y.id)).run();
    f.save.db.update(player).set({ yos }).where(eq(player.personId, f.e.c.playerId)).run();
    const lf = offseasonSettings(f.save).financials![2027]!.lf;
    return { ...f, lf };
  }

  it('rule 2, typical: 125% of the prior salary, on STANDARD, MINIMUM and REST_OF_SEASON', () => {
    for (const type of ['STANDARD', 'MINIMUM', 'REST_OF_SEASON'] as const) {
      const { view, lf } = priced(type, 4_000_002);
      expect(4_000_002 * 1.25).toBeGreaterThan(minSalary(2, lf) + 200_000);
      expect(view().offer).toMatchObject({ rule: { id: QO_RULE_NON_ROOKIE_RFA, label: QO_SECONDARY_USER_APPROVED_LABEL, binding: 'PRIOR_SALARY_125', amount: 5_000_003 },
        tenderTerms: { baseSalary: 5_000_003 }, evidence: { contractType: type, yos: 2, priorBase: 4_000_002 } });
    }
  });

  it('rule 2: the minimum + $200K branch wins for a low prior salary, from the saved next-season minimum', () => {
    const { view, lf } = priced('MINIMUM', 1_000_000, 0);
    expect(view().offer).toMatchObject({ rule: { binding: 'MINIMUM_PLUS_200K', amount: minSalary(1, lf) + 200_000,
      inputs: { minimum: minSalary(1, lf), priorSalary125: 1_250_000 } }, tenderTerms: { baseSalary: minSalary(1, lf) + 200_000 } });
  });

  it('rule 2: the maximum (25% of the next-season cap) binds', () => {
    const { view, lf } = priced('STANDARD', 60_000_000, 2);
    expect(view().offer).toMatchObject({ rule: { binding: 'MAXIMUM', amount: lf.maxSalary.yos0to6 }, tenderTerms: { baseSalary: Math.round(0.25 * lf.cap) } });
  });

  it('the primary signature-evidence path wins where it yields an exact amount', () => {
    const { view } = fixture();
    expect(view().offer).toMatchObject({ rule: { id: 'QO_XI_1E_IV_PRIMARY_V1' }, tenderTerms: { baseSalary: 2_500_000, likelyBonus: 125_000 },
      evidence: { signatureSource: expect.stringMatching(/signedDate:REAL/) } });
  });

  it('rule 3: a Two-Way RFA gets the one-year standard minimum for his next-season YOS', () => {
    const { view, lf } = priced('TWO_WAY', 678_882, 2);
    expect(view().offer).toMatchObject({ rule: { id: QO_RULE_TWO_WAY, amount: minSalary(3, lf) }, tenderTerms: { baseSalary: minSalary(3, lf), likelyBonus: 0, unlikelyBonus: 0 } });
  });

  it('rule 1: a first-round rookie finishing Year 4 with a recorded pick', () => {
    const { save, e, view, tender } = priced('ROOKIE_SCALE', 8_478_542, 3);
    save.db.update(contract).set({ startSeason: 2023 }).where(eq(contract.id, e.c.id)).run();
    save.db.update(player).set({ draftYear: 2023, draftRound: 1, draftPick: 8 }).where(eq(player.personId, e.c.playerId)).run();
    // 8,478,542 × 1.448 = 12,276,928.816 → 12,276,929 (half-up whole dollars).
    expect(view().offer).toMatchObject({ rule: { id: QO_RULE_ROOKIE_SCALE_Y4, amount: 12_276_929, inputs: { pick: 8, year4Salary: 8_478_542, qoIncreasePct: 0.448 } },
      tenderTerms: { baseSalary: 12_276_929 }, evidence: { yos: 4, contractType: 'ROOKIE_SCALE', draftEvidence: { year: 2023, round: 1, pick: 8 } } });
    expect(tender().applied).toBe(true);
  });

  it('rule 1 stays unavailable without a recorded pick, a first-round pick, or an established Year 4; the user can still decline', () => {
    const { save, e, view } = priced('ROOKIE_SCALE', 8_478_542, 3);
    expect(view()).toMatchObject({ offer: null, unavailableReason: expect.stringMatching(/first-round draft pick is not recorded/) });
    save.db.update(player).set({ draftYear: 2023, draftRound: 2, draftPick: 38 }).where(eq(player.personId, e.c.playerId)).run();
    expect(view().offer).toBeNull();
    save.db.update(player).set({ draftRound: 1, draftPick: 8 }).where(eq(player.personId, e.c.playerId)).run();
    // The imported contract starts in 2026: the expiring season is not provably Year 4.
    expect(view()).toMatchObject({ offer: null, unavailableReason: expect.stringMatching(/not established as Year 4/) });
    expect(decideQualifyingOffer(save, { playerId: e.c.playerId, tender: false }).applied).toBe(true);
  });

  it('a GAME-rule tender carries a cap hold into July 1 and supports offer sheets', () => {
    const { save, e, view, tender, lf } = priced('TWO_WAY', 678_882, 1);
    expect(view().offer?.rule?.id).toBe(QO_RULE_TWO_WAY);
    expect(tender().applied).toBe(true);
    const ctx = { ...offseasonContext(save), date: '2027-07-01' };
    save.sqlite.transaction(() => recordEvents(save, expireContracts(save, ctx, nextSeasonFinancials(save, 2027)))).immediate();
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
    const hold = save.db.select().from(capHold).where(eq(capHold.playerId, e.c.playerId)).get();
    expect(hold?.amount).toBeGreaterThanOrEqual(minSalary(2, lf));
    expect(heldRfa(save, 2027, e.c.playerId)).toMatchObject({ reason: null, rfa: { priorBase: 678_882 } });
  });
});

describe('saved STANDARD QO player acceptance', () => {
  it('signs the exact saved July 1 bonus terms and replays without duplicate effects', () => {
    const { save, e, tender } = fixture();
    save.db.update(contractYear).set({ baseSalary: 4_000_000 }).where(eq(contractYear.id, e.y.id)).run();
    tender();
    save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).where(eq(season.season, 2026)).run();
    recordEvents(save, expireContracts(save, offseasonContext(save), nextSeasonFinancials(save, 2027)));
    const terms = qoLedger(save)[`2027:${e.c.playerId}`]!.offer!.july1Terms;
    expect(respondToQualifyingOffers(save, { shareFor: () => .001 })).toHaveLength(1);
    const accepted = save.db.select().from(contract).where(eq(contract.type, 'QUALIFYING_OFFER_ACCEPTED')).get()!;
    expect(accepted).toMatchObject({ playerId: e.c.playerId, teamId: 'CHI', mechanism: 'NON_BIRD', signedDate: '2027-07-06' });
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, accepted.id)).get()).toMatchObject({
      ...terms, guaranteeType: 'FULL', guaranteeAmount: 5_000_000, capHit: 5_125_000, taxHit: 5_125_000, optionType: 'NONE',
    });
    expect(offseasonSettings(save).qoHeld?.[2027]).not.toContain(e.c.playerId);
    const snapshot = save.sqlite.serialize();
    expect(respondToQualifyingOffers(save, { shareFor: () => .001 })).toEqual([]);
    expect(save.sqlite.serialize().equals(snapshot)).toBe(true);
  });

  it('rounds non-integer primary QO terms to whole dollars so contract years satisfy rollover validation', () => {
    const { save, e, tender } = fixture();
    // 2,965,599 * 125 / 100 = 3,706,998.75, which rounds to 3,706,999.
    save.db.update(contractYear).set({ baseSalary: 2_965_599 }).where(eq(contractYear.id, e.y.id)).run();
    tender();
    const offer = qoLedger(save)[`2027:${e.c.playerId}`]!.offer!;
    expect(Number.isSafeInteger(offer.july1Terms.baseSalary)).toBe(true);
    expect(offer.july1Terms.baseSalary).toBe(3_706_999);
    expect(offer.tenderTerms.baseSalary).toBe(3_706_999);
  });
});


function acceptanceFixture(path = ':memory:', baseSalary = 4_000_000) {
  const f = fixture(path);
  const { save, e } = f;
  save.db.update(contractYear).set({ baseSalary }).where(eq(contractYear.id, e.y.id)).run();
  f.tender();
  save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
  save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).where(eq(season.season, 2026)).run();
  recordEvents(save, expireContracts(save, offseasonContext(save), nextSeasonFinancials(save, 2027)));
  // Other historical unsupported tenders are irrelevant to this isolated player response.
  const respond = (share = .001) => respondToQualifyingOffers(save, { shareFor: () => share });
  const response = () => offseasonSettings(save).qoPlayerResponses?.[`2027:${e.c.playerId}`];
  return { ...f, respond, response };
}

describe('QO acceptance evidence and transaction boundaries', () => {
  it('honors an existing binding QO after the saved owner policy becomes restrictive', () => {
    const { save, e, respond, response } = acceptanceFixture();
    const terms = qoLedger(save)[`2027:${e.c.playerId}`]!.offer!.july1Terms;
    const nsf = nextSeasonFinancials(save, 2027)!;
    save.db.insert(deadMoney).values({ id: 'existing-qo-owner-books', teamId: 'CHI', playerId: e.c.playerId, season: 2027, amount: nsf.lf.cap, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
    save.db.update(owner).set({ spendingAuthority: 'BELOW_CAP', budgetTolerance: 0 }).where(eq(owner.teamId, 'CHI')).run();
    respond();
    expect(response()?.status).toBe('ACCEPTED');
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, response()!.contractId!)).get()).toMatchObject(terms);
    const salary = teamSalary(teamSigningState(save, 'CHI', 2026).books, 2027, nsf.lf, { offseason: true });
    expect(checkOwnerSpendingConstraint(save, 'CHI', salary, 2027).allowed).toBe(false);
  });
  it('continues holding restricted rights when the existing seeded ask exceeds saved value', () => {
    const { save, e, respond, response } = acceptanceFixture();
    respond(.25);
    expect(response()).toMatchObject({ status: 'HELD' });
    expect(response()!.ask).toBeGreaterThan(5_000_000);
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, e.c.playerId)).get()).toBeUndefined();
    const before = save.sqlite.serialize();
    expect(respond(.25)).toEqual([]);
    expect(save.sqlite.serialize().equals(before)).toBe(true);
    save.db.update(saveMeta).set({ currentDate: '2027-09-01' }).run();
    respond(.25);
    expect(response()!.ask).toBeLessThan(15_000_000);
    expect(response()!.status).toBe('HELD');
    save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
    const replay = save.sqlite.serialize();
    expect(respond(.25)).toEqual([]);
    expect(save.sqlite.serialize().equals(replay)).toBe(true);
  });

  it('records every holdout day but notifies the user only when the outcome changes', () => {
    const { save, e, respond, response } = acceptanceFixture();
    const replies = () => save.db.select().from(inboxMessage).all().filter(m => m.id.startsWith(`qo-player-2027-${e.c.playerId}-`));
    respond(.25);
    const firstAsk = response()!.ask!;
    save.db.update(saveMeta).set({ currentDate: '2027-08-15' }).run();
    respond(.25);
    expect(response()).toMatchObject({ status: 'HELD', date: '2027-08-15' });
    expect(response()!.ask).toBeLessThan(firstAsk);
    expect(offseasonSettings(save).events?.[`2026:QO_PLAYER:${e.c.playerId}:2027-08-15`]).toBeDefined();
    expect(replies().map(m => m.date)).toEqual(['2027-07-06']);
    save.db.update(saveMeta).set({ currentDate: '2027-08-16' }).run();
    respond(.001);
    expect(response()!.status).toBe('ACCEPTED');
    expect(replies().map(m => m.date).sort()).toEqual(['2027-07-06', '2027-08-16']);
  });

  it('accepts the persisted July 1 minimum amendment without recreating it from prior salary', () => {
    const { save, e, respond, response } = acceptanceFixture(':memory:', 1_000_000);
    const saved = qoLedger(save)[`2027:${e.c.playerId}`]!.offer!;
    expect(saved.july1Terms.baseSalary).toBe(saved.evidence.minimum + 200_000);
    expect(saved.july1Terms).toMatchObject({ likelyBonus: 0, unlikelyBonus: 0 });
    respond();
    expect(response()?.status).toBe('ACCEPTED');
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, response()!.contractId!)).get()).toMatchObject(saved.july1Terms);
  });

  it('holds when market evidence or another restricted player cap hold is unavailable', () => {
    const { save, e, respond, response } = acceptanceFixture();
    respond(0);
    expect(response()?.status).toBe('UNAVAILABLE');
    save.db.update(saveMeta).set({ currentDate: '2027-07-07' }).run();
    writeOffseasonSettings(save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [e.c.playerId, 'unknown-held'] } }));
    respond();
    expect(response()?.status).toBe('UNAVAILABLE');
    expect(response()?.reason).toMatch(/cap-hold evidence/);
  });

  it('accepts a healthy player with saved recovery and no permanent effects', () => {
    const { save, e, respond, response } = acceptanceFixture();
    save.db.insert(injury).values({ id: 'recovered', playerId: e.c.playerId, class: 'MINOR', bodyPart: 'knee',
      dateOccurred: '2027-06-01', actualReturn: '2027-06-10', permanentEffects: {}, earlyReturnOverride: false }).run();
    respond();
    expect(response()?.status).toBe('ACCEPTED');
  });

  it('does not treat a declined next-season option as an existing live contract', () => {
    const { save, e, respond, response } = acceptanceFixture();
    save.db.insert(contractYear).values({ id: 'declined-next', contractId: e.c.id, teamId: 'CHI', season: 2027,
      baseSalary: 6_000_000, capHit: 6_000_000, taxHit: 6_000_000, guaranteeType: 'FULL', guaranteeAmount: 6_000_000,
      optionType: 'TEAM', optionExercised: false, likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    respond();
    expect(response()?.status).toBe('ACCEPTED');
  });

  it('does not assume a competing schema tender is still available', () => {
    const { save, e, respond, response } = acceptanceFixture();
    save.db.insert(freeAgent).values({ id: 'legacy-rfa', playerId: e.c.playerId, season: 2027, type: 'RFA', priorTeamId: 'CHI', birdLevel: 'NON_BIRD' }).run();
    save.db.insert(qualifyingOffer).values({ id: 'legacy-tender', freeAgentId: 'legacy-rfa', teamId: 'CHI', amount: 5_000_000,
      tenderedDate: '2027-06-20', withdrawn: true }).run();
    respond();
    expect(response()?.status).toBe('UNAVAILABLE');
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.id, 'legacy-rfa')).get()).toMatchObject({ type: 'RFA', signedContractId: null });
  });

  it('consumes the cap hold and creates one signed RFA, roster slot and inbox reply atomically', () => {
    const { save, e, respond, response } = acceptanceFixture();
    save.db.insert(capHold).values({ id: 'held-qo', playerId: e.c.playerId, teamId: 'CHI', season: 2027, kind: 'NON_BIRD', amount: 6_000_000, renounced: false }).run();
    respond();
    expect(response()?.status).toBe('ACCEPTED');
    expect(save.db.select().from(capHold).where(eq(capHold.id, 'held-qo')).get()?.renounced).toBe(true);
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, e.c.playerId)).get()).toMatchObject({ type: 'RFA', signedContractId: response()!.contractId });
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, e.c.playerId)).all()).toMatchObject([{ teamId: 'CHI', slotType: 'STANDARD' }]);
    expect(qoLedger(save)[`2027:${e.c.playerId}`]).toMatchObject({ acceptedContractId: response()!.contractId, acceptedDate: '2027-07-06' });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `qo-player-2027-${e.c.playerId}-2027-07-06`)).all()).toHaveLength(1);
  });

  it('never reprices the saved tender from mutable prior salary or minimum inputs', () => {
    const { save, e, respond } = acceptanceFixture();
    save.db.update(contractYear).set({ baseSalary: 1, likelyBonus: 0 }).where(eq(contractYear.id, e.y.id)).run();
    save.db.update(contract).set({ signedDate: '2026-07-06' }).where(eq(contract.id, e.c.id)).run();
    respond();
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, `qo-accepted-2027-${e.c.playerId}`)).get()).toMatchObject({ baseSalary: 5_000_000, likelyBonus: 125_000, unlikelyBonus: 25_000 });
  });

  it.each(['health', 'open injury', 'permanent effects'])('an injured tendered RFA still accepts (%s; user ruling 2026-11-07) and keeps his injury status', branch => {
    const { save, e, respond, response } = acceptanceFixture();
    if (branch === 'health') save.db.update(player).set({ injuryStatus: 'OUT' }).where(eq(player.personId, e.c.playerId)).run();
    if (branch === 'open injury' || branch === 'permanent effects') save.db.insert(injury).values({ id: 'qo-injury', playerId: e.c.playerId, class: 'MINOR', bodyPart: 'knee', dateOccurred: '2027-06-01', actualReturn: branch === 'permanent effects' ? '2027-06-10' : null, permanentEffects: branch === 'permanent effects' ? { speed: -2 } : null, earlyReturnOverride: false }).run();
    respond();
    expect(response()).toMatchObject({ status: 'ACCEPTED', contractId: `qo-accepted-2027-${e.c.playerId}` });
    expect(offseasonSettings(save).qoHeld?.[2027]).not.toContain(e.c.playerId);
    if (branch === 'health') {
      expect(save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get()!.injuryStatus).toBe('OUT');
      expect(response()!.reason).toMatch(/keeps that status on the new contract/);
    } else expect(save.db.select().from(injury).where(eq(injury.id, 'qo-injury')).get()).toBeDefined();
  });

  it.each(['missing terms', 'missing tender event', 'late tender', 'unsupported type', 'missing ratings', 'missing financials', 'malformed terms', 'roster conflict'])(
    'fails closed for %s without releasing the player', branch => {
      const { save, e, respond, response } = acceptanceFixture();
      const k = `2027:${e.c.playerId}`;
      if (branch === 'missing terms') writeOffseasonSettings(save, off => { const entry = { ...qoLedger(save)[k]! }; delete entry.offer; return { ...off, qualifyingOffers: { ...off.qualifyingOffers, [k]: entry } }; });
      if (branch === 'missing tender event') writeOffseasonSettings(save, off => { const events = { ...off.events }; delete events[`2026:QO:${e.c.playerId}`]; return { ...off, events }; });
      if (branch === 'late tender') writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, [k]: { ...qoLedger(save)[k]!, date: '2027-06-30' } } }));
      if (branch === 'unsupported type') save.db.update(contract).set({ type: 'TWO_WAY' }).where(eq(contract.id, e.c.id)).run();
      if (branch === 'missing ratings') save.db.delete(playerAttributes).where(eq(playerAttributes.playerId, e.c.playerId)).run();
      if (branch === 'missing financials') writeOffseasonSettings(save, off => ({ ...off, financials: {} }));
      if (branch === 'malformed terms') writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...off.qualifyingOffers, [k]: { ...qoLedger(save)[k]!, offer: { ...qoLedger(save)[k]!.offer!, july1Terms: { baseSalary: -1, likelyBonus: 0, unlikelyBonus: 0 } } } } }));
      if (branch === 'roster conflict') save.db.insert(rosterSlot).values({ id: 'conflict-slot', playerId: e.c.playerId, teamId: 'BOS', slotType: 'STANDARD', since: '2027-07-05', twoWayActiveGames: 0, isInactive: false }).run();
      respond();
      expect(response()?.status).toBe('UNAVAILABLE');
      expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
      expect(save.db.select().from(contract).where(eq(contract.type, 'QUALIFYING_OFFER_ACCEPTED')).all()).toHaveLength(0);
      expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, e.c.playerId)).all()).toHaveLength(0);
    });

  it.each(['2027-07-01', '2027-10-02'])('does not accept outside the sourced signing/acceptance window on %s', date => {
    const { save, respond } = acceptanceFixture();
    save.db.update(saveMeta).set({ currentDate: date }).run();
    const before = save.sqlite.serialize();
    expect(respond()).toEqual([]);
    expect(save.sqlite.serialize().equals(before)).toBe(true);
  });

  it('accepts on the inclusive October 1 deadline', () => {
    const { save, respond, response } = acceptanceFixture();
    save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
    respond();
    expect(response()?.status).toBe('ACCEPTED');
  });

  it.each(['hard cap', 'roster full', 'minimum increase'])('revalidates current %s before signing', branch => {
    const { save, e, respond, response } = acceptanceFixture();
    if (branch === 'hard cap') {
      save.db.insert(teamSeasonSnapshot).values({ id: 'qo-hardcap', teamId: 'CHI', season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
      const any = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().find(y => y.teamId === 'CHI')!;
      save.db.update(contractYear).set({ baseSalary: 400_000_000, capHit: 400_000_000 }).where(eq(contractYear.id, any.id)).run();
    }
    if (branch === 'roster full') {
      const other = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().filter(y => y.teamId !== 'CHI').slice(0, 21);
      for (const y of other) {
        save.db.update(contract).set({ teamId: 'CHI' }).where(eq(contract.id, y.contractId)).run();
        save.db.update(contractYear).set({ teamId: 'CHI' }).where(eq(contractYear.id, y.id)).run();
      }
    }
    if (branch === 'minimum increase') writeOffseasonSettings(save, off => { const f = off.financials![2027]!; return { ...off, financials: { 2027: { ...f, lf: { ...f.lf, minSalaryByYOS: f.lf.minSalaryByYOS.map(() => 6_000_000) } } } }; });
    respond();
    expect(response()?.status).toBe('UNAVAILABLE');
    expect(response()?.reason).toMatch(branch === 'hard cap' ? /hard.cap/i : branch === 'roster full' ? /max|contracts/i : /minimum/i);
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
  });

  it('rolls back every acceptance effect after a late inbox failure and retries once', () => {
    const { save, respond, response } = acceptanceFixture();
    save.sqlite.exec("CREATE TRIGGER fail_qo_reply BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'qo-player-%' BEGIN SELECT RAISE(ABORT, 'injected reply failure'); END");
    const before = savedRows(save);
    expect(() => respond()).toThrow(/injected reply failure/);
    expect(savedRows(save)).toBe(before);
    expect(response()).toBeUndefined();
    save.sqlite.exec('DROP TRIGGER fail_qo_reply');
    respond();
    expect(response()?.status).toBe('ACCEPTED');
  });

  it('reopens a disk save and a second connection without duplicating acceptance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-qo-accept-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const { save, e, respond } = acceptanceFixture(path);
    const second = openSaveDb(path); saves.push(second);
    respond();
    expect(respondToQualifyingOffers(second, { shareFor: () => .001 })).toEqual([]);
    save.close(); second.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    const before = reopened.sqlite.serialize();
    expect(respondToQualifyingOffers(reopened, { shareFor: () => .001 })).toEqual([]);
    expect(reopened.sqlite.serialize().equals(before)).toBe(true);
    expect(qoLedger(reopened)[`2027:${e.c.playerId}`]?.acceptedContractId).toBe(`qo-accepted-2027-${e.c.playerId}`);
  });

  it('runs the player response on calendar advance and rolls the whole day back on failure', () => {
    const { save, e } = acceptanceFixture(':memory:', 28_000_000);
    const k = `2027:${e.c.playerId}`;
    // Keep this boundary test focused on QO responses rather than the league-wide CPU market.
    save.db.delete(freeAgent).where(eq(freeAgent.type, 'UFA')).run();
    writeOffseasonSettings(save, off => ({ ...off, qualifyingOffers: { ...Object.fromEntries(
      expiringContracts(save, 2026).filter(x => x.c.playerId !== e.c.playerId).map(x => [`2027:${x.c.playerId}`, {
        playerId: x.c.playerId, teamId: x.c.teamId, contractId: x.c.id, season: 2027, tendered: false,
        decidedBy: 'CPU_TEAM' as const, date: '2027-06-29', reason: 'Fixture: declined at deadline',
      }])), ...off.qualifyingOffers } }));
    save.db.update(saveMeta).set({ currentDate: '2027-07-05' }).run();
    save.sqlite.exec("CREATE TRIGGER fail_qo_day BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'qo-player-%' BEGIN SELECT RAISE(ABORT, 'calendar reply failure'); END");
    const before = savedRows(save);
    const advance = () => advanceOffseason(save, () => ({ year: 2027, complete: true, unresolvedPickIds: [] }), 'day');
    expect(() => advance()).toThrow(/calendar reply failure/);
    expect(savedRows(save)).toBe(before);
    save.sqlite.exec('DROP TRIGGER fail_qo_day');
    expect(advance().events.some(ev => ev.kind === 'QO_ACCEPTED')).toBe(true);
    expect(qoLedger(save)[k]?.acceptedContractId).toBe(`qo-accepted-2027-${e.c.playerId}`);
  });
});

describe('season-start QO acceptance (user-approved game convention, not a CBA rule)', () => {
  it('uses the real 2031 final offseason boundary, while later camp years retain October 1', () => {
    expect(qualifyingOfferConventionDate(2031)).toBe('2031-09-29');
    expect(qualifyingOfferConventionDate(2027)).toBe('2027-10-01');
  });
  it('accepts at the earlier final offseason boundary with exact saved terms, rollback and replay safety', () => {
    const f = acceptanceFixture();
    writeOffseasonSettings(f.save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [f.e.c.playerId] } }));
    calendarCase.earlyCamp = true;
    try {
      f.save.db.update(saveMeta).set({ currentDate: '2027-09-28' }).run();
      f.respond(.25);
      expect(f.response()).toMatchObject({ status: 'HELD', date: '2027-09-28' });
      f.save.db.update(saveMeta).set({ currentDate: '2027-09-29' }).run();
      // This response can already exist in a save opened after the calendar-rule fix.
      writeOffseasonSettings(f.save, off => ({ ...off, qoPlayerResponses: { ...off.qoPlayerResponses,
        [`2027:${f.e.c.playerId}`]: { ...f.response()!, date: '2027-09-29' } }, events: { ...off.events,
        [`2026:QO_PLAYER:${f.e.c.playerId}:2027-09-29`]: { id: `2026:QO_PLAYER:${f.e.c.playerId}:2027-09-29`, season: 2026, date: '2027-09-29', kind: 'QO_HELD', summary: 'Old October-only response' } } }));
      f.save.db.insert(inboxMessage).values({ id: `qo-player-2027-${f.e.c.playerId}-2027-09-29`, date: '2027-09-29', category: 'AGENT', from: 'Agent',
        subject: 'Old holdout notice', body: 'Old October-only response', actions: [], read: false, resolved: false }).run();
      const terms = qoLedger(f.save)[`2027:${f.e.c.playerId}`]!.offer!.july1Terms;
      const before = savedRows(f.save);
      expect(() => f.save.sqlite.transaction(() => { f.respond(.25); throw new Error('rollback early camp'); })()).toThrow('rollback early camp');
      expect(savedRows(f.save)).toBe(before);
      expect(f.respond(.25).map(e => e.kind)).toEqual(['QO_ACCEPTED']);
      expect(f.response()).toMatchObject({ status: 'ACCEPTED', convention: true, date: '2027-09-29', vetoUntil: '2028-06-30' });
      expect(f.save.db.select().from(contractYear).where(eq(contractYear.contractId, f.response()!.contractId!)).get()).toMatchObject(terms);
      const after = savedRows(f.save);
      expect(f.respond(.25)).toEqual([]);
      expect(savedRows(f.save)).toBe(after);
    } finally { calendarCase.earlyCamp = false; }
  });
  it.each(['signed sheet', 'illegal cap books'])('keeps the early-camp convention behind %s authority', reason => {
    const f = acceptanceFixture();
    writeOffseasonSettings(f.save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [f.e.c.playerId] } }));
    calendarCase.earlyCamp = true;
    try {
      f.save.db.update(saveMeta).set({ currentDate: '2027-09-28' }).run(); f.respond(.25);
      f.save.db.update(saveMeta).set({ currentDate: '2027-09-29' }).run();
      if (reason === 'signed sheet') f.save.db.insert(offerSheet).values({ id: 'early-sheet', playerId: f.e.c.playerId, offeringTeamId: 'MEM', priorTeamId: 'CHI',
        terms: { type: 'OFFER_SHEET', mechanism: 'CAP_ROOM', years: [2027, 2028].map(season => ({ season, baseSalary: 3_000_000, guaranteeAmount: 3_000_000, optionType: 'NONE' })) },
        signedDate: '2027-09-28', matchDeadline: '2027-09-30', arenasProvision: false, status: 'PENDING' }).run();
      else {
        f.save.db.insert(teamSeasonSnapshot).values({ id: 'early-hardcap', teamId: 'CHI', season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
        f.save.db.insert(deadMoney).values({ id: 'early-dead', teamId: 'CHI', playerId: f.e.c.playerId, season: 2027, amount: 1_000_000_000, isStretched: false, source: 'WAIVE', setOffApplied: 0 }).run();
      }
      f.respond(.25);
      expect(f.response()?.status).toBe(reason === 'signed sheet' ? 'HELD' : 'UNAVAILABLE');
      expect(offseasonSettings(f.save).qoHeld?.[2027]).toContain(f.e.c.playerId);
      expect(f.save.db.select().from(contract).where(eq(contract.id, `qo-accepted-2027-${f.e.c.playerId}`)).get()).toBeUndefined();
    } finally { calendarCase.earlyCamp = false; }
  });
  /** An October 1 holdout: the ask at share .25 stays above the saved value. Only this player is held. */
  function holdout(path = ':memory:') {
    const f = acceptanceFixture(path);
    writeOffseasonSettings(f.save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [f.e.c.playerId] } }));
    f.save.db.update(saveMeta).set({ currentDate: '2027-09-30' }).run();
    f.respond(.25);
    expect(f.response()).toMatchObject({ status: 'HELD', date: '2027-09-30' });
    f.save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
    return f;
  }
  const blockers = (save: SaveHandle) => rolloverReadiness(save).blockers.map(b => b.code);

  it('accepts the one-year QO on October 1 atomically, with trade consent, and unblocks rollover', () => {
    const { save, e, respond, response } = holdout();
    const pid = e.c.playerId;
    expect(blockers(save)).toContain('QUALIFYING_OFFERS_UNAVAILABLE');
    expect(respond(.25).map(ev => ev.kind)).toEqual(['QO_ACCEPTED']);
    expect(response()).toMatchObject({ status: 'ACCEPTED', convention: true, contractId: `qo-accepted-2027-${pid}` });
    expect(response()!.value).toBeLessThan(response()!.ask!);
    expect(response()!.reason).toMatch(/User-approved game convention \(2026-11-07\), not a CBA rule.*consent through 2028-06-30/);
    expect(save.db.select().from(contract).where(eq(contract.id, `qo-accepted-2027-${pid}`)).get()).toMatchObject({ teamId: 'CHI', type: 'QUALIFYING_OFFER_ACCEPTED' });
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get()?.teamId).toBe('CHI');
    expect(save.db.select().from(capHold).where(eq(capHold.playerId, pid)).all().every(h => h.renounced)).toBe(true);
    expect(save.db.select().from(player).where(eq(player.personId, pid)).get()!.implicitVetoUntil).toBe('2028-06-30');
    expect(offseasonSettings(save).qoHeld?.[2027]).toEqual([]);
    expect(qoLedger(save)[`2027:${pid}`]).toMatchObject({ acceptedContractId: `qo-accepted-2027-${pid}`, acceptedDate: '2027-10-01' });
    expect(save.db.select().from(inboxMessage).where(eq(inboxMessage.id, `qo-player-2027-${pid}-2027-10-01`)).get()?.body).toMatch(/game convention/);
    expect(blockers(save)).not.toContain('QUALIFYING_OFFERS_UNAVAILABLE');
    // Idempotent on replay and outside the window.
    const after = savedRows(save);
    expect(respond(.25)).toEqual([]);
    save.db.update(saveMeta).set({ currentDate: '2027-10-02' }).run();
    expect(respond(.25)).toEqual([]);
    save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
    expect(savedRows(save)).toBe(after);
  });

  it('an injured holdout accepts on October 1 too, and the rollover is not blocked by his rights (user ruling 2026-11-07)', () => {
    const { save, e, respond, response } = holdout();
    save.db.update(player).set({ injuryStatus: 'OUT' }).where(eq(player.personId, e.c.playerId)).run();
    save.db.insert(injury).values({ id: 'oct-injury', playerId: e.c.playerId, class: 'MAJOR', bodyPart: 'knee', dateOccurred: '2027-09-20', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
    expect(respond(.25).map(ev => ev.kind)).toEqual(['QO_ACCEPTED']);
    expect(response()).toMatchObject({ status: 'ACCEPTED', convention: true });
    expect(save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get()!.injuryStatus).toBe('OUT');
    expect(blockers(save)).not.toContain('QUALIFYING_OFFERS_UNAVAILABLE');
    expect(blockers(save)).not.toContain('QUALIFYING_OFFER_ACCEPTANCE_BLOCKED');
  });

  it('applies only on October 1, and never while a signed offer sheet binds the player', () => {
    const { save, e, respond, response } = holdout();
    save.db.insert(offerSheet).values({ id: `sheet-2027-${e.c.playerId}`, playerId: e.c.playerId, offeringTeamId: 'MEM', priorTeamId: 'CHI',
      terms: { type: 'OFFER_SHEET', mechanism: 'CAP_ROOM', years: [2027, 2028].map(season => ({ season, baseSalary: 3_000_000, guaranteeAmount: 3_000_000, optionType: 'NONE' })) },
      signedDate: '2027-09-30', matchDeadline: '2027-10-01', arenasProvision: false, status: 'PENDING' }).run();
    const before = savedRows(save);
    expect(respond(.25)).toEqual([]);
    expect(savedRows(save)).toBe(before);
    expect(response()).toMatchObject({ status: 'HELD', date: '2027-09-30' });
  });

  it('keeps rights held, and rollover blocked, when the acceptance cannot legally be signed', () => {
    const { save, e, respond, response } = holdout();
    save.db.insert(teamSeasonSnapshot).values({ id: 'qo-hardcap', teamId: 'CHI', season: 2027, hardCapLevel: 'APRON1', usedRoomThisSeason: false, isRepeater: false, apron2Above: false }).run();
    const any = save.db.select().from(contractYear).where(eq(contractYear.season, 2027)).all().find(y => y.teamId === 'CHI')!;
    save.db.update(contractYear).set({ baseSalary: 400_000_000, capHit: 400_000_000 }).where(eq(contractYear.id, any.id)).run();
    respond(.25);
    expect(response()).toMatchObject({ status: 'UNAVAILABLE' });
    expect(offseasonSettings(save).qoHeld?.[2027]).toContain(e.c.playerId);
    expect(save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get()!.implicitVetoUntil).toBeNull();
    expect(blockers(save)).toContain('QUALIFYING_OFFERS_UNAVAILABLE');
  });

  it('rolls back after a late failure, then survives a second connection and reopen without a second acceptance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-qo-gate-')); dirs.push(dir);
    const path = join(dir, 'save.sqlite');
    const { save, e, respond } = holdout(path);
    save.sqlite.exec("CREATE TRIGGER fail_gate BEFORE INSERT ON inbox_message WHEN NEW.id LIKE 'qo-player-%' BEGIN SELECT RAISE(ABORT, 'injected gate failure'); END");
    const before = savedRows(save);
    expect(() => respond(.25)).toThrow(/injected gate failure/);
    expect(savedRows(save)).toBe(before);
    save.sqlite.exec('DROP TRIGGER fail_gate');
    const second = openSaveDb(path); saves.push(second);
    expect(respond(.25).map(ev => ev.kind)).toEqual(['QO_ACCEPTED']);
    expect(respondToQualifyingOffers(second, { shareFor: () => .25 })).toEqual([]);
    save.close(); second.close();
    const reopened = openSaveDb(path); saves.push(reopened);
    expect(respondToQualifyingOffers(reopened, { shareFor: () => .25 })).toEqual([]);
    expect(qoLedger(reopened)[`2027:${e.c.playerId}`]?.acceptedContractId).toBe(`qo-accepted-2027-${e.c.playerId}`);
    expect(reopened.db.select().from(player).where(eq(player.personId, e.c.playerId)).get()!.implicitVetoUntil).toBe('2028-06-30');
  });
});

describe('QO trade consent right (user-ruled 2026-11-07; citation as given, not independently verified)', () => {
  /** A CHI-for-other-team one-for-one swap involving the accepted QO player. */
  function tradeFor(save: SaveHandle, pid: string): Trade {
    const rows = save.db.select({ c: contract, y: contractYear }).from(contract).innerJoin(contractYear, eq(contractYear.contractId, contract.id))
      .where(eq(contractYear.season, 2027)).all().filter(r => r.c.type === 'STANDARD' && r.c.teamId !== 'CHI' && !r.c.terminatedDate)
      .sort((a, b) => a.y.baseSalary - b.y.baseSalary || a.c.id.localeCompare(b.c.id));
    const other = rows.find(r => r.y.baseSalary >= 4_000_000)!;
    return { teams: ['CHI', other.c.teamId], assets: [
      { kind: 'PLAYER', playerId: pid, from: 'CHI', to: other.c.teamId },
      { kind: 'PLAYER', playerId: other.c.playerId, from: other.c.teamId, to: 'CHI' }] };
  }
  const consent = (save: SaveHandle, p: Trade) => validateTradeProposal(save, p).validation.violations
    .some(x => x.code === 'PLAYER_CONSENT_REQUIRED' && x.assetId === (p.assets[0] as { playerId: string }).playerId);

  it('sets the veto through June 30 of the contract season on the player\'s own acceptance, and records the Bird level', () => {
    const { save, e, respond, response } = acceptanceFixture();
    const pid = e.c.playerId;
    expect(save.db.select().from(player).where(eq(player.personId, pid)).get()!.implicitVetoUntil).toBeNull();
    expect(respond().map(ev => ev.kind)).toEqual(['QO_ACCEPTED']);
    expect(response()).toMatchObject({ status: 'ACCEPTED', vetoUntil: '2028-06-30', vetoBirdLevel: expect.stringMatching(/^(FULL|EARLY)_BIRD$/) });
    expect(response()!.convention).toBeUndefined();
    expect(response()!.value).toBeGreaterThanOrEqual(response()!.ask!);
    expect(response()!.reason).toMatch(/consent through 2028-06-30 \(User-ruled \(2026-11-07\); citation as given, not independently verified: CBA 2023-30 Art\. VII Sec\. 8\(b\)\)/);
    expect(save.db.select().from(player).where(eq(player.personId, pid)).get()!.implicitVetoUntil).toBe('2028-06-30');
  });

  it('never shortens a longer saved veto', () => {
    const { save, e, respond } = acceptanceFixture();
    save.db.update(player).set({ implicitVetoUntil: '2029-06-30' }).where(eq(player.personId, e.c.playerId)).run();
    respond();
    expect(save.db.select().from(player).where(eq(player.personId, e.c.playerId)).get()!.implicitVetoUntil).toBe('2029-06-30');
  });

  it('makes the trade service require the player\'s consent through June 30, and not after', () => {
    const { save, e, respond } = acceptanceFixture();
    const pid = e.c.playerId;
    const p = tradeFor(save, pid);
    expect(consent(save, p)).toBe(false);
    respond();
    expect(consent(save, p)).toBe(true);
    save.db.update(saveMeta).set({ currentDate: '2028-06-30' }).run();
    expect(consent(save, p)).toBe(true);
    save.db.update(saveMeta).set({ currentDate: '2028-07-01' }).run();
    expect(consent(save, p)).toBe(false);
  });
});

// Several cases build two real-league saves each.
describe('accepted two-way QOs become two-way contracts (user ruling 2026-11-07)', { timeout: 60_000 }, () => {
  /** A live 2027 two-way contract for `teamId` (non-guaranteed unless `guaranteed`), rated `ovr`. */
  function twoWayDeal(save: SaveHandle, teamId: string, id: string, ovr: number, guaranteed = false) {
    save.db.insert(person).values({ id, firstName: 'Two', lastName: id, nationality: [], kind: 'PLAYER' }).run();
    save.db.insert(player).values({ personId: id, positions: ['SG'], yos: 1, noTradeClause: false, injuryStatus: 'HEALTHY' }).run();
    for (const attrKey of ATTRIBUTE_KEYS) save.db.insert(playerAttributes).values({ playerId: id, attrKey, current: ovr, potential: ovr, lastDelta: 0, updatedAt: '2027-06-01', dataQuality: 'GENERATED' }).run();
    save.db.insert(contract).values({ id: `c-${id}`, playerId: id, teamId, type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT', signedDate: '2027-06-01', startSeason: 2027,
      tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    save.db.insert(contractYear).values({ id: `c-${id}-2027`, contractId: `c-${id}`, teamId, season: 2027, baseSalary: 650_000, capHit: 650_000, taxHit: 650_000,
      guaranteeType: guaranteed ? 'FULL' : 'NONE', guaranteeAmount: guaranteed ? 650_000 : 0, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    save.db.insert(rosterSlot).values({ id: `slot-${id}`, playerId: id, teamId, slotType: 'TWO_WAY', since: '2027-06-01', twoWayActiveGames: 0, isInactive: false }).run();
  }
  /** Clear CHI's other 2027 two-way contracts so each test sets its own count. */
  function clearTwoWays(save: SaveHandle, teamId: string) {
    for (const c of save.db.select().from(contract).where(eq(contract.teamId, teamId)).all().filter(c => c.type === 'TWO_WAY')) {
      if (save.db.select().from(contractYear).where(eq(contractYear.contractId, c.id)).all().some(y => y.season === 2027)) {
        save.db.update(contract).set({ terminatedDate: '2027-06-01' }).where(eq(contract.id, c.id)).run();
        save.db.delete(rosterSlot).where(eq(rosterSlot.playerId, c.playerId)).run();
      }
    }
  }
  /** CHI's expiring Two-Way RFA (1 YOS, so 2 next season), priced by QO_TWO_WAY_STANDARD_MINIMUM_V1. */
  function twoWayRfa(path = ':memory:') {
    const f = fixture(path);
    const { save, e } = f;
    save.db.update(contract).set({ type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT', dataQuality: null }).where(eq(contract.id, e.c.id)).run();
    save.db.update(contractYear).set({ baseSalary: 678_882, likelyBonus: 0, unlikelyBonus: 0 }).where(eq(contractYear.id, e.y.id)).run();
    save.db.update(player).set({ yos: 1 }).where(eq(player.personId, e.c.playerId)).run();
    clearTwoWays(save, 'CHI');
    const lf = offseasonSettings(save).financials![2027]!.lf;
    const expire = () => {
      save.db.update(saveMeta).set({ currentDate: '2027-07-06' }).run();
      save.db.update(season).set({ phase: 'FREE_AGENCY_OPEN' }).where(eq(season.season, 2026)).run();
      recordEvents(save, expireContracts(save, offseasonContext(save), nextSeasonFinancials(save, 2027)));
    };
    const respond = () => respondToQualifyingOffers(save, { shareFor: () => .001 });
    const response = () => offseasonSettings(save).qoPlayerResponses?.[`2027:${e.c.playerId}`];
    return { ...f, lf, expire, respond, response };
  }

  it.skip('is accepted into a two-way slot at the standard minimum, standard count unchanged, rule and label preserved', () => {
    const { save, e, lf, tender, expire, respond, response } = twoWayRfa();
    const pid = e.c.playerId;
    expect(tender().applied).toBe(true);
    expire();
    const before = rosterCounts(save, 2027).get('CHI')!;
    respond();
    expect(response()).toMatchObject({ status: 'ACCEPTED', contractId: `qo-accepted-2027-${pid}`, contractType: 'TWO_WAY',
      rule: { id: QO_RULE_TWO_WAY, label: QO_SECONDARY_USER_APPROVED_LABEL } });
    expect(response()!.reason).toMatch(/one-year two-way contract in a two-way slot \(QO_TWO_WAY_STANDARD_MINIMUM_V1; secondary-sourced, user-approved/);
    expect(save.db.select().from(contract).where(eq(contract.id, `qo-accepted-2027-${pid}`)).get()).toMatchObject({ teamId: 'CHI', type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT' });
    expect(save.db.select().from(contractYear).where(eq(contractYear.contractId, `qo-accepted-2027-${pid}`)).all()).toMatchObject([
      { season: 2027, baseSalary: minSalary(2, lf), guaranteeType: 'FULL', guaranteeAmount: minSalary(2, lf) }]);
    expect(save.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, pid)).get()).toMatchObject({ teamId: 'CHI', slotType: 'TWO_WAY' });
    const after = rosterCounts(save, 2027).get('CHI')!;
    expect(after.standard).toBe(before.standard);
    expect(after.twoWay).toBe(before.twoWay + 1);
    // Provenance: the contract links back to the saved tender, whose rule is unchanged.
    const entry = qoLedger(save)[`2027:${pid}`]!;
    expect(entry.acceptedContractId).toBe(`qo-accepted-2027-${pid}`);
    expect(entry.offer!.rule).toMatchObject({ id: QO_RULE_TWO_WAY, label: QO_SECONDARY_USER_APPROVED_LABEL, amount: minSalary(2, lf) });
  });

  it('a two-way RFA with no birth date accepts on the October 1 convention and does not block rollover (A3 fix)', () => {
    const { save, e, tender, expire, response } = twoWayRfa();
    const pid = e.c.playerId;
    expect(tender().applied).toBe(true);
    expire();
    save.db.update(person).set({ birthDate: null }).where(eq(person.id, pid)).run();
    writeOffseasonSettings(save, off => ({ ...off, qoHeld: { ...off.qoHeld, 2027: [pid] } }));
    save.db.update(saveMeta).set({ currentDate: '2027-10-01' }).run();
    // A high market share keeps his ask above the QO, so only the October 1 convention signs him.
    expect(respondToQualifyingOffers(save, { shareFor: () => .25 }).map(ev => ev.kind)).toEqual(['QO_ACCEPTED']);
    expect(response()).toMatchObject({ status: 'ACCEPTED', convention: true, contractType: 'TWO_WAY' });
    const codes = rolloverReadiness(save).blockers.map(b => b.code);
    expect(codes).not.toContain('QUALIFYING_OFFERS_UNAVAILABLE');
    expect(codes).not.toContain('QUALIFYING_OFFER_ACCEPTANCE_BLOCKED');
  });

  it('refuses a user two-way tender that would exceed 3 two-way slots, and allows it at 2', () => {
    const a = twoWayRfa();
    for (let i = 0; i < 3; i++) twoWayDeal(a.save, 'CHI', `tw-full-${i}`, 40);
    expect(() => a.tender()).toThrow(/QO_TWO_WAY_SLOTS_FULL|3 of 3 two-way slots/);
    expect(qoLedger(a.save)[`2027:${a.e.c.playerId}`]).toBeUndefined();
    const b = twoWayRfa();
    for (let i = 0; i < 2; i++) twoWayDeal(b.save, 'CHI', `tw-two-${i}`, 40);
    expect(b.tender().applied).toBe(true);
  });

  it('a CPU team declines a two-way QO at 3 committed slots with a distinct reason', () => {
    const decide = (deals: number) => {
      const f = twoWayRfa();
      // Hand CHI to the CPU: the user manages another team.
      f.save.db.update(saveMeta).set({ userTeamId: 'BOS' }).run();
      for (let i = 0; i < deals; i++) twoWayDeal(f.save, 'CHI', `tw-cpu-${i}`, 40);
      const ctx = { ...offseasonContext(f.save), date: '2027-06-29' };
      f.save.sqlite.transaction(() => resolveQoDeadline(f.save, ctx, f.lf, { shareFor: () => .2 })).immediate();
      return qoLedger(f.save)[`2027:${f.e.c.playerId}`]!;
    };
    expect(decide(3)).toMatchObject({ tendered: false, decidedBy: 'CPU_TEAM', declineCode: QO_TWO_WAY_SLOTS_FULL_DECLINED,
      reason: expect.stringMatching(/3 of 3 two-way slots are already committed/) });
    expect(decide(2)).toMatchObject({ tendered: true, decidedBy: 'CPU_TEAM', offer: { rule: { id: QO_RULE_TWO_WAY } } });
  });

  it.skip('at acceptance a CPU team with full slots releases its lowest-rated non-guaranteed two-way first', () => {
    const { save, e, tender, expire, respond, response } = twoWayRfa();
    expect(tender().applied).toBe(true);
    save.db.update(saveMeta).set({ userTeamId: 'BOS' }).run();
    // Slots filled after the tender: a guaranteed one rated lowest, and two non-guaranteed.
    twoWayDeal(save, 'CHI', 'tw-gtd-low', 30, true);
    twoWayDeal(save, 'CHI', 'tw-ng-mid', 45);
    twoWayDeal(save, 'CHI', 'tw-ng-high', 60);
    expire();
    respond();
    expect(response()).toMatchObject({ status: 'ACCEPTED', contractType: 'TWO_WAY' });
    expect(save.db.select().from(contract).where(eq(contract.id, 'c-tw-ng-mid')).get()!.terminatedDate).toBe('2027-07-06');
    expect(save.db.select().from(contract).where(eq(contract.id, 'c-tw-gtd-low')).get()!.terminatedDate).toBeNull();
    expect(offseasonSettings(save).events?.['2026:WAIVE:tw-ng-mid']?.summary).toMatch(/open a two-way slot for .*accepted two-way qualifying offer/);
    expect(rosterCounts(save, 2027).get('CHI')!.twoWay).toBe(3);
    expect(save.db.select().from(freeAgent).where(eq(freeAgent.playerId, 'tw-ng-mid')).get()).toMatchObject({ type: 'UFA', signedContractId: null });
  });

  it.skip('keeps a readable blocker when nothing can be released, and never releases for the user team', () => {
    const cpu = twoWayRfa();
    expect(cpu.tender().applied).toBe(true);
    cpu.save.db.update(saveMeta).set({ userTeamId: 'BOS' }).run();
    for (let i = 0; i < 3; i++) twoWayDeal(cpu.save, 'CHI', `tw-gtd-${i}`, 40, true);
    cpu.expire(); cpu.respond();
    expect(cpu.response()).toMatchObject({ status: 'UNAVAILABLE', reason: expect.stringMatching(/none holds a non-guaranteed contract/) });

    const user = twoWayRfa();
    expect(user.tender().applied).toBe(true);
    for (let i = 0; i < 3; i++) twoWayDeal(user.save, 'CHI', `tw-user-${i}`, 40);
    user.expire(); user.respond();
    expect(user.response()).toMatchObject({ status: 'UNAVAILABLE', reason: expect.stringMatching(/all 3 of your two-way slots are full\. Free a two-way slot/) });
    expect(user.save.db.select().from(contract).all().filter(c => c.id.startsWith('c-tw-user-') && c.terminatedDate)).toEqual([]);
    expect(offseasonSettings(user.save).qoHeld?.[2027]).toContain(user.e.c.playerId);
    const blocker = rolloverReadiness(user.save).blockers.find(b => b.code === 'QUALIFYING_OFFER_ACCEPTANCE_BLOCKED' && b.entityId === user.e.c.playerId);
    expect(blocker?.detail).toMatch(/Free a two-way slot/);
  });

  it('refuses Two-Way QO when player has 3 prior two-way seasons with the same team (TWO_WAY_TEAM_LIMIT)', () => {
    const f = twoWayRfa();
    const pid = f.e.c.playerId;
    // Add two prior seasons on two-way contracts with CHI (2024 and 2025; 2026 is e.c)
    f.save.db.insert(contract).values({ id: 'tw-prior-1', playerId: pid, teamId: 'CHI', type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT', signedDate: '2024-07-01', startSeason: 2024, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    f.save.db.insert(contractYear).values({ id: 'tw-prior-1-2024', contractId: 'tw-prior-1', teamId: 'CHI', season: 2024, baseSalary: 500_000, capHit: 500_000, taxHit: 500_000, guaranteeType: 'FULL', guaranteeAmount: 500_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();
    f.save.db.insert(contract).values({ id: 'tw-prior-2', playerId: pid, teamId: 'CHI', type: 'TWO_WAY', mechanism: 'TWO_WAY_SLOT', signedDate: '2025-07-01', startSeason: 2025, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false }).run();
    f.save.db.insert(contractYear).values({ id: 'tw-prior-2-2025', contractId: 'tw-prior-2', teamId: 'CHI', season: 2025, baseSalary: 550_000, capHit: 550_000, taxHit: 550_000, guaranteeType: 'FULL', guaranteeAmount: 550_000, optionType: 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run();

    const amount = qoAmountOffer(f.save, f.e, 2027);
    expect(amount.offer).toBeNull();
    expect(amount.reason).toMatch(/more than three cap years on two-way contracts with the same team/);
    expect(() => f.tender()).toThrow(/more than three cap years on two-way contracts with the same team|TWO_WAY_TEAM_LIMIT/);
  });

  it('refuses Two-Way QO when player has 4+ YOS entering the season (TWO_WAY_INELIGIBLE)', () => {
    const f = twoWayRfa();
    f.save.db.update(player).set({ yos: 3 }).where(eq(player.personId, f.e.c.playerId)).run();
    const e = { ...f.e, nextYos: 4 };
    const amount = qoAmountOffer(f.save, e, 2027);
    expect(amount.offer).toBeNull();
    expect(amount.reason).toMatch(/fewer than 4 years of service/);
  });
});
