import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contract, contractYear, expenseLedger, freeAgent, game, inboxMessage, injury, openSaveDb, player, revenueLedger, rosterSlot, saveMeta, teamFinanceSeason, transactionLedger, type SaveHandle } from '@nba/schema';
import { and, eq, isNull, or } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeague } from '../save/newSave.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { readHardshipEligibility } from './hardship.js';
import { readRosterCounts } from '../save/rosterCounts.js';
import { hardshipView } from './hardshipView.js';
import { releaseBenchPlayers } from './hardshipTestFixtures.js';
import { hardshipGrants, hardshipPreview, hardshipTerm, HardshipError, settleHardshipSeason, signHardshipPlayer, unresolvedTenDays } from './hardshipSigning.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const TEAM = 'BOS';
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;
const finalGames = (s: SaveHandle) => s.db.select().from(game).where(and(or(eq(game.homeTeamId, TEAM), eq(game.awayTeamId, TEAM)), eq(game.status, 'FINAL'))).all().length;
const code = (f: () => unknown) => { try { f(); } catch (e) { if (e instanceof HardshipError) return e.code; throw e; } return 'OK'; };

describe('hardship 10-day term (CBA II §9(a), §9(e))', () => {
  it('runs the longer of ten days or three team games, capped at the regular season, with prorated minimum pay', () => {
    expect(hardshipTerm('2026-11-10', ['2026-11-11', '2026-11-13', '2026-11-15'], '2026-10-20', '2027-04-11', 1_000_000)).toMatchObject({ end: '2026-11-19', days: 10 });
    expect(hardshipTerm('2026-11-10', ['2026-11-14', '2026-11-18', '2026-11-25'], '2026-10-20', '2027-04-11', 1_000_000)).toMatchObject({ end: '2026-11-25', days: 16 });
    const late = hardshipTerm('2027-04-08', ['2027-04-09'], '2026-10-20', '2027-04-11', 1_000_000);
    expect(late).toMatchObject({ end: '2027-04-11', days: 4 });
    expect(late.pay).toBe(Math.round(1_000_000 * 4 / late.seasonDays));
  });
});

