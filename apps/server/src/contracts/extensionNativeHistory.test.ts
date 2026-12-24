import { afterEach, describe, expect, it } from 'vitest';
import { cbaEvidence, contract, contractYear, rosterSlot, saveMeta, type SaveHandle } from '@nba/schema';
import { eq } from 'drizzle-orm';
import { openSaveDb } from '@nba/schema';
import { seedSave } from '../save/newSave.js';
import { cleanup, track } from '../draft/testFixture.js';
import { BASELINE_FIXTURE_CONTRACTS, baselineContract, baselineLeague, baselinePlayer } from '../save/importBaseline.fixture.js';
import { extensionClock } from './extensionClock.js';
import { checkExtensionEvidenceIdentityAndCoverage } from './extensionEvidence.js';
import { IMPORT_BASELINE_MODEL, IMPORT_BASELINE_PROVENANCE, NATIVE_MODEL, NATIVE_PROVENANCE, parseProducerReceipt, producerAuthority } from './extensionProducerAuthority.js';
import { captureProducerHeads, producerProvenanceOf, projectProducerHistoryAt, seedImportBaselineEligibilityInTransaction, writeNativeHistoryPairInTransaction, type NativeHeads } from './extensionHistoryProducer.js';

afterEach(cleanup);
const SEED = '2026-11-01', EVENT = '2026-11-05', LATER = '2026-11-20';
const noon = (d: string) => extensionClock(d).evidenceAsOf;
function world() {
  const s = track(openSaveDb(':memory:'));
  seedSave(s, baselineLeague('FICTIONAL'), { name: 'native', saveSeed: 5, startDate: SEED, userTeamId: 'BOS' });
  const dated = new Set(BASELINE_FIXTURE_CONTRACTS.filter(c => c.signedDate).map(c => baselineContract(c.key)));
  s.sqlite.transaction(() => seedImportBaselineEligibilityInTransaction(s, { startDate: SEED, season: 2026, importedSignedDateContractIds: dated })).immediate();
  return s;
}
const at = (s: SaveHandle, d: string) => s.db.update(saveMeta).set({ currentDate: d }).run();
const tx = <T>(s: SaveHandle, f: () => T) => s.sqlite.transaction(f).immediate();
/** Move a contract (and its live years and roster slot) to another team, as an executed trade's saved effect. */
function moveTo(s: SaveHandle, key: string, teamId: string) {
  s.db.update(contract).set({ teamId }).where(eq(contract.id, baselineContract(key))).run();
  s.db.update(contractYear).set({ teamId }).where(eq(contractYear.contractId, baselineContract(key))).run();
  s.db.update(rosterSlot).set({ teamId }).where(eq(rosterSlot.playerId, baselinePlayer(key))).run();
}
function tradePayloads(h: NativeHeads, to: string, date = EVENT) {
  return { history: { ...h.history.value, teamId: to, movements: [...h.history.value.movements, { at: noon(date), season: 2026, fromTeamId: h.history.value.teamId, toTeamId: to, kind: 'TRADE' as const }] }, service: h.service.value };
}

