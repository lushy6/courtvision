import { afterEach, describe, expect, it } from 'vitest';
import { cbaEvidence, contract, contractYear, openSaveDb, person, player, saveMeta, type SaveHandle } from '@nba/schema';
import { eq, like } from 'drizzle-orm';
import { seedSave } from '../save/newSave.js';
import { cleanup, fixture, runDraft, track, USER } from '../draft/testFixture.js';
import { draftRights, signRookieScale } from '../draft/rookies.js';
import { BASELINE_FIXTURE_CONTRACTS, baselineContract, baselineLeague, baselinePlayer } from '../save/importBaseline.fixture.js';
import { extensionClock } from './extensionClock.js';
import { readEffectiveExtensionEvidence } from './extensionEvidence.js';
import { NATIVE_MODEL, NATIVE_PROVENANCE } from './extensionProducerAuthority.js';
import { projectProducerHistoryAt, seedImportBaselineEligibilityInTransaction } from './extensionHistoryProducer.js';
import { NATIVE_SIGNING_DIAGNOSTICS, produceNativeSigningInTransaction } from './nativeHistoryWriters.js';

afterEach(cleanup);
const noon = (d: string) => extensionClock(d).evidenceAsOf;
const today = (s: SaveHandle) => s.db.select().from(saveMeta).get()!.currentDate;

describe('1C5b2 native signing history: real rookie-scale writer', () => {
  it('records a complete native rookie term with pending options for the user and the CPU through the shared writer', () => {
    const save = fixture({ financials: 'scale', secondRound: 'published' });
    runDraft(save);
    const right = draftRights(save, 2027).rights.find(r => r.isUser && r.round === 1)!;
    const signed = signRookieScale(save, { playerId: right.playerId });
    const p = projectProducerHistoryAt(save, signed.contractId, noon(today(save)));
    expect(p).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL });
    if (p.status !== 'KNOWN') throw new Error('unreachable');
    expect(p.history.value).toMatchObject({ teamId: USER, firstContractTeamId: USER, firstContractSeason: 2027, originalTermSeasons: [2027, 2028, 2029, 2030], movements: [],
      optionResolution: { kind: 'UNKNOWN', reason: 'PENDING_OPTION_DECISION' }, provenance: NATIVE_PROVENANCE });
    expect(p.history.value.termYears.map(y => [y.season, y.optionType, y.optionExercised])).toEqual([[2027, 'NONE', null], [2028, 'NONE', null], [2029, 'ROOKIE_TEAM_OPTION', null], [2030, 'ROOKIE_TEAM_OPTION', null]]);
    expect(p.service.value).toMatchObject({ yosAtSigning: 0, yosAtExtensionStart: null, firstSeason: 2027 });
    // The CPU's first-round rookies signed through the same writer carry the same native history.
    const cpu = draftRights(save, 2027).rights.find(r => !r.isUser && r.round === 1 && r.contractId);
    if (cpu) expect(projectProducerHistoryAt(save, cpu.contractId!, noon(today(save)))).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL });
  });
});