describe.skipIf(!existsSync(DEFAULT_LEAGUE))('hardship lifecycle on a disposable save', { timeout: 600_000 }, () => {
  it('grants, signs once per request, refuses stale availability and veterans, survives reopen, and expires on a week jump', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nba-hardship-')); dirs.push(dir);
    const path = join(dir, 'h.sqlite');
    let s: SaveHandle = createSaveFromLeague(path, JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')), { name: 'H', saveSeed: 5, userTeamId: TEAM });
    ensureSchedule(s);
    const released = releaseBenchPlayers(s, ['UTA', 'WAS', 'POR', 'CHA'], 2, today(s));
    const standard = s.db.select().from(rosterSlot).where(and(eq(rosterSlot.teamId, TEAM), eq(rosterSlot.slotType, 'STANDARD'))).all().map((r) => r.playerId);
    const out = standard.slice(-5); // five deep-bench players, so the team can still field a lineup
    for (const id of out) {
      s.db.insert(injury).values({ id: `inj-h-${id}`, playerId: id, class: 'MODERATE', bodyPart: 'Knee', gameId: null, dateOccurred: today(s), expectedReturn: '2099-01-01', actualReturn: null, permanentEffects: null, earlyReturnOverride: false }).run();
      s.db.update(player).set({ injuryStatus: 'Out (knee)' }).where(eq(player.personId, id)).run();
    }
    expect(readHardshipEligibility(s, TEAM, today(s)).grantsAvailable).toBe(0); // no absences receipted yet
    for (let guard = 0; finalGames(s) < 3 && guard < 20; guard++) advance(s, 'day');
    const e = readHardshipEligibility(s, TEAM, today(s));
    expect(e).toMatchObject({ qualifying: 5, grantsAvailable: 2 });
    // One qualification alert, never repeated for the same shortage.
    const alerts = (prefix: string) => s.db.select().from(inboxMessage).all().filter((m) => m.id.startsWith(prefix));
    advance(s, 'day');
    expect(alerts('hardship-eligible-')).toHaveLength(1);
    advance(s, 'day');
    expect(alerts('hardship-eligible-')).toHaveLength(1); // same shortage, next day: no repeat
    expect(alerts('hardship-eligible-')[0]!.actions[0]).toMatchObject({ kind: 'OPEN_ROSTER', payload: { href: `/teams/${TEAM}#hardship` } });
    const view = hardshipView(s);
    expect(view.eligibility.players.filter((p) => p.qualifies).every((p) => p.name && p.missedGames >= 3)).toBe(true);
    expect(view.candidates.length).toBeGreaterThan(0);
    expect(view.candidates.some((c) => c.ok)).toBe(true);

    const year = Number(today(s).slice(0, 4));
    const fas = s.db.select({ id: player.personId, yos: player.yos }).from(player).all().filter((f) => released.includes(f.id));
    // Fixture: make sure both service bands are present among the released players.
    if (fas.filter((f) => f.yos < 3).length < 3) for (const f of fas.slice(0, 3)) { s.db.update(player).set({ yos: 1 }).where(eq(player.personId, f.id)).run(); f.yos = 1; }
    const young = [...new Set(fas.filter((f) => f.yos < 3).map((f) => f.id))];
    expect(young.length).toBeGreaterThanOrEqual(3);
    let vet = fas.find((f) => f.yos >= 3);
    if (!vet) { const id = young.pop()!; s.db.update(player).set({ yos: 6 }).where(eq(player.personId, id)).run(); vet = { id, yos: 6 }; }

    // Under 3 YOS: pay = cap charge = the player's prorated minimum, no reimbursement.
    const preview = hardshipPreview(s, young[0]!);
    expect(preview).toMatchObject({ slot: 'HARDSHIP', contractType: 'HARDSHIP_TEN_DAY', leagueReimbursement: 0, veteranReimbursement: false });
    expect(preview.capCharge).toBe(preview.pay);
    // 3+ YOS: full prorated pay, prorated 2-YOS cap charge, the difference reimbursed (CBA IV §6(h), VII §3(f)).
    const vetPreview = hardshipPreview(s, vet!.id);
    expect(vetPreview.veteranReimbursement).toBe(true);
    expect(vetPreview.capCharge).toBeLessThan(vetPreview.pay);
    expect(vetPreview.leagueReimbursement).toBe(vetPreview.pay - vetPreview.capCharge);
    const ledgerCount = () => s.db.select().from(transactionLedger).where(eq(transactionLedger.type, 'HARDSHIP_SIGN')).all().length;
    const first = signHardshipPlayer(s, { playerId: young[0], requestId: 'req-hardship-1' });
    expect(first).toMatchObject({ applied: true, grant: { termEnd: preview.term.end, pay: preview.pay } });
    expect(first.grant.authorizationId).not.toBe(first.grant.contractId);
    // Retry: same request replays; nothing new is signed or charged.
    expect(signHardshipPlayer(s, { playerId: young[0], requestId: 'req-hardship-1' })).toMatchObject({ applied: false, replayed: true });
    expect(code(() => signHardshipPlayer(s, { playerId: young[1], requestId: 'req-hardship-1' }))).toBe('REQUEST_REUSED');
    expect(ledgerCount()).toBe(1);
    expect(s.db.select().from(contract).where(eq(contract.type, 'HARDSHIP_TEN_DAY')).all()).toHaveLength(1);
    const vetSigned = signHardshipPlayer(s, { playerId: vet!.id, requestId: 'req-hardship-vet' });
    expect(vetSigned.grant).toMatchObject({ pay: vetPreview.pay, capCharge: vetPreview.capCharge, leagueReimbursement: vetPreview.leagueReimbursement });
    expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, vetSigned.grant.contractId)).get())
      .toMatchObject({ baseSalary: vetPreview.pay, capHit: vetPreview.capCharge, isReimbursedMin: true, leagueReimbursement: vetPreview.leagueReimbursement });
    expect(ledgerCount()).toBe(2);
    const placesDuring = readRosterCounts(s, year).counts.get(TEAM)!.standard;

    // Stale availability at confirmation: two players return, so a second grant is gone; the signed deal stays.
    for (const id of out.slice(0, 2)) {
      s.db.update(injury).set({ actualReturn: today(s) }).where(eq(injury.playerId, id)).run();
      s.db.update(player).set({ injuryStatus: 'HEALTHY' }).where(eq(player.personId, id)).run();
    }
    expect(code(() => signHardshipPlayer(s, { playerId: young[1], requestId: 'req-hardship-2' }))).toBe('HARDSHIP_NOT_ELIGIBLE');
    expect(ledgerCount()).toBe(2);

    // Reopen from disk: the terms and grants persist.
    s.close();
    s = openSaveDb(path);
    expect(Object.values(hardshipGrants(s))).toHaveLength(2);
    const k = s.db.select().from(contract).where(eq(contract.id, first.grant.contractId)).get()!;
    expect(k.termEnd).toBe(first.grant.termEnd);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, young[0]!)).get()?.slotType).toBe('HARDSHIP');

    // Calendar jump past the term: released on the day after, free agent again, earned salary stays on the books.
    const lastEnd = [first.grant.termEnd, vetSigned.grant.termEnd].sort()[1]!;
    for (let guard = 0; today(s) <= lastEnd && guard < 6; guard++) advance(s, 'week');
    expect(today(s) > lastEnd).toBe(true);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, vet!.id)).get()).toBeUndefined();
    expect(alerts('hardship-expired-').map((m) => m.id).sort()).toEqual([`hardship-expired-${first.grant.contractId}`, `hardship-expired-${vetSigned.grant.contractId}`].sort());
    // A later alert only for a new grant level/episode (e.g. a fresh in-game injury), never a repeat of one.
    expect(new Set(alerts('hardship-eligible-').map((m) => m.subject + m.date)).size).toBe(alerts('hardship-eligible-').length);
    expect(hardshipView(s).deals.map((d) => d.status)).toEqual(['EXPIRED', 'EXPIRED']);
    expect(s.db.select().from(rosterSlot).where(eq(rosterSlot.playerId, young[0]!)).get()).toBeUndefined();
    expect(s.db.select().from(freeAgent).where(and(eq(freeAgent.playerId, young[0]!), isNull(freeAgent.signedContractId))).all().length).toBeGreaterThan(0);
    const after = s.db.select().from(contract).where(eq(contract.id, first.grant.contractId)).get()!;
    expect(after.terminatedDate).toBeNull();
    expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, after.id)).get()).toMatchObject({ season: year, capHit: first.grant.pay });
    expect(readRosterCounts(s, year).counts.get(TEAM)!.standard).toBe(placesDuring - 2);
    expect(unresolvedTenDays(s).every((u) => u.reason.includes('no date is invented'))).toBe(true);

    // Season-close settlement: rollback leaves nothing; one settlement books once; replay adds nothing.
    const fin = () => s.db.select().from(teamFinanceSeason).where(and(eq(teamFinanceSeason.teamId, TEAM), eq(teamFinanceSeason.season, year))).get();
    const rows = () => ({ pay: s.db.select().from(expenseLedger).where(eq(expenseLedger.teamId, TEAM)).all().filter((r) => r.id.includes('hardship-pay')),
      refund: s.db.select().from(revenueLedger).where(eq(revenueLedger.teamId, TEAM)).all().filter((r) => r.id.includes('hardship-reimbursement')) });
    const finBefore = fin();
    expect(() => s.sqlite.transaction(() => { settleHardshipSeason(s, year, '2027-04-11'); throw new Error('rollback'); })()).toThrow('rollback');
    expect(rows().pay).toHaveLength(0);
    expect(fin()).toEqual(finBefore);
    const settled = s.sqlite.transaction(() => settleHardshipSeason(s, year, '2027-04-11'))();
    expect(settled.contracts).toHaveLength(2);
    const r = rows();
    expect(r.pay.map((x) => x.amount).sort()).toEqual([first.grant.pay, vetSigned.grant.pay].sort());
    expect(r.refund.map((x) => x.amount)).toEqual([vetSigned.grant.leagueReimbursement]);
    const delta = (fin()?.operatingProfit ?? 0) - (finBefore?.operatingProfit ?? 0);
    expect(delta).toBe(vetSigned.grant.leagueReimbursement - first.grant.pay - vetSigned.grant.pay);
    expect(fin()?.cashReceivedInTrades ?? 0).toBe(finBefore?.cashReceivedInTrades ?? 0);
    const finAfter = fin();
    s.sqlite.transaction(() => settleHardshipSeason(s, year, '2027-04-12'))();
    expect(rows().pay).toHaveLength(2);
    expect(fin()).toEqual(finAfter);
    // The 2-YOS cap charge stays on the cap books after close.
    expect(s.db.select().from(contractYear).where(eq(contractYear.contractId, vetSigned.grant.contractId)).get()!.capHit).toBe(vetSigned.grant.capCharge);
    s.close();
  });
});