describe('1C5b2 native producer core', () => {
  it('records a native trade revision of an imported baseline that keeps its inherited marker and projects forward', () => {
    const s = world(); at(s, EVENT);
    const before = captureProducerHeads(s, baselineContract('std'), EVENT)!;
    expect(before.history.value.baseline?.model).toBe(IMPORT_BASELINE_MODEL);
    tx(s, () => { moveTo(s, 'std', 'NYK'); writeNativeHistoryPairInTransaction(s, { contractId: baselineContract('std'), event: 'NATIVE_TRADE', eventId: 'trade-1', eventDate: EVENT, ...tradePayloads(before, 'NYK'), predecessor: before }); });
    at(s, LATER);
    const p = projectProducerHistoryAt(s, baselineContract('std'), noon(LATER));
    expect(p).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL, projected: true });
    if (p.status !== 'KNOWN') throw new Error('unreachable');
    expect(p.history.value).toMatchObject({ teamId: 'NYK', firstContractTeamId: 'BOS', provenance: IMPORT_BASELINE_PROVENANCE, baseline: before.history.value.baseline, movements: [{ kind: 'TRADE', fromTeamId: 'BOS', toTeamId: 'NYK' }] });
    expect(producerProvenanceOf(s, p.history.ref)).toMatchObject({ model: NATIVE_MODEL });
    expect(parseProducerReceipt(s.db.select().from(cbaEvidence).where(eq(cbaEvidence.id, p.history.ref)).get()!)).toMatchObject({ model: NATIVE_MODEL, event: 'NATIVE_TRADE' });
  });

  it('refuses transitions that rewrite lineage, skip the movement, or change untouched counterpart service', () => {
    const s = world(); at(s, EVENT);
    const h = captureProducerHeads(s, baselineContract('std'), EVENT)!;
    const write = (history: any, service: any = h.service.value) => tx(s, () => { moveTo(s, 'std', 'NYK'); writeNativeHistoryPairInTransaction(s, { contractId: baselineContract('std'), event: 'NATIVE_TRADE', eventId: 'bad', eventDate: EVENT, history, service, predecessor: h }); });
    const ok = tradePayloads(h, 'NYK');
    expect(() => write({ ...ok.history, firstContractTeamId: 'NYK', movements: [] })).toThrow();
    expect(() => write({ ...ok.history, movements: [] })).toThrow();
    expect(() => write({ ...ok.history, originalTermSeasons: [2025, 2026] })).toThrow();
    expect(() => write(ok.history, { ...h.service.value, yosAtSigning: 3 })).toThrow();
    expect(() => write({ ...ok.history, provenance: NATIVE_PROVENANCE, baseline: undefined })).toThrow();
    // Every refusal rolled back its saved mutation too.
    expect(s.db.select().from(contract).where(eq(contract.id, baselineContract('std'))).get()?.teamId).toBe('BOS');
  });

  it('replays an equal event as a no-op, aborts an unequal replay, and never records past the reached save noon', () => {
    const s = world(); at(s, EVENT);
    const h = captureProducerHeads(s, baselineContract('std'), EVENT)!;
    const input = { contractId: baselineContract('std'), event: 'NATIVE_TRADE' as const, eventId: 'trade-2', eventDate: EVENT, ...tradePayloads(h, 'NYK'), predecessor: h };
    expect(tx(s, () => { moveTo(s, 'std', 'NYK'); return writeNativeHistoryPairInTransaction(s, input); })).toEqual({ written: true });
    expect(tx(s, () => writeNativeHistoryPairInTransaction(s, input))).toEqual({ written: false });
    expect(() => tx(s, () => writeNativeHistoryPairInTransaction(s, { ...input, history: { ...input.history, priorSeasonOpeners: [] , latestRenegotiation: { executedOn: '2026-11-05', maxSalaryIncreaseBasisPoints: 1 } } }))).toThrow();
    const s2 = world(); at(s2, EVENT);
    const h2 = captureProducerHeads(s2, baselineContract('std'), EVENT)!;
    expect(() => tx(s2, () => { moveTo(s2, 'std', 'NYK'); writeNativeHistoryPairInTransaction(s2, { ...input, eventDate: LATER, ...tradePayloads(h2, 'NYK', LATER), predecessor: h2 }); })).toThrow(/reached save noon/);
  });

  it('roots a complete native rookie-scale signing with a pending option, and only through a native signing', () => {
    const s = world(); at(s, EVENT);
    const pid = baselinePlayer('mini'), cid = 'native-rookie';
    const term = [2026, 2027, 2028, 2029], salaries = [5_000_000, 5_250_000, 5_500_000, 7_000_000];
    tx(s, () => {
      s.db.insert(contract).values({ id: cid, playerId: pid, teamId: 'BOS', type: 'ROOKIE_SCALE', mechanism: 'ROOKIE_EXCEPTION', signedDate: EVENT, startSeason: 2026, tradeKickerPct: null, tradeKickerWaived: false, isDesignated: false, conditionalMaxClause: false, poisonPillActive: false, over38Adjust: false, signedViaSignAndTrade: false, offerSheetArenasAveraging: false, dataQuality: {} }).run();
      term.forEach((season, i) => s.db.insert(contractYear).values({ id: `${cid}-${season}`, contractId: cid, teamId: 'BOS', season, baseSalary: salaries[i]!, capHit: salaries[i]!, taxHit: salaries[i]!, guaranteeType: 'FULL', guaranteeAmount: salaries[i]!, optionType: i >= 2 ? 'ROOKIE_TEAM_OPTION' : 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0, isReimbursedMin: false }).run());
    });
    const termYears = term.map((season, i) => ({ season, baseSalary: salaries[i]!, capHit: salaries[i]!, taxHit: salaries[i]!, guaranteeType: 'FULL' as const, guaranteeAmount: salaries[i]!, optionType: (i >= 2 ? 'ROOKIE_TEAM_OPTION' : 'NONE') as 'NONE', optionExercised: null, likelyBonus: 0, unlikelyBonus: 0 }));
    const history = { playerId: pid, teamId: 'BOS', originalExecutedOn: EVENT, originalTermSeasons: term, latestExtension: null, latestRenegotiation: null, etoExercised: false, optionResolution: { kind: 'UNKNOWN' as const, reason: 'PENDING_OPTION_DECISION' },
      firstContractTeamId: 'BOS', firstContractSeason: 2026, movements: [], completionBird: 'FULL_BIRD' as const, isCurrentUnterminatedContract: true, priorSeasonOpeners: [],
      coverage: { firstSeason: 2026, through: noon(EVENT), originalTerm: true, latestExtendedTerm: true, movements: true, renegotiations: true, options: true }, termYears, provenance: { ...NATIVE_PROVENANCE } };
    const service = { playerId: pid, yosAtSigning: 0, yosAtExtensionStart: null, completionBird: 'FULL_BIRD' as const, firstSeason: 2026, through: noon(EVENT), creditPolicyRef: 'native signing: saved YOS at signing', provenance: { ...NATIVE_PROVENANCE } };
    const sign = (over: Partial<Parameters<typeof writeNativeHistoryPairInTransaction>[1]>) => tx(s, () => writeNativeHistoryPairInTransaction(s, { contractId: cid, event: 'NATIVE_SIGNING', eventId: `sign-${cid}`, eventDate: EVENT, history, service, predecessor: null, ...over }));
    expect(() => sign({ history: { ...history, provenance: { ...IMPORT_BASELINE_PROVENANCE } }, service: { ...service, provenance: { ...IMPORT_BASELINE_PROVENANCE } } })).toThrow();
    expect(() => sign({ predecessor: captureProducerHeads(s, baselineContract('std'), EVENT) })).toThrow();
    expect(sign({})).toEqual({ written: true });
    at(s, LATER);
    expect(projectProducerHistoryAt(s, cid, noon(LATER))).toMatchObject({ status: 'KNOWN', model: NATIVE_MODEL, history: { value: { optionResolution: { reason: 'PENDING_OPTION_DECISION' }, provenance: NATIVE_PROVENANCE } } });
  });

  it('refuses copied native metadata on a generic simulation row', () => {
    const s = world();
    const h = captureProducerHeads(s, baselineContract('std'), SEED)!;
    const forged = { id: 'forged', kind: 'CONTRACT_HISTORY', subjectId: baselinePlayer('std'), contractId: baselineContract('std'), season: null, status: 'KNOWN', payloadVersion: 1, reason: null,
      payload: (({ baseline: _b, ...rest }) => ({ ...rest, provenance: NATIVE_PROVENANCE }))(h.history.value), sourceKind: 'SIMULATION', sourceRef: 'GAME_NATIVE_CONTRACT_HISTORY_V1:{}', sourceDigest: 'x', recordedAt: noon(SEED), effectiveAt: noon(SEED), supersedesId: null };
    expect(parseProducerReceipt(forged)).toBeNull();
    expect(producerAuthority(s, forged)).toBeNull();
    expect(() => checkExtensionEvidenceIdentityAndCoverage(s, forged)).toThrow(/authentic producer receipt/);
  });
});