describe('1C5b2 native signing history: lineage and unsupported inputs', () => {
  const SEED = '2026-11-01', DAY = '2026-11-05';
  function world() {
    const s = track(openSaveDb(':memory:'));
    seedSave(s, baselineLeague('FICTIONAL'), { name: 'sign', saveSeed: 5, startDate: SEED, userTeamId: 'BOS' });
    const dated = new Set(BASELINE_FIXTURE_CONTRACTS.filter(c => c.signedDate).map(c => baselineContract(c.key)));
    s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated })).immediate();
    s.db.update(saveMeta).set({ currentDate: DAY }).run();
    return s;
  }
  function sign(s: SaveHandle, id: string, playerId: string, teamId: string, salaries: number[], over: Record<string, unknown> = {}, options: string[] = []) {
    return s.sqlite.transaction(() => {
      s.db.insert(contract).values({ id, playerId, teamId, type: 'STANDARD', mechanism: 'CAP_ROOM', signedDate: DAY, startSeason: 2026, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false, ...over } as any).run();
      salaries.forEach((v, i) => s.db.insert(contractYear).values({ id: `${id}-${2026 + i}`, contractId: id, teamId, season: 2026 + i, baseSalary: v, capHit: v, taxHit: v, guaranteeType: 'FULL', guaranteeAmount: v, optionType: (options[i] ?? 'NONE') as 'NONE', likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run());
      return produceNativeSigningInTransaction(s, id, DAY);
    }).immediate();
  }
  const newPlayer = (s: SaveHandle, id: string) => {
    s.db.insert(person).values({ id, firstName: 'New', lastName: id, nationality: [], kind: 'PLAYER', externalId: null, dataQuality: null }).run();
    s.db.insert(player).values({ personId: id, positions: ['SF'], yos: 0, noTradeClause: false, injuryStatus: 'HEALTHY', dataQuality: null }).run();
  };
  const head = (s: SaveHandle, pid: string, cid: string) => readEffectiveExtensionEvidence(s, { kind: 'CONTRACT_HISTORY', subjectId: pid, contractId: cid, season: null }, noon(DAY));

  it('roots a first contract natively, then carries native lineage and an actual FREE_AGENT move into the next signing', () => {
    const s = world(); newPlayer(s, 'p-new');
    expect(sign(s, 'k1', 'p-new', 'BOS', [2_000_000, 2_100_000])).toEqual({ status: 'KNOWN' });
    s.db.update(contract).set({ terminatedDate: DAY }).where(eq(contract.id, 'k1')).run();
    expect(sign(s, 'k2', 'p-new', 'NYK', [3_000_000, 3_100_000, 3_200_000])).toEqual({ status: 'KNOWN' });
    expect(head(s, 'p-new', 'k2')).toMatchObject({ status: 'KNOWN', value: { teamId: 'NYK', firstContractTeamId: 'BOS', firstContractSeason: 2026, completionBird: 'FULL_BIRD',
      movements: [{ kind: 'FREE_AGENT', fromTeamId: 'BOS', toTeamId: 'NYK', at: noon(DAY) }] } });
    // Re-signing with the same team appends no movement.
    s.db.update(contract).set({ terminatedDate: DAY }).where(eq(contract.id, 'k2')).run();
    expect(sign(s, 'k3', 'p-new', 'NYK', [3_500_000])).toEqual({ status: 'KNOWN' });
    expect(head(s, 'p-new', 'k3')).toMatchObject({ status: 'KNOWN', value: { movements: [{ kind: 'FREE_AGENT' }], completionBird: 'NOT_FULL_BIRD' } });
  });

  it('keeps an imported-lineage veteran UNKNOWN with an explicit diagnostic, never inferring his history', () => {
    const s = world();
    expect(sign(s, 'kvet', baselinePlayer('std'), 'NYK', [5_000_000, 5_000_000])).toEqual({ status: 'UNKNOWN', reason: NATIVE_SIGNING_DIAGNOSTICS.PRIOR_HISTORY });
    expect(head(s, baselinePlayer('std'), 'kvet')).toMatchObject({ status: 'UNKNOWN', reason: NATIVE_SIGNING_DIAGNOSTICS.PRIOR_HISTORY });
    expect(projectProducerHistoryAt(s, 'kvet', noon(DAY))).toEqual({ status: 'NOT_PRODUCER' });
  });

  it('diagnoses Arenas, other special terms and veteran options instead of granting history', () => {
    const s = world(); newPlayer(s, 'p-a'); newPlayer(s, 'p-b');
    expect(sign(s, 'ka', 'p-a', 'BOS', [9_000_000, 9_000_000], { offerSheetArenasAveraging: true })).toEqual({ status: 'UNKNOWN', reason: NATIVE_SIGNING_DIAGNOSTICS.SPECIAL_TERMS });
    expect(sign(s, 'kb', 'p-b', 'BOS', [4_000_000, 4_000_000], {}, ['NONE', 'PLAYER'])).toEqual({ status: 'UNKNOWN', reason: NATIVE_SIGNING_DIAGNOSTICS.OPTION });
  });

  it('rolls the native pair back with the signing when a later step of the same event fails', () => {
    const s = world(); newPlayer(s, 'p-r');
    expect(() => s.sqlite.transaction(() => { sign(s, 'kr', 'p-r', 'BOS', [2_000_000]); throw new Error('late failure'); }).immediate()).toThrow('late failure');
    expect(s.db.select().from(contract).where(eq(contract.id, 'kr')).get()).toBeUndefined();
    expect(s.db.select().from(cbaEvidence).where(like(cbaEvidence.id, '%:kr:%')).all()).toEqual([]);
  });
});
