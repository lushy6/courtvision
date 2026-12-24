import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LeagueFile } from '@nba/league-import';
import { DEFAULT_LEAGUE } from '../paths.js';
import { createSaveFromLeagueTemplate } from '../save/saveTemplate.js';
import { contract, contractYear, openSaveDb, person, player, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { seedSave } from '../save/newSave.js';
import { cleanup, track } from '../draft/testFixture.js';
import { BASELINE_FIXTURE_CONTRACTS, baselineContract, baselineLeague } from '../save/importBaseline.fixture.js';
import { advance, ensureSchedule } from '../season/loop.js';
import { decideTeamOption, listOffseasonOptions, offseasonContext } from '../offseason/options.js';
import { extensionClock } from './extensionClock.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { NATIVE_MODEL } from './extensionProducerAuthority.js';
import { projectProducerHistoryAt, seedImportBaselineEligibilityInTransaction } from './extensionHistoryProducer.js';
const dir = mkdtempSync(join(tmpdir(), 'nopt-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
import { produceNativeSigningInTransaction, recordNativeOptionInTransaction } from './nativeHistoryWriters.js';
import { waiveContract } from '../roster/waive.js';
import { captureProducerHeads } from './extensionHistoryProducer.js';

afterEach(cleanup);
const SEED = '2026-10-25', DEADLINE = '2026-10-31';
const noon = (d: string) => extensionClock(d).evidenceAsOf;
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

/** Fictional 2026 season before the Oct 31 deadline; user BOS. */
function world() {
  const s = track(openSaveDb(':memory:'));
  seedSave(s, baselineLeague('FICTIONAL'), { name: 'opt', saveSeed: 9, startDate: SEED, userTeamId: 'BOS' });
  const dated = new Set(BASELINE_FIXTURE_CONTRACTS.filter(c => c.signedDate).map(c => baselineContract(c.key)));
  s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated })).immediate();
  return s;
}
/** A first contract recorded by the real native signing writer: a four-year rookie scale starting `start`. */
function rookie(s: SaveHandle, id: string, teamId: string, start: number, exercised: (boolean | null)[] = [null, null]) {
  s.db.insert(person).values({ id, firstName: 'Rook', lastName: id, nationality: [], kind: 'PLAYER', externalId: null, dataQuality: null }).run();
  s.db.insert(player).values({ personId: id, positions: ['SG'], yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY', dataQuality: null }).run();
  const cid = `rk-${id}`;
  return s.sqlite.transaction(() => {
    s.db.insert(contract).values({ id: cid, playerId: id, teamId, type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', signedDate: SEED, startSeason: start, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false } as any).run();
    [0, 1, 2, 3].forEach(i => { const v = 3_000_000 + i * 200_000; s.db.insert(contractYear).values({ id: `${cid}-${start + i}`, contractId: cid, teamId, season: start + i, baseSalary: v, capHit: v, taxHit: v,
      guaranteeType: i < 2 ? 'FULL' : 'NONE', guaranteeAmount: i < 2 ? v : 0, optionType: i < 2 ? 'NONE' : 'ROOKIE_TEAM_OPTION', optionExercised: i < 2 ? null : exercised[i - 2], likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false } as any).run(); });
    expect(produceNativeSigningInTransaction(s, cid, SEED)).toEqual({ status: 'KNOWN' });
    return cid;
  }).immediate();
}
const head = (s: SaveHandle, cid: string) => projectProducerHistoryAt(s, cid, noon(today(s)));
const raw = (s: SaveHandle, yid: string) => s.db.select().from(contractYear).where(eq(contractYear.id, yid)).get()!.optionExercised;

describe('1C5b2 native option history: in-season rookie-option window', () => {
  it('the user exercises a third-year option before Oct 31 through the real command; native history keeps the option pending', () => {
    const s = world(); const cid = rookie(s, 'u3', 'BOS', 2025);
    const row = listOffseasonOptions(s, offseasonContext(s)).find(o => o.contractId === cid)!;
    expect(row).toMatchObject({ season: 2027, status: 'PENDING', actionable: true, deadline: DEADLINE });
    expect(decideTeamOption(s, { contractYearId: row.contractYearId, exercise: true })).toEqual({ contractYearId: row.contractYearId, exercised: true, applied: true });
    expect(raw(s, row.contractYearId)).toBe(true);
    const p = head(s, cid);
    expect(p).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL, projected: false });
    if (p.status !== 'KNOWN') throw new Error('unreachable');
    expect(p.history.value.termYears.map(y => y.optionExercised)).toEqual([null, null, true, null]);
    expect(p.history.value.optionResolution).toMatchObject({ kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' });
    // Repeating the same decision is a no-op; the opposite one is refused.
    expect(decideTeamOption(s, { contractYearId: row.contractYearId, exercise: true }).applied).toBe(false);
    expect(() => decideTeamOption(s, { contractYearId: row.contractYearId, exercise: false })).toThrow(/already exercised/);
  });

  it('a fourth-year exercise after the third-year one resolves the native option as EXERCISED (writer contract)', () => {
    const s = world(); const cid = rookie(s, 'u4', 'BOS', 2025);
    expect(decideTeamOption(s, { contractYearId: `${cid}-2027`, exercise: true }).applied).toBe(true);
    // The fourth-year deadline is a season away; this drives the same capture -> CAS -> record sequence the command uses.
    s.sqlite.transaction(() => {
      const heads = captureProducerHeads(s, cid, SEED);
      s.db.update(contractYear).set({ optionExercised: true }).where(eq(contractYear.id, `${cid}-2028`)).run();
      expect(recordNativeOptionInTransaction(s, { contractId: cid, season: 2028, exercised: true, decidedBy: 'USER', date: SEED, heads })).toBe('KNOWN');
    }).immediate();
    const p = head(s, cid);
    if (p.status !== 'KNOWN') throw new Error(`expected KNOWN, got ${p.status}`);
    expect(p.history.value.termYears.map(y => y.optionExercised)).toEqual([null, null, true, true]);
    expect(p.history.value.optionResolution).toMatchObject({ kind: 'EXERCISED', season: 2028, decidedAt: noon(SEED) });
  });

  it('refuses early (next year), wrong-team and post-deadline commands', () => {
    const s = world(); const mine = rookie(s, 'e1', 'BOS', 2025); const theirs = rookie(s, 'w1', 'NYK', 2025);
    expect(() => decideTeamOption(s, { contractYearId: `${mine}-2028`, exercise: true })).toThrow(/only 2027-28 options are due|NOT_DUE|only/);
    expect(() => decideTeamOption(s, { contractYearId: `${theirs}-2027`, exercise: true })).toThrow(/own team/);
    s.db.update(saveMeta).set({ currentDate: '2026-11-01' }).run();
    expect(() => decideTeamOption(s, { contractYearId: `${mine}-2027`, exercise: true })).toThrow(/deadline/);
    expect(raw(s, `${mine}-2027`)).toBeNull();
  });

  it('the season loop resolves the deadline: the user option lapses with an UNKNOWN diagnostic; the CPU option is decided', () => {
    const league = JSON.parse(readFileSync(DEFAULT_LEAGUE, 'utf8')) as LeagueFile;
    const s = track(createSaveFromLeagueTemplate(join(dir, 'loop.db'), league, { name: 'opt-loop', saveSeed: 9, startDate: SEED, userTeamId: 'BOS' }));
    const mine = rookie(s, 'l1', 'BOS', 2025); const theirs = rookie(s, 'c1', 'NYK', 2025);
    ensureSchedule(s);
    while (today(s) <= '2026-11-01') advance(s, 'day'); // processes Nov 1, the first date after the deadline
    expect(raw(s, `${mine}-2027`)).toBe(false);
    expect(readEffectiveExtensionEvidence(s, { kind: 'CONTRACT_HISTORY', subjectId: 'l1', contractId: mine, season: null }, noon(today(s))))
      .toMatchObject({ status: 'UNKNOWN', reason: expect.stringMatching(/^EXTENSION_NATIVE_OPTION_NOT_EXERCISED/) });
    const cpu = raw(s, `${theirs}-2027`);
    expect(typeof cpu).toBe('boolean');
    if (cpu) expect(head(s, theirs)).toMatchObject({ status: 'KNOWN' });
    // A lapsed option is no longer decidable.
    expect(() => decideTeamOption(s, { contractYearId: `${mine}-2027`, exercise: true })).toThrow(/already declined/);
  });
});

describe('1C5b2 writer inventory: unsupported mutations fail stale', () => {
  it('a real waive of a native contract records no native revision and its old head reads stale', () => {
    const s = world(); const cid = rookie(s, 'wv', 'BOS', 2025);
    expect(head(s, cid)).toMatchObject({ status: 'KNOWN' });
    const before = s.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE contract_id=?").pluck().get(cid);
    waiveContract(s, cid);
    expect(s.sqlite.prepare("SELECT count(*) n FROM cba_evidence WHERE contract_id=?").pluck().get(cid)).toBe(before);
    expect(head(s, cid)).toMatchObject({ status: 'STALE' });
  });
});
